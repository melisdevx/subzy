#!/usr/bin/env bash
# Local deployment regression tests. No network, sudo, Docker or host changes.
# Literal dollar signs are test data; fixture variables are read by sourced functions.
# shellcheck disable=SC2016,SC2034
# shellcheck source-path=SCRIPTDIR
set -Eeuo pipefail
umask 077

PROJECT_ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
for dependency in python3 jq rsync tar sha256sum; do
  command -v "$dependency" >/dev/null || { printf 'Missing test dependency: %s\n' "$dependency" >&2; exit 1; }
done
TEST_ROOT=$(command mktemp -d "${TMPDIR:-/tmp}/activationsite-deploy-tests.XXXXXXXX")
CURRENT_TEST=loading
PASSED=0
fail() { printf 'FAIL [%s]: %s\n' "$CURRENT_TEST" "$*" >&2; exit 1; }
forbidden() { fail "Forbidden external operation: $1"; }
curl() { forbidden curl; }
docker() { forbidden docker; }
ufw() { forbidden ufw; }
apt-get() { forbidden apt-get; }
systemctl() { forbidden systemctl; }
sudo() { forbidden sudo; }
sleep() { forbidden sleep; }
dpkg() { forbidden dpkg; }

# deploy.sh defines functions without running main when sourced.
# shellcheck source=../deploy.sh
source "$PROJECT_ROOT/deploy.sh"
trap 'rm -rf -- "$TEST_ROOT"' EXIT
trap 'printf "FAIL [%s]: line %s\n" "$CURRENT_TEST" "$LINENO" >&2; exit 1' ERR

assert_equal() { [[ $1 == "$2" ]] || fail "${3:-Values differ}"; }
assert_ok() { if ! "$@"; then fail "Expected success: $1"; fi; }
assert_fails() { if "$@"; then fail "Expected rejection: $1"; fi; }
run_test() {
  CURRENT_TEST=$1
  "$1"
  PASSED=$((PASSED + 1))
  printf 'PASS %s\n' "$1"
}

test_domain_validation() {
  local value
  for value in example.com activation.example.com xn--e1afmkfd.xn--p1ai a-b.example.com; do
    assert_ok valid_domain "$value"
  done
  for value in '' localhost example.local example.localhost example.test example.invalid \
    8.8.8.8 https://example.com Example.com a..example.com .example.com example.com. \
    -bad.example.com bad-.example.com '*.example.com' 'example.com/path' 'example.com;id'; do
    assert_fails valid_domain "$value"
  done
  printf -v value '%064d' 0
  assert_fails valid_domain "$value.example.com"
}

test_ipv4_validation() {
  local value
  for value in 8.8.8.8 1.1.1.1 9.9.9.9; do assert_ok valid_ipv4 "$value"; done
  for value in '' 127.0.0.1 10.0.0.1 172.16.0.1 192.168.0.1 169.254.1.1 \
    100.64.0.1 192.0.2.1 198.51.100.1 203.0.113.1 224.0.0.1 0.0.0.0 255.255.255.255 \
    256.1.1.1 1.2.3 01.1.1.1 ::1 2001:4860:4860::8888; do
    assert_fails valid_ipv4 "$value"
  done
}

test_url_validation() {
  local provider value
  for provider in rainbow redeemgpt exchange cloud0301 jzgoogle; do
    assert_ok valid_url '' "$provider"
    assert_ok valid_url https://api.example.com "$provider"
    assert_ok valid_url http://127.0.0.1:8080 "$provider"
    for value in ftp://api.example.com https:// https://user:secret@example.com \
      'https://example.com?token=secret' 'https://example.com#part' \
      'https://example.com bad' 'https://example.com/"bad' 'https://example.com/`id`' \
      'https://example.com/\bad' https://example.com:0 https://example.com:65536; do
      assert_fails valid_url "$value" "$provider"
    done
  done
  assert_ok valid_url disabled redeemgpt
  assert_ok valid_url disabled exchange
  assert_ok valid_url disabled cloud0301
  assert_ok valid_url disabled jzgoogle
  assert_ok valid_url disabled partner
  assert_ok valid_url https://partner.example.com/ partner
  assert_fails valid_url http://partner.example.com partner
  assert_fails valid_url https://partner.example.com/api/v1/partner partner
  assert_fails valid_url https://partner.example.com?query=1 partner
  assert_fails valid_url disabled rainbow
  assert_ok valid_url https://example.com/api/v1 exchange
  assert_ok valid_url https://example.com/api/v1/ exchange
  assert_fails valid_url https://example.com/wrong-path exchange
  assert_ok valid_url https://0301.cloud/api/open/v1 cloud0301
  assert_ok valid_url https://0301.cloud/api/open/v1/ cloud0301
  assert_fails valid_url https://0301.cloud/wrong-path cloud0301
  assert_fails valid_url https://0301.cloud/api/v1 cloud0301
  assert_ok valid_url https://jzchong.com/api/v1 jzgoogle
  assert_ok valid_url https://jzchong.com/api/v1/ jzgoogle
  assert_fails valid_url https://jzchong.com/api jzgoogle
  assert_fails valid_url https://jzchong.com/wrong-path jzgoogle
  assert_fails valid_url https://example.com/api rainbow
  assert_fails valid_url https://example.com/api/ redeemgpt
}

test_literal_settings() {
  local file="$TEST_ROOT/settings.env" secret
  secret='literal $HOME ${VALUE} "double" '\''single'\'' #hash \\backslash='
  secret+='$(touch '
  secret+="$TEST_ROOT/should-never-exist"
  secret+=')'
  printf 'KEY=%s\nEMPTY=\nKEY=second-value\nLAST=no-newline' "$secret" > "$file"
  assert_equal "$(read_setting "$file" KEY)" "$secret" 'Setting was changed or evaluated'
  assert_equal "$(read_setting "$file" EMPTY fallback)" '' 'Empty setting replaced with fallback'
  assert_equal "$(read_setting "$file" LAST)" no-newline
  assert_equal "$(read_setting "$file" MISSING 'literal $fallback')" 'literal $fallback'
  assert_equal "$(read_setting "$TEST_ROOT/missing.env" KEY fallback)" fallback
  [[ ! -e $TEST_ROOT/should-never-exist ]] || fail 'Setting executed shell code'
}

test_wizard_without_ssh_environment() (
  INSTALL_DIR="$TEST_ROOT/wizard"
  unset SSH_CONNECTION
  WIZARD_SECRET='literal $HOME #hash "quote" '\''single'\'' \\slash'
  exec 3> "$TEST_ROOT/wizard-output"
  curl() { printf '8.8.8.8\n'; }
  ask() {
    case "$1" in
      DOMAIN) printf -v "$1" '%s' 'Activation.Example.COM.' ;;
      TUTORIAL_DOMAIN)
        assert_equal "$3" tutorial.subzy.store 'A legacy installation needs the default tutorial domain'
        printf -v "$1" '%s' 'Tutorial.Example.COM.' ;;
      ACME_EMAIL) printf -v "$1" '%s' 'admin@example.com' ;;
      SERVER_IPV4) printf -v "$1" '%s' "$3" ;;
      DNS_MODE) printf -v "$1" '%s' 2 ;;
      CLIENT_VERSION) printf -v "$1" '%s' - ;;
      SSH_PORT)
        [[ $3 =~ ^[0-9]+$ ]] || fail 'Missing fallback SSH port'
        printf -v "$1" '%s' 02222 ;;
      *) fail 'Unexpected wizard prompt' ;;
    esac
  }
  ask_url() { printf -v "$1" '%s' "$3"; }
  ask_secret() { printf -v "$1" '%s' "$WIZARD_SECRET"; }
  collect_settings > "$TEST_ROOT/wizard-status"
  assert_equal "$DOMAIN" activation.example.com
  assert_equal "$TUTORIAL_DOMAIN" tutorial.example.com
  assert_equal "$SERVER_IPV4" 8.8.8.8
  assert_equal "$SSH_PORT" 2222
  assert_equal "$EXCHANGE_API_KEY" "$WIZARD_SECRET"
  assert_equal "$CLOUD0301_API_KEY" "$WIZARD_SECRET"
  assert_equal "$CLOUD0301_API_SECRET" "$WIZARD_SECRET"
  assert_equal "$PARTNER_API_KEY" "$WIZARD_SECRET"
  assert_equal "$PARTNER_API_SECRET" "$WIZARD_SECRET"
  assert_equal "$CLIENT_VERSION" ''
  assert_equal "$REDEEMGPT_API_BASE_URL" https://redeemgpt.com
  assert_equal "$CLOUD0301_API_BASE_URL" https://0301.cloud
  assert_equal "$JZ_GOOGLE_API_BASE_URL" https://jzchong.com
)

test_secret_prompt_preserve_clear_and_hide() (
  local current='private $HOME #hash "quote"' output="$TEST_ROOT/secret-prompts" value
  exec 3> "$output"
  # Replace only terminal input; the real prompt and assignment logic are exercised.
  read() { printf -v answer '%s' "$SECRET_ANSWER"; }
  SECRET_ANSWER=''
  ask_secret value 'API Secret' "$current"
  assert_equal "$value" "$current" 'Enter must retain the saved secret'
  SECRET_ANSWER='-'
  ask_secret value 'API Secret' "$current"
  assert_equal "$value" '' 'Minus must clear the saved secret'
  SECRET_ANSWER='replacement $secret #hash'
  ask_secret value 'API Secret' "$current"
  assert_equal "$value" "$SECRET_ANSWER" 'Secret input must remain literal'
  exec 3>&-
  [[ $(< "$output") != *"$current"* && $(< "$output") != *"$SECRET_ANSWER"* ]] || fail 'A secret appeared in a terminal prompt'
)

test_wizard_saved_cloud0301_settings() (
  local tutorial_attempts=0
  INSTALL_DIR="$TEST_ROOT/wizard-saved"
  mkdir -p "$INSTALL_DIR/deploy"
  printf 'TUTORIAL_DOMAIN=guide.example.com\n' > "$INSTALL_DIR/.env"
  printf 'CLOUD0301_API_BASE_URL=https://0301.cloud/api/open/v1\nCLOUD0301_API_KEY=stored-key\nCLOUD0301_API_SECRET=stored-secret\nJZ_GOOGLE_API_BASE_URL=disabled\nPARTNER_API_ORIGIN=https://partner.example.com\nPARTNER_API_KEY=stored-partner-key\nPARTNER_API_SECRET=stored-partner-secret\n' > "$INSTALL_DIR/deploy/app.env"
  unset SSH_CONNECTION
  exec 3> "$TEST_ROOT/wizard-saved-output"
  curl() { printf '8.8.8.8\n'; }
  ask() {
    case "$1" in
      DOMAIN) printf -v "$1" '%s' activation.example.com ;;
      TUTORIAL_DOMAIN)
        assert_equal "$3" guide.example.com 'A saved tutorial domain must be offered again'
        tutorial_attempts=$((tutorial_attempts + 1))
        if [[ $tutorial_attempts == 1 ]]; then
          printf -v "$1" '%s' activation.example.com
        else
          printf -v "$1" '%s' "$3"
        fi ;;
      ACME_EMAIL) printf -v "$1" '%s' admin@example.com ;;
      SERVER_IPV4|CLIENT_VERSION|SSH_PORT) printf -v "$1" '%s' "$3" ;;
      DNS_MODE) printf -v "$1" '%s' 2 ;;
      *) fail 'Unexpected wizard prompt' ;;
    esac
  }
  ask_url() { printf -v "$1" '%s' "$3"; }
  ask_secret() {
    case "$1" in
      CLOUD0301_API_KEY) assert_equal "$3" stored-key ;;
      CLOUD0301_API_SECRET) assert_equal "$3" stored-secret ;;
      PARTNER_API_KEY) assert_equal "$3" stored-partner-key ;;
      PARTNER_API_SECRET) assert_equal "$3" stored-partner-secret ;;
      EXCHANGE_API_KEY) ;;
      *) fail 'Unexpected secret prompt' ;;
    esac
    printf -v "$1" '%s' "$3"
  }
  collect_settings > "$TEST_ROOT/wizard-saved-status"
  assert_equal "$CLOUD0301_API_BASE_URL" https://0301.cloud/api/open/v1
  assert_equal "$CLOUD0301_API_KEY" stored-key
  assert_equal "$CLOUD0301_API_SECRET" stored-secret
  assert_equal "$PARTNER_API_ORIGIN" https://partner.example.com
  assert_equal "$PARTNER_API_KEY" stored-partner-key
  assert_equal "$PARTNER_API_SECRET" stored-partner-secret
  assert_equal "$JZ_GOOGLE_API_BASE_URL" disabled 'Disabled JZ Google must remain disabled on upgrade'
  assert_equal "$TUTORIAL_DOMAIN" guide.example.com
  assert_equal "$tutorial_attempts" 2 'The activation and tutorial hosts must differ'
)

test_package_manager_recovery() (
  local case_name
  for case_name in clean dependency locked fatal unrepairable; do
    (
      local calls="$TEST_ROOT/packages-$case_name" count_file="$TEST_ROOT/dpkg-count-$case_name" count
      : > "$calls"
      printf '0\n' > "$count_file"
      dpkg() {
        printf 'dpkg %s\n' "$*" >> "$calls"
        count=$(< "$count_file")
        count=$((count + 1))
        printf '%s\n' "$count" > "$count_file"
        [[ $* == '--force-confdef --force-confold --configure -a' ]] || fail 'Unsafe dpkg arguments'
        if [[ $case_name == fatal ]]; then printf 'dpkg: error: database corrupted\n' >&2; return 2; fi
        if [[ $count == 1 && $case_name == locked ]]; then
          printf 'dpkg: error: dpkg database lock was locked by another process with pid 123\n' >&2
          return 2
        fi
        if [[ $count == 1 && ($case_name == dependency || $case_name == unrepairable) ]]; then
          printf 'dpkg: dependency problems prevent configuration\n' >&2
          return 1
        fi
      }
      apt-get() {
        printf 'apt %s\n' "$*" >> "$calls"
        [[ $* == *'--fix-broken --no-remove install -y'* ]] || fail 'Recovery must preserve installed packages'
        [[ $case_name != unrepairable ]] || return 100
      }
      sleep() {
        [[ $1 == 5 ]] || fail 'Unexpected lock retry delay'
        printf 'sleep %s\n' "$1" >> "$calls"
      }
      if [[ $case_name == fatal || $case_name == unrepairable ]]; then
        local recovery_status=0
        recover_package_manager > "$calls.output" 2>&1 || recovery_status=$?
        if [[ $case_name == fatal ]]; then
          assert_equal "$recovery_status" 2 'Fatal dpkg error must stop without dependency repair'
          [[ $(< "$count_file") == 1 && $(wc -l < "$calls") == 1 ]] || fail 'Fatal dpkg error was retried'
        else
          assert_equal "$recovery_status" 100 'Failed dependency repair must stop installation'
          [[ $(< "$count_file") == 1 ]] || fail 'dpkg retried after failed repair'
        fi
      else
        recover_package_manager > "$calls.output" 2>&1
        case "$case_name" in
          clean)
            [[ $(wc -l < "$calls") == 1 ]] || fail 'Healthy dpkg triggered unnecessary repair' ;;
          dependency)
            [[ $(< "$count_file") == 2 && $(wc -l < "$calls") == 3 ]] || fail 'Dependency recovery sequence is incomplete' ;;
          locked)
            [[ $(< "$count_file") == 2 && $(wc -l < "$calls") == 3 ]] || fail 'Lock conflict did not retry correctly'
            ! grep -q '^apt ' "$calls" || fail 'Lock conflict incorrectly triggered dependency repair' ;;
        esac
      fi
    )
  done
)

dig() {
  [[ $1 == @1.1.1.1 || $1 == @8.8.8.8 ]] || fail 'Unexpected DNS resolver'
  [[ $2 == "$DOMAIN" || $2 == "$TUTORIAL_DOMAIN" ]] || fail 'Unexpected DNS name'
  printf '%s %s %s\n' "$1" "$2" "$3" >> "$TEST_ROOT/dns-calls"
  if [[ $3 == A ]]; then
    if [[ $DNS_CASE == tutorial_mismatch && $2 == "$TUTORIAL_DOMAIN" && $1 == @8.8.8.8 ]]; then
      printf '9.9.9.9\n'; return
    fi
    case "$DNS_CASE:$1" in
      mismatch:@8.8.8.8) printf '9.9.9.9\n' ;;
      multiple:*) printf '%s\n9.9.9.9\n' "$SERVER_IPV4" ;;
      empty:*) return 0 ;;
      failed_a:*) return 9 ;;
      cname:*) printf 'origin.example.com.\n%s\n' "$SERVER_IPV4" ;;
      *) printf '%s\n' "$SERVER_IPV4" ;;
    esac
  elif [[ $3 == AAAA ]]; then
    case "$DNS_CASE:$1" in
      ipv6:@8.8.8.8) printf '2001:4860:4860::8888\n' ;;
      failed_aaaa:*) return 9 ;;
      timeout:*) printf ';; communications error: timed out\n'; return 9 ;;
      cname:*) printf 'origin.example.com.\n' ;;
      *) return 0 ;;
    esac
  else
    fail 'Unexpected DNS query type'
  fi
}

test_dns_checks() {
  DOMAIN=activation.example.com
  TUTORIAL_DOMAIN=tutorial.example.com
  SERVER_IPV4=8.8.8.8
  local scenario
  for scenario in mismatch multiple empty failed_a ipv6 failed_aaaa timeout tutorial_mismatch; do
    DNS_CASE=$scenario
    assert_fails dns_ready
  done
  : > "$TEST_ROOT/dns-calls"
  DNS_CASE=correct
  assert_ok dns_ready
  assert_equal "$(wc -l < "$TEST_ROOT/dns-calls" | tr -d ' ')" 8 'Both domains, resolvers and record families must be queried'
  DNS_CASE=cname
  assert_ok dns_ready
}

# Redirect only the Cloudflare credential temp file away from /run.
mktemp() {
  if [[ ${1:-} == /run/activationsite-cloudflare.* ]]; then
    command mktemp "$TEST_ROOT/cloudflare-credentials.XXXXXXXX"
  else
    command mktemp "$@"
  fi
}

cloudflare_api() {
  local method=$1 path=$2 payload=${3:-}
  [[ -f $CF_CONFIG ]] || fail 'Cloudflare credential file is absent'
  assert_equal "$(stat -c '%a' "$CF_CONFIG")" 600 'Cloudflare credentials must be private'
  [[ ${CF_TOKEN+x} != x ]] || fail 'Cloudflare token remains in the shell variable'
  jq -nc --arg method "$method" --arg path "$path" --arg payload "$payload" \
    '{method:$method,path:$path,payload:$payload}' >> "$CF_CALLS"
  case "$method:$path" in
    GET:zones\?name=activation.example.com\&status=active) printf '{"success":true,"result":[]}' ;;
    GET:zones\?name=example.com\&status=active) printf '{"success":true,"result":[{"id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}]}' ;;
    GET:zones\?name=tutorial.example.net\&status=active) printf '{"success":true,"result":[]}' ;;
    GET:zones\?name=example.net\&status=active)
      if [[ $CF_TUTORIAL_ACCESS == yes ]]; then
        printf '{"success":true,"result":[{"id":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}]}'
      else
        printf '{"success":true,"result":[]}'
      fi ;;
    GET:zones/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/dns_records\?name=activation.example.com\&per_page=100) cat "$CF_RECORDS" ;;
    GET:zones/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/dns_records\?name=tutorial.example.net\&per_page=100) cat "$CF_TUTORIAL_RECORDS" ;;
    PUT:zones/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/dns_records/*|DELETE:zones/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/dns_records/*|POST:zones/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/dns_records)
      printf '{"success":true,"result":{}}' ;;
    PUT:zones/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/dns_records/*|DELETE:zones/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/dns_records/*|POST:zones/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/dns_records)
      printf '{"success":true,"result":{}}' ;;
    *) fail 'Unexpected Cloudflare endpoint' ;;
  esac
}

prepare_cloudflare_fixture() {
  DOMAIN=activation.example.com
  TUTORIAL_DOMAIN=tutorial.example.net
  SERVER_IPV4=8.8.8.8
  CF_TOKEN=fixture_token_that_is_not_a_real_credential
  BACKUP_DIR="$TEST_ROOT/cloudflare-$1"
  mkdir -p "$BACKUP_DIR"
  CF_CALLS="$BACKUP_DIR/calls.jsonl"
  CF_RECORDS="$BACKUP_DIR/input.json"
  CF_TUTORIAL_RECORDS="$BACKUP_DIR/tutorial-input.json"
  CF_TUTORIAL_ACCESS=yes
  : > "$CF_CALLS"
  printf '{"success":true,"result":[]}\n' > "$CF_TUTORIAL_RECORDS"
}

test_cloudflare_exact_name() {
  prepare_cloudflare_fixture existing
  cat > "$CF_RECORDS" <<'JSON'
{"success":true,"result_info":{"total_pages":1},"result":[
 {"id":"11111111111111111111111111111111","name":"activation.example.com","type":"A","content":"1.1.1.1"},
 {"id":"22222222222222222222222222222222","name":"activation.example.com","type":"A","content":"9.9.9.9"},
 {"id":"33333333333333333333333333333333","name":"activation.example.com","type":"AAAA","content":"2001:db8::1"},
 {"id":"44444444444444444444444444444444","name":"activation.example.com","type":"CNAME","content":"old.example.com"},
 {"id":"55555555555555555555555555555555","name":"activation.example.com","type":"TXT","content":"preserve"},
 {"id":"66666666666666666666666666666666","name":"example.com","type":"A","content":"1.1.1.1"},
 {"id":"77777777777777777777777777777777","name":"www.activation.example.com","type":"AAAA","content":"2001:db8::2"}
]}
JSON
  configure_cloudflare >/dev/null
  cmp "$CF_RECORDS" "$BACKUP_DIR/cloudflare-records.json" || fail 'Cloudflare backup differs'
  cmp "$CF_TUTORIAL_RECORDS" "$BACKUP_DIR/cloudflare-tutorial-records.json" || fail 'Tutorial DNS backup differs'
  jq -se '
    ([.[] | select(.method == "DELETE") | .path | split("/")[-1]] | sort) ==
      ["22222222222222222222222222222222","33333333333333333333333333333333","44444444444444444444444444444444"] and
    ([.[] | select(.method == "PUT")] | length) == 1 and
    ([.[] | select(.method == "PUT")][0] | .path | endswith("/11111111111111111111111111111111")) and
    ([.[] | select(.method == "PUT")][0].payload | fromjson) ==
      {type:"A",name:"activation.example.com",content:"8.8.8.8",ttl:120,proxied:false} and
    ([.[] | select(.method == "POST")] | length) == 1 and
    ([.[] | select(.method == "POST")][0].payload | fromjson) ==
      {type:"A",name:"tutorial.example.net",content:"8.8.8.8",ttl:120,proxied:false}
  ' "$CF_CALLS" >/dev/null || fail 'Cloudflare mutated unrelated records or used an incorrect payload'
  assert_equal "$CF_CONFIG" '' 'Credential reference not cleared'
  if compgen -G "$TEST_ROOT/cloudflare-credentials.*" >/dev/null; then fail 'Cloudflare credential file leaked'; fi
}

test_cloudflare_create_and_pagination() {
  prepare_cloudflare_fixture create
  printf '{"success":true,"result":[]}' > "$CF_RECORDS"
  configure_cloudflare >/dev/null
  jq -se '([.[] | select(.method == "POST")] | length) == 2 and ([.[] | select(.method == "DELETE" or .method == "PUT")] | length) == 0' \
    "$CF_CALLS" >/dev/null || fail 'New DNS record was not created correctly'
  prepare_cloudflare_fixture paginated
  printf '{"success":true,"result_info":{"total_pages":2},"result":[]}' > "$CF_RECORDS"
  if (configure_cloudflare) > "$BACKUP_DIR/output" 2>&1; then fail 'Paginated DNS records were accepted'; fi
  jq -se 'all(.[]; .method == "GET")' "$CF_CALLS" >/dev/null || fail 'Paginated result caused a mutation'
  # In the installer the EXIT trap removes a token after a failure.
  rm -f -- "$TEST_ROOT"/cloudflare-credentials.*
}

test_cloudflare_tutorial_preflight() {
  local scenario
  for scenario in access pagination; do
    prepare_cloudflare_fixture "tutorial-$scenario"
    printf '{"success":true,"result":[]}' > "$CF_RECORDS"
    if [[ $scenario == access ]]; then
      CF_TUTORIAL_ACCESS=no
    else
      printf '{"success":true,"result_info":{"total_pages":2},"result":[]}' > "$CF_TUTORIAL_RECORDS"
    fi
    if (configure_cloudflare) > "$BACKUP_DIR/output" 2>&1; then fail 'Invalid tutorial zone was accepted'; fi
    jq -se 'all(.[]; .method == "GET")' "$CF_CALLS" >/dev/null || fail 'Tutorial preflight failure changed the activation DNS'
    rm -f -- "$TEST_ROOT"/cloudflare-credentials.*
  done
}

test_save_project() {
  local source="$TEST_ROOT/source" name secret='literal $HOME #hash "quote" '\''single'\'' \\slash'
  INSTALL_DIR="$TEST_ROOT/installed"
  mkdir -p "$source" "$INSTALL_DIR/deploy" "$INSTALL_DIR/src"
  for name in src server public e2e tutorial deploy docs; do mkdir -p "$source/$name"; done
  for name in package.json package-lock.json tsconfig.json vite.config.ts playwright.config.ts index.html \
    tutorial/index.html Dockerfile .dockerignore compose.yaml deploy.sh .env.example deploy/Caddyfile docs/DEPLOYMENT.md \
    docs/jz-google-api-2026-10-21.md docs/jz-google-integration.md docs/jz-google-review.md; do
    printf 'fixture: %s\n' "$name" > "$source/$name"
  done
  printf 'export default true;\n' > "$source/src/App.tsx"
  printf 'secret\n' > "$source/.env"
  printf 'secret\n' > "$source/src/.env.local"
  printf 'secret\n' > "$source/src/private.env"
  mkdir -p "$source/server/data" "$source/server/backups" "$INSTALL_DIR/data"
  printf 'replacement credential\n' > "$source/server/data/custom-ledger.json"
  printf 'replacement credential\n' > "$source/server/backups/private.json"
  printf 'replacement credential\n' > "$source/server/jz-google-operations.json.bak"
  printf 'existing ledger\n' > "$INSTALL_DIR/data/jz-google-operations.json"
  printf 'stale\n' > "$INSTALL_DIR/src/stale.ts"
  printf 'DOMAIN=old.example.com\nEXTRA_COMPOSE=literal $compose #hash\n' > "$INSTALL_DIR/.env"
  printf 'EXCHANGE_API_KEY=old-secret\nCLOUD0301_API_KEY=old-cloud-key\nCLOUD0301_API_SECRET=old-cloud-secret\nCLOUD0301_STORE_PATH=/app/data/custom-cloud.json\nJZ_GOOGLE_API_BASE_URL=disabled\nJZ_GOOGLE_STORE_PATH=/app/data/custom-jz.json\nPARTNER_API_ORIGIN=https://old-partner.example.com\nPARTNER_API_KEY=old-partner-key\nPARTNER_API_SECRET=old-partner-secret\nPARTNER_STORE_PATH=/app/data/custom-partner\nEXTRA_APP=%s\n' "$secret" > "$INSTALL_DIR/deploy/app.env"
  printf 'old compose\n' > "$INSTALL_DIR/compose.yaml"
  printf 'old proxy\n' > "$INSTALL_DIR/deploy/Caddyfile"
  DOMAIN=activation.example.com TUTORIAL_DOMAIN=tutorial.example.com ACME_EMAIL=admin@example.com
  API_BASE_URL='' REDEEMGPT_API_BASE_URL=https://redeemgpt.com
  EXCHANGE_API_BASE_URL=https://exchange.example.com EXCHANGE_API_KEY=$secret CLIENT_VERSION='literal $client'
  CLOUD0301_API_BASE_URL=https://0301.cloud CLOUD0301_API_KEY='literal $key #hash'
  CLOUD0301_API_SECRET=$secret
  JZ_GOOGLE_API_BASE_URL=https://jz.example.com/api/v1
  PARTNER_API_ORIGIN=https://partner.example.com PARTNER_API_KEY=partner-key PARTNER_API_SECRET=partner-secret
  save_project "$source"
  assert_equal "$(read_setting "$INSTALL_DIR/deploy/app.env" EXCHANGE_API_KEY)" "$secret" 'API secret changed during save'
  assert_equal "$(read_setting "$INSTALL_DIR/deploy/app.env" CLIENT_VERSION)" 'literal $client'
  assert_equal "$(read_setting "$INSTALL_DIR/deploy/app.env" CLOUD0301_API_BASE_URL)" https://0301.cloud
  assert_equal "$(read_setting "$INSTALL_DIR/deploy/app.env" CLOUD0301_API_KEY)" 'literal $key #hash'
  assert_equal "$(read_setting "$INSTALL_DIR/deploy/app.env" CLOUD0301_API_SECRET)" "$secret" '0301 Secret changed during save'
  assert_equal "$(read_setting "$INSTALL_DIR/deploy/app.env" CLOUD0301_STORE_PATH)" /app/data/custom-cloud.json
  assert_equal "$(read_setting "$INSTALL_DIR/deploy/app.env" JZ_GOOGLE_API_BASE_URL)" https://jz.example.com/api/v1
  assert_equal "$(read_setting "$INSTALL_DIR/deploy/app.env" JZ_GOOGLE_STORE_PATH)" /app/data/custom-jz.json
  assert_equal "$(read_setting "$INSTALL_DIR/deploy/app.env" PARTNER_API_ORIGIN)" https://partner.example.com
  assert_equal "$(read_setting "$INSTALL_DIR/deploy/app.env" PARTNER_API_KEY)" partner-key
  assert_equal "$(read_setting "$INSTALL_DIR/deploy/app.env" PARTNER_API_SECRET)" partner-secret
  assert_equal "$(read_setting "$BACKUP_DIR/deploy/app.env" PARTNER_API_SECRET)" old-partner-secret
  assert_equal "$(read_setting "$INSTALL_DIR/deploy/app.env" PARTNER_STORE_PATH)" /app/data/custom-partner
  [[ ${PARTNER_API_KEY+x} != x && ${PARTNER_API_SECRET+x} != x ]] || fail 'Partner credentials were not cleared'
  assert_equal "$(read_setting "$INSTALL_DIR/deploy/app.env" EXTRA_APP)" "$secret" 'Additional app settings must remain literal'
  assert_equal "$(read_setting "$INSTALL_DIR/.env" EXTRA_COMPOSE)" 'literal $compose #hash'
  assert_equal "$(read_setting "$BACKUP_DIR/deploy/app.env" EXCHANGE_API_KEY)" old-secret
  assert_equal "$(read_setting "$BACKUP_DIR/deploy/app.env" CLOUD0301_API_KEY)" old-cloud-key
  assert_equal "$(read_setting "$BACKUP_DIR/deploy/app.env" CLOUD0301_API_SECRET)" old-cloud-secret
  assert_equal "$(read_setting "$BACKUP_DIR/deploy/app.env" JZ_GOOGLE_API_BASE_URL)" disabled
  assert_equal "$(read_setting "$BACKUP_DIR/deploy/app.env" JZ_GOOGLE_STORE_PATH)" /app/data/custom-jz.json
  assert_equal "$(read_setting "$BACKUP_DIR/.env" DOMAIN)" old.example.com
  assert_equal "$(read_setting "$INSTALL_DIR/.env" TUTORIAL_DOMAIN)" tutorial.example.com
  assert_equal "$(stat -c '%a' "$INSTALL_DIR/deploy/app.env")" 600
  assert_equal "$(stat -c '%a' "$INSTALL_DIR/.env")" 600
  assert_equal "$(stat -c '%a' "$INSTALL_DIR")" 755
  assert_equal "$(stat -c '%a' "$INSTALL_DIR/deploy")" 700
  assert_equal "$(stat -c '%a' "$INSTALL_DIR/backups")" 700
  assert_equal "$(stat -c '%a' "$BACKUP_DIR/deploy/app.env")" 600
  [[ -f $INSTALL_DIR/src/App.tsx && -f $INSTALL_DIR/tutorial/index.html && -f $INSTALL_DIR/docs/DEPLOYMENT.md && -f $INSTALL_DIR/.activationsite-managed ]] || fail 'Deployment inputs were not saved'
  [[ ! -e $INSTALL_DIR/src/.env.local && ! -e $INSTALL_DIR/src/private.env && ! -e $INSTALL_DIR/src/stale.ts ]] || fail 'Source secrets or stale files were copied'
  [[ -f $INSTALL_DIR/docs/jz-google-api-2026-10-21.md && -f $INSTALL_DIR/docs/jz-google-integration.md && -f $INSTALL_DIR/docs/jz-google-review.md ]] || fail 'JZ deployment documents were not copied'
  [[ ! -e $INSTALL_DIR/server/data && ! -e $INSTALL_DIR/server/backups && ! -e $INSTALL_DIR/server/jz-google-operations.json.bak ]] || fail 'Source ledgers or replacement-key backups were copied'
  assert_equal "$(< "$INSTALL_DIR/data/jz-google-operations.json")" 'existing ledger' 'Upgrade changed persistent data'
  [[ ${EXCHANGE_API_KEY+x} != x ]] || fail 'API secret variable was not cleared'
  [[ ${CLOUD0301_API_KEY+x} != x && ${CLOUD0301_API_SECRET+x} != x ]] || fail '0301 credentials were not cleared'
}

test_save_project_storage_defaults() (
  INSTALL_DIR="$TEST_ROOT/storage-defaults"
  DOMAIN=activation.example.com TUTORIAL_DOMAIN=tutorial.example.com ACME_EMAIL=admin@example.com
  API_BASE_URL='' REDEEMGPT_API_BASE_URL=disabled EXCHANGE_API_BASE_URL=disabled EXCHANGE_API_KEY='' CLIENT_VERSION=''
  CLOUD0301_API_BASE_URL=disabled CLOUD0301_API_KEY='' CLOUD0301_API_SECRET='' JZ_GOOGLE_API_BASE_URL=disabled
  save_project "$INSTALL_DIR"
  assert_equal "$(read_setting "$INSTALL_DIR/deploy/app.env" CLOUD0301_STORE_PATH)" /app/data/cloud0301-orders.json
  assert_equal "$(read_setting "$INSTALL_DIR/deploy/app.env" JZ_GOOGLE_STORE_PATH)" /app/data/jz-google-operations.json
  assert_equal "$(read_setting "$INSTALL_DIR/deploy/app.env" JZ_GOOGLE_API_BASE_URL)" disabled
)

test_cloud0301_runtime_storage() {
  python3 - "$PROJECT_ROOT" <<'PY'
from pathlib import Path
import sys
root = Path(sys.argv[1])
compose = (root / 'compose.yaml').read_text()
dockerfile = (root / 'Dockerfile').read_text()
assert '      - app_data:/app/data\n' in compose, 'Persistent ledger mount missing'
assert '\nvolumes:\n  app_data:\n' in compose, 'Named ledger volume missing'
assert '    read_only: true\n' in compose, 'Root filesystem must remain read-only'
assert 'CLOUD0301_STORE_PATH=/app/data/cloud0301-orders.json' in dockerfile, 'Image default ledger path is outside the volume'
assert 'JZ_GOOGLE_STORE_PATH=/app/data/jz-google-operations.json' in dockerfile, 'JZ image default ledger path is outside the volume'
assert dockerfile.index('RUN install -d -m 0700 -o node -g node /app/data') < dockerfile.index('\nUSER node\n'), 'Volume directory must belong to the runtime user'
PY
}

test_installer_payload() {
  local fixture="$TEST_ROOT/package" name
  mkdir -p "$fixture/scripts"
  cp "$PROJECT_ROOT/scripts/make-installer.sh" "$fixture/scripts/make-installer.sh"
  for name in src server public e2e tutorial deploy docs; do mkdir -p "$fixture/$name"; done
  for name in package.json package-lock.json tsconfig.json vite.config.ts playwright.config.ts index.html \
    Dockerfile .dockerignore compose.yaml deploy/Caddyfile deploy.sh .env.example \
    docs/jz-google-api-2026-10-21.md docs/jz-google-integration.md docs/jz-google-review.md; do
    printf 'fixture\n' > "$fixture/$name"
  done
  mkdir -p "$fixture/server/data" "$fixture/server/backups"
  for name in server/data/custom-ledger.json server/backups/replacement.json server/jz-google-operations.json \
    server/jz-google-operations.json.write.lock server/jz-google-operations.json.credential.bak \
    server/cloud0301-orders.json.bak server/private.env server/.env.local; do
    printf 'private credential\n' > "$fixture/$name"
  done
  bash "$fixture/scripts/make-installer.sh" > "$fixture/package-output"
  python3 - "$fixture/artifacts/install-activationsite.sh" <<'PY'
from io import BytesIO
from pathlib import Path
import sys, tarfile
installer = Path(sys.argv[1]).read_bytes()
payload = installer.split(b'\n__ACTIVATIONSITE_PAYLOAD_BELOW__\n', 1)[1]
with tarfile.open(fileobj=BytesIO(payload), mode='r:gz') as archive:
    names = archive.getnames()
    for document in ['docs/jz-google-api-2026-10-21.md', 'docs/jz-google-integration.md', 'docs/jz-google-review.md']:
        assert document in names, f'Missing JZ document: {document}'
    for name in names:
        assert not any(part in ('data', 'backups') for part in Path(name).parts), f'Private data packaged: {name}'
        assert not Path(name).name.startswith(('jz-google-operations', 'cloud0301-orders')), f'Ledger recovery file packaged: {name}'
        assert name == '.env.example' or (not name.endswith('.env') and not Path(name).name.startswith('.env.')), f'Private settings packaged: {name}'
PY
}

test_tutorial_runtime_configuration() {
  python3 - "$PROJECT_ROOT" <<'PY'
from pathlib import Path
import sys
root = Path(sys.argv[1])
compose = (root / 'compose.yaml').read_text()
caddy = (root / 'deploy/Caddyfile').read_text()
assert compose.count('      TUTORIAL_DOMAIN: ${TUTORIAL_DOMAIN:-tutorial.subzy.store}\n') == 2, 'App and Caddy must share the tutorial host and legacy default'
assert '{$DOMAIN}, {$TUTORIAL_DOMAIN} {' in caddy, 'Both hosts must receive HTTPS and reach the same app'
assert 'reverse_proxy app:3001' in caddy, 'Both sites must start together'
PY
}

test_https_verifies_both_sites() (
  local scenario
  for scenario in ready missing_tutorial; do
    (
      DOMAIN=activation.example.com TUTORIAL_DOMAIN=tutorial.example.com
      INSTALL_DIR="$TEST_ROOT/https-$scenario"
      mkdir -p "$INSTALL_DIR"
      compose() { printf '%s\n' "$*" >> "$INSTALL_DIR/compose-calls"; }
      curl() {
        printf '%s\n' "$*" >> "$INSTALL_DIR/https-calls"
        case "$*" in
          *"https://$DOMAIN/api/config"*)
            [[ $* == *"--resolve $DOMAIN:443:127.0.0.1"* ]] || fail 'Main TLS check missed the origin'
            printf '{"providers":{"rainbow":{},"redeemgpt":{},"exchange":{}}}' ;;
          *"https://$DOMAIN/"*) return 0 ;;
          *"https://$TUTORIAL_DOMAIN/"*)
            [[ $* == *"--resolve $TUTORIAL_DOMAIN:443:127.0.0.1"* ]] || fail 'Tutorial TLS check missed the origin'
            [[ $scenario == ready ]] ;;
          *) fail 'Unexpected HTTPS verification' ;;
        esac
      }
      sleep() { SECONDS=$((SECONDS + 301)); }
      if [[ $scenario == ready ]]; then
        start_and_verify > "$INSTALL_DIR/output"
        [[ $(< "$INSTALL_DIR/output") == *"https://$TUTORIAL_DOMAIN"* ]] || fail 'Tutorial URL is absent from successful installation'
      else
        if start_and_verify > "$INSTALL_DIR/output" 2>&1; then fail 'Unavailable tutorial site passed HTTPS verification'; fi
      fi
      [[ $(< "$INSTALL_DIR/https-calls") == *"https://$TUTORIAL_DOMAIN/"* ]] || fail 'Tutorial HTTPS was never checked'
    )
  done
)

run_test test_domain_validation
run_test test_ipv4_validation
run_test test_url_validation
run_test test_literal_settings
run_test test_wizard_without_ssh_environment
run_test test_secret_prompt_preserve_clear_and_hide
run_test test_wizard_saved_cloud0301_settings
run_test test_package_manager_recovery
run_test test_dns_checks
run_test test_cloudflare_exact_name
run_test test_cloudflare_create_and_pagination
run_test test_cloudflare_tutorial_preflight
run_test test_save_project
run_test test_save_project_storage_defaults
run_test test_cloud0301_runtime_storage
run_test test_installer_payload
run_test test_tutorial_runtime_configuration
run_test test_https_verifies_both_sites
printf '\nAll %s deployment tests passed; no external systems were changed.\n' "$PASSED"
