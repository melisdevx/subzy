#!/usr/bin/env bash
# Ubuntu 24.04 installer. Can also be sourced by the isolated deployment tests.
set -Eeuo pipefail
set +x
umask 077

INSTALL_DIR=/opt/activationsite
CF_CONFIG=''
STAGE='подготовка'

info() { printf '\n→ %s\n' "$*"; }
die() { printf '\nОшибка: %s\n' "$*" >&2; exit 1; }
cleanup() { if [[ -n ${CF_CONFIG:-} ]]; then rm -f -- "$CF_CONFIG"; fi; }
on_error() {
  local status=$?
  printf '\nУстановка остановлена: %s (код %s, строка %s).\n' "$STAGE" "$status" "$1" >&2
  printf 'Исправьте причину и запустите установщик повторно. Сохранённые настройки будут предложены снова.\n' >&2
  if [[ -f $INSTALL_DIR/compose.yaml && -f $INSTALL_DIR/.env ]]; then
    printf 'Диагностика: cd %s && sudo docker compose ps && sudo docker compose logs --tail=80\n' "$INSTALL_DIR" >&2
  fi
  exit "$status"
}

ask() {
  local name=$1 label=$2 default=${3:-} answer
  printf '%s' "$label" >&3
  [[ -z $default ]] || printf ' [%s]' "$default" >&3
  printf ': ' >&3
  IFS= read -r answer <&3 || die 'Ввод прерван.'
  printf -v "$name" '%s' "${answer:-$default}"
}

ask_secret() {
  local name=$1 label=$2 current=${3:-} answer
  printf '%s' "$label" >&3
  if [[ -n $current ]]; then printf ' [Enter — сохранить, - — очистить]' >&3; fi
  printf ': ' >&3
  IFS= read -rs answer <&3 || die 'Ввод прерван.'
  printf '\n' >&3
  [[ $answer != '-' ]] || { printf -v "$name" '%s' ''; return; }
  printf -v "$name" '%s' "${answer:-$current}"
}

# Read literal KEY=value, never execute an environment file as shell code.
read_setting() {
  local file=$1 key=$2 fallback=${3:-} line
  if [[ -f $file ]]; then
    while IFS= read -r line || [[ -n $line ]]; do
      if [[ $line == "$key="* ]]; then printf '%s' "${line#*=}"; return; fi
    done < "$file"
  fi
  printf '%s' "$fallback"
}

# Retain additional literal settings when regenerating the managed values.
preserve_other_settings() {
  local file=$1 line key
  shift
  [[ -f $file ]] || return 0
  while IFS= read -r line || [[ -n $line ]]; do
    [[ $line =~ ^([a-zA-Z_][a-zA-Z0-9_]*)= ]] || continue
    key=${BASH_REMATCH[1]}
    case " $* " in
      *" $key "*) ;;
      *) printf '%s\n' "$line" ;;
    esac
  done < "$file"
}

valid_domain() {
  local domain=$1 label
  [[ ${#domain} -le 253 && $domain == *.* && $domain != *..* ]] || return 1
  [[ $domain =~ ^[a-z0-9.-]+$ && ! $domain =~ ^[0-9.]+$ ]] || return 1
  local -a labels
  IFS=. read -ra labels <<< "$domain"
  for label in "${labels[@]}"; do
    [[ ${#label} -ge 1 && ${#label} -le 63 && $label != -* && $label != *- ]] || return 1
  done
  [[ $domain != *. && $domain != *.localhost && $domain != *.local && $domain != *.test && $domain != *.invalid ]]
}

valid_ipv4() {
  python3 - "$1" <<'PY'
import ipaddress, sys
try:
    ip = ipaddress.ip_address(sys.argv[1])
    sys.exit(0 if ip.version == 4 and ip.is_global and not ip.is_multicast else 1)
except ValueError:
    sys.exit(1)
PY
}

valid_url() {
  python3 - "$1" "$2" <<'PY'
import sys
from urllib.parse import urlsplit
value, provider = sys.argv[1:]
if not value or (value == 'disabled' and provider != 'rainbow'):
    sys.exit(0)
try:
    url = urlsplit(value)
    valid = (url.scheme in ('https', 'http') and url.hostname and
             not url.username and not url.password and not url.query and not url.fragment and
             not any(c.isspace() or ord(c) < 32 for c in value) and
             all(c not in value for c in '\\"\'`'))
    if url.port is not None:
        valid = valid and 1 <= url.port <= 65535
    if provider in ('exchange', 'jzgoogle'):
        valid = valid and url.path.rstrip('/') in ('', '/api/v1')
    elif provider == 'partner':
        valid = valid and url.scheme == 'https' and url.path in ('', '/') and all(c not in value for c in '?#!@')
    elif provider == 'cloud0301':
        valid = valid and url.path.rstrip('/') in ('', '/api/open/v1')
    else:
        valid = valid and not url.path.rstrip('/').endswith('/api')
    sys.exit(0 if valid else 1)
except ValueError:
    sys.exit(1)
PY
}

ask_url() {
  local name=$1 label=$2 current=$3 provider=$4 value
  while true; do
    ask value "$label (пустое значение: -, Enter: сохранить)" "$current"
    [[ $value != '-' ]] || value=''
    if valid_url "$value" "$provider"; then printf -v "$name" '%s' "$value"; return; fi
    if [[ $provider == partner ]]; then
      printf 'Укажите HTTPS origin без пути, параметров и фрагмента, например https://partner.example.com.\n' >&3
      continue
    fi
    printf 'Нужен http(s) URL без пароля и параметров; Exchange и JZ Google допускают /api/v1, 0301.cloud — /api/open/v1.\n' >&3
  done
}

compose() {
  # Prevent ambient shell values or a user's COMPOSE_FILE from replacing our settings.
  env -u DOMAIN -u TUTORIAL_DOMAIN -u ACME_EMAIL -u COMPOSE_FILE -u COMPOSE_PROFILES \
    docker compose --project-name activationsite --project-directory "$INSTALL_DIR" \
      --env-file "$INSTALL_DIR/.env" -f "$INSTALL_DIR/compose.yaml" "$@"
}

configure_pending_packages() {
  local output status deadline=$((SECONDS + 180))
  while true; do
    if output=$(LC_ALL=C dpkg --force-confdef --force-confold --configure -a 2>&1); then
      [[ -z $output ]] || printf '%s\n' "$output"
      return 0
    else
      status=$?
    fi
    printf '%s\n' "$output" >&2
    # Ubuntu can still be running its initial unattended upgrade. Wait for a
    # genuine lock conflict; do not retry arbitrary maintainer-script failures.
    if [[ $status != 2 || $output != *'locked by'* || $SECONDS -ge $deadline ]]; then
      return "$status"
    fi
    printf 'Другой процесс обновляет пакеты; ожидаю освобождения dpkg...\n'
    sleep 5
  done
}

recover_package_manager() {
  STAGE='завершение прерванной настройки пакетов Ubuntu'
  info 'Завершаю незаконченные операции dpkg'
  local status
  if configure_pending_packages; then
    return 0
  else
    status=$?
  fi
  # dpkg exit 1 means package/dependency configuration failed; exit 2 is a
  # fatal error (including a still-held lock) and must stop installation.
  [[ $status == 1 ]] || return "$status"
  info 'Восстанавливаю зависимости пакетов'
  # Do not remove packages (in particular SSH) to resolve a broken dependency.
  apt-get -o DPkg::Lock::Timeout=180 \
    -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold \
    --fix-broken --no-remove install -y || return "$?"
  configure_pending_packages
}

install_dependencies() {
  STAGE='установка системных пакетов и Docker'
  export DEBIAN_FRONTEND=noninteractive
  info 'Устанавливаю необходимые пакеты Ubuntu'
  apt-get -o DPkg::Lock::Timeout=180 update
  recover_package_manager
  STAGE='установка системных пакетов и Docker'
  apt-get -o DPkg::Lock::Timeout=180 install -y --no-install-recommends \
    ca-certificates curl jq dnsutils python3 rsync ufw openssl iproute2
  if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1; then
    local pkg
    for pkg in docker.io docker-compose docker-compose-v2 docker-doc docker-buildx podman-docker containerd runc; do
      if dpkg-query -W -f='${Status}' "$pkg" 2>/dev/null | grep -q '^install ok installed$'; then
        die "Найден пакет $pkg, конфликтующий с Docker CE. Установщик рассчитан на чистый VPS; существующие контейнеры не удалены."
      fi
    done
    install -d -m 0755 /etc/apt/keyrings
    curl --fail --silent --show-error --retry 3 --connect-timeout 15 --max-time 90 \
      https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
    chmod 0644 /etc/apt/keyrings/docker.asc
    cat > /etc/apt/sources.list.d/docker.sources <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: noble
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
EOF
    chmod 0644 /etc/apt/sources.list.d/docker.sources
    apt-get -o DPkg::Lock::Timeout=180 update
    apt-get -o DPkg::Lock::Timeout=180 install -y --no-install-recommends \
      docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  fi
  local version
  version=$(docker compose version --short)
  version=${version#v}
  dpkg --compare-versions "${version%%-*}" ge 2.30.0 || die 'Нужен Docker Compose >= 2.30. Обновите docker-compose-plugin через apt.'
  systemctl enable --now docker
  docker info >/dev/null
}

collect_settings() {
  STAGE='ввод настроек'
  info 'Настройка двух сайтов. Введите полные домены; оба домена должны принадлежать вам.'
  local value detected email_default ssh_default
  value=$(read_setting "$INSTALL_DIR/.env" DOMAIN)
  while true; do
    ask DOMAIN 'Домен активации (без https:// и пути)' "$value"
    DOMAIN=${DOMAIN,,}
    DOMAIN=${DOMAIN%.}
    if valid_domain "$DOMAIN"; then break; fi
    printf 'Введите публичное доменное имя; для кириллицы используйте punycode (xn--...).\n' >&3
  done
  value=$(read_setting "$INSTALL_DIR/.env" TUTORIAL_DOMAIN tutorial.subzy.store)
  while true; do
    ask TUTORIAL_DOMAIN 'Домен инструкций (без https:// и пути)' "$value"
    TUTORIAL_DOMAIN=${TUTORIAL_DOMAIN,,}
    TUTORIAL_DOMAIN=${TUTORIAL_DOMAIN%.}
    if valid_domain "$TUTORIAL_DOMAIN" && [[ $TUTORIAL_DOMAIN != "$DOMAIN" ]]; then break; fi
    printf 'Введите публичный домен инструкций, отличающийся от домена активации.\n' >&3
  done
  email_default=$(read_setting "$INSTALL_DIR/.env" ACME_EMAIL)
  while true; do
    ask ACME_EMAIL 'Email для регистрации сертификата' "$email_default"
    [[ $ACME_EMAIL =~ ^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$ ]] && break
    printf 'Проверьте email.\n' >&3
  done
  detected=$(curl -4fsS --connect-timeout 5 --max-time 10 https://api.ipify.org 2>/dev/null || \
    curl -4fsS --connect-timeout 5 --max-time 10 https://ipv4.icanhazip.com 2>/dev/null || true)
  valid_ipv4 "$detected" || detected=''
  while true; do
    ask SERVER_IPV4 'Публичный IPv4 этого VPS' "$detected"
    valid_ipv4 "$SERVER_IPV4" && break
    printf 'Нужен публичный IPv4 (IPv6-only VPS этим установщиком не поддерживается).\n' >&3
  done
  printf '\nDNS: 1 — Cloudflare API (автоматически); 2 — записи уже настроены / другой провайдер.\n' >&3
  while true; do
    ask DNS_MODE 'Способ настройки DNS' '2'
    [[ $DNS_MODE == 1 || $DNS_MODE == 2 ]] && break
  done
  if [[ $DNS_MODE == 1 ]]; then
    printf 'Будут созданы A-записи %s и %s → %s (DNS only).\n' "$DOMAIN" "$TUTORIAL_DOMAIN" "$SERVER_IPV4" >&3
    printf 'Существующие A/AAAA/CNAME только для этих двух имён будут заменены; остальные записи сохранятся.\n' >&3
    printf 'Нужен Cloudflare API Token с Zone:Read и DNS:Edit для зон обоих доменов; их NS уже должны вести на Cloudflare.\n' >&3
    while true; do
      ask_secret CF_TOKEN 'Cloudflare API Token (ввод скрыт)'
      [[ $CF_TOKEN =~ ^[A-Za-z0-9_-]{20,}$ ]] && break
      printf 'Токен пуст или содержит недопустимые символы.\n' >&3
    done
  fi
  printf '\nНастройки поставщиков. Адреса и ключи выдаёт оператор соответствующего API.\n' >&3
  ask_url API_BASE_URL 'Rainbow URL' "$(read_setting "$INSTALL_DIR/deploy/app.env" API_BASE_URL)" rainbow
  ask_url REDEEMGPT_API_BASE_URL 'RedeemGPT URL (disabled — отключить)' \
    "$(read_setting "$INSTALL_DIR/deploy/app.env" REDEEMGPT_API_BASE_URL https://redeemgpt.com)" redeemgpt
  ask_url EXCHANGE_API_BASE_URL 'Exchange Station URL (disabled — отключить)' \
    "$(read_setting "$INSTALL_DIR/deploy/app.env" EXCHANGE_API_BASE_URL)" exchange
  ask_secret EXCHANGE_API_KEY 'Exchange API key, если выдан оператором (можно Enter)' \
    "$(read_setting "$INSTALL_DIR/deploy/app.env" EXCHANGE_API_KEY)"
  ask_url CLOUD0301_API_BASE_URL '0301.cloud URL (disabled — отключить)' \
    "$(read_setting "$INSTALL_DIR/deploy/app.env" CLOUD0301_API_BASE_URL https://0301.cloud)" cloud0301
  ask_secret CLOUD0301_API_KEY '0301.cloud API Key (ввод скрыт; без Key и Secret канал отключён)' \
    "$(read_setting "$INSTALL_DIR/deploy/app.env" CLOUD0301_API_KEY)"
  ask_secret CLOUD0301_API_SECRET '0301.cloud API Secret (ввод скрыт)' \
    "$(read_setting "$INSTALL_DIR/deploy/app.env" CLOUD0301_API_SECRET)"
  ask_url JZ_GOOGLE_API_BASE_URL 'JZ Google URL (disabled — отключить; API credentials не нужны)' \
    "$(read_setting "$INSTALL_DIR/deploy/app.env" JZ_GOOGLE_API_BASE_URL https://jzchong.com)" jzgoogle
  ask_url PARTNER_API_ORIGIN 'ChatGPT Partner Origin (disabled — отключить)' \
    "$(read_setting "$INSTALL_DIR/deploy/app.env" PARTNER_API_ORIGIN)" partner
  ask_secret PARTNER_API_KEY 'ChatGPT Partner API Key (ввод скрыт)' \
    "$(read_setting "$INSTALL_DIR/deploy/app.env" PARTNER_API_KEY)"
  ask_secret PARTNER_API_SECRET 'ChatGPT Partner API Secret (ввод скрыт)' \
    "$(read_setting "$INSTALL_DIR/deploy/app.env" PARTNER_API_SECRET)"
  ask CLIENT_VERSION 'CLIENT_VERSION для Rainbow (необязательно, - — очистить)' \
    "$(read_setting "$INSTALL_DIR/deploy/app.env" CLIENT_VERSION)"
  [[ $CLIENT_VERSION != '-' ]] || CLIENT_VERSION=''
  [[ ! $EXCHANGE_API_KEY =~ [[:cntrl:]] && ! $CLOUD0301_API_KEY =~ [[:cntrl:]] \
    && ! $CLOUD0301_API_SECRET =~ [[:cntrl:]] && ! $PARTNER_API_KEY =~ [[:cntrl:]] \
    && ! $PARTNER_API_SECRET =~ [[:cntrl:]] && ! $CLIENT_VERSION =~ [[:cntrl:]] ]] || die 'Управляющие символы в настройках недопустимы.'
  ssh_default=${SSH_CONNECTION:-}
  ssh_default=${ssh_default##* }
  if [[ ! $ssh_default =~ ^[0-9]+$ ]]; then
    ssh_default=$(/usr/sbin/sshd -T 2>/dev/null | awk '$1 == "port" { print $2; exit }' || true)
  fi
  [[ $ssh_default =~ ^[0-9]+$ ]] || ssh_default=22
  while true; do
    ask SSH_PORT 'Порт вашего SSH-подключения (сохраним доступ в firewall)' "$ssh_default"
    if [[ $SSH_PORT =~ ^[0-9]{1,5}$ ]] && (( 10#$SSH_PORT >= 1 && 10#$SSH_PORT <= 65535 )); then
      SSH_PORT=$((10#$SSH_PORT)); break
    fi
    printf 'Нужен порт 1–65535.\n' >&3
  done
  printf '\nУстановлю активацию https://%s и инструкции https://%s в %s. HTTPS включится после проверки DNS.\n' "$DOMAIN" "$TUTORIAL_DOMAIN" "$INSTALL_DIR" >&3
  printf 'Для сертификата порты 80 и 443 должны быть доступны также в панели firewall вашего VPS-провайдера.\n' >&3
}

check_ports() {
  local ids id port existing
  ids=$(docker ps -q)
  if [[ -n $ids ]]; then
    while IFS= read -r id; do
      existing=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}/{{index .Config.Labels "com.docker.compose.service"}}' "$id")
      [[ $existing != activationsite/caddy ]] || continue
      if docker port "$id" 2>/dev/null | grep -Eq ':(80|443)$'; then
        die "Другой контейнер ($id) уже использует порт 80/443. Освободите порт или используйте чистый VPS."
      fi
    done <<< "$ids"
  fi
  for port in 80 443; do
    # Docker's own userland proxy is expected on repeated installations.
    existing=$(ss -H -ltnp "sport = :$port" | grep -v '"docker-proxy"' || true)
    [[ -z $existing ]] || die "Порт TCP $port занят другим процессом. Освободите его и повторите запуск."
  done
  existing=$(ss -H -lunp 'sport = :443' | grep -v '"docker-proxy"' || true)
  [[ -z $existing ]] || die 'Порт UDP 443 занят другим процессом.'
}

save_project() {
  STAGE='сохранение проекта и конфигурации'
  local source=$1 item cloud_store_path jz_store_path
  cloud_store_path=$(read_setting "$INSTALL_DIR/deploy/app.env" CLOUD0301_STORE_PATH /app/data/cloud0301-orders.json)
  jz_store_path=$(read_setting "$INSTALL_DIR/deploy/app.env" JZ_GOOGLE_STORE_PATH /app/data/jz-google-operations.json)
  install -d -m 0755 "$INSTALL_DIR"
  install -d -m 0700 "$INSTALL_DIR/backups"
  printf 'activationsite-v1\n' > "$INSTALL_DIR/.activationsite-managed"
  BACKUP_DIR=$(mktemp -d "$INSTALL_DIR/backups/$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")
  for item in .env deploy/app.env deploy/Caddyfile compose.yaml; do
    if [[ -f $INSTALL_DIR/$item ]]; then
      install -D -m 0600 "$INSTALL_DIR/$item" "$BACKUP_DIR/$item"
    fi
  done
  if [[ $source != "$INSTALL_DIR" ]]; then
    # Copy only deployment inputs; never import a development .env or node_modules.
    for item in src server public e2e tutorial; do
      install -d -m 0755 "$INSTALL_DIR/$item"
      rsync -a --delete --exclude='.env*' --exclude='*.env' --exclude='node_modules' --exclude='*.log' \
        --exclude=data --exclude=backups --exclude='cloud0301-orders*.json*' --exclude='jz-google-operations*.json*' \
        "$source/$item/" "$INSTALL_DIR/$item/"
    done
    for item in package.json package-lock.json tsconfig.json vite.config.ts playwright.config.ts index.html \
      Dockerfile .dockerignore compose.yaml deploy.sh .env.example; do
      install -m 0644 "$source/$item" "$INSTALL_DIR/$item"
    done
    install -D -m 0644 "$source/deploy/Caddyfile" "$INSTALL_DIR/deploy/Caddyfile"
    for item in docs/DEPLOYMENT.md docs/jz-google-api-2026-10-21.md docs/jz-google-integration.md docs/jz-google-review.md; do
      if [[ -f $source/$item ]]; then
        install -D -m 0644 "$source/$item" "$INSTALL_DIR/$item"
      fi
    done
  fi
  install -d -m 0700 "$INSTALL_DIR/deploy"
  {
    printf 'DOMAIN=%s\nTUTORIAL_DOMAIN=%s\nACME_EMAIL=%s\n' "$DOMAIN" "$TUTORIAL_DOMAIN" "$ACME_EMAIL"
    preserve_other_settings "$BACKUP_DIR/.env" DOMAIN TUTORIAL_DOMAIN ACME_EMAIL
  } > "$INSTALL_DIR/.env"
  {
    printf 'NODE_ENV=production\nHOST=0.0.0.0\nPORT=3001\n'
    printf 'API_BASE_URL=%s\nREDEEMGPT_API_BASE_URL=%s\n' "$API_BASE_URL" "$REDEEMGPT_API_BASE_URL"
    printf 'EXCHANGE_API_BASE_URL=%s\nEXCHANGE_API_KEY=%s\nCLIENT_VERSION=%s\n' \
      "$EXCHANGE_API_BASE_URL" "$EXCHANGE_API_KEY" "$CLIENT_VERSION"
    printf 'CLOUD0301_API_BASE_URL=%s\nCLOUD0301_API_KEY=%s\nCLOUD0301_API_SECRET=%s\n' \
      "$CLOUD0301_API_BASE_URL" "$CLOUD0301_API_KEY" "$CLOUD0301_API_SECRET"
    printf 'CLOUD0301_STORE_PATH=%s\n' "$cloud_store_path"
    printf 'JZ_GOOGLE_API_BASE_URL=%s\nJZ_GOOGLE_STORE_PATH=%s\n' "$JZ_GOOGLE_API_BASE_URL" "$jz_store_path"
    printf 'PARTNER_API_ORIGIN=%s\nPARTNER_API_KEY=%s\nPARTNER_API_SECRET=%s\n' \
      "${PARTNER_API_ORIGIN:-}" "${PARTNER_API_KEY:-}" "${PARTNER_API_SECRET:-}"
    preserve_other_settings "$BACKUP_DIR/deploy/app.env" NODE_ENV HOST PORT API_BASE_URL REDEEMGPT_API_BASE_URL \
      EXCHANGE_API_BASE_URL EXCHANGE_API_KEY CLIENT_VERSION CLOUD0301_API_BASE_URL CLOUD0301_API_KEY \
      CLOUD0301_API_SECRET CLOUD0301_STORE_PATH JZ_GOOGLE_API_BASE_URL JZ_GOOGLE_STORE_PATH \
      PARTNER_API_ORIGIN PARTNER_API_KEY PARTNER_API_SECRET
  } > "$INSTALL_DIR/deploy/app.env"
  chmod 0600 "$INSTALL_DIR/.env" "$INSTALL_DIR/deploy/app.env"
  unset EXCHANGE_API_KEY CLOUD0301_API_KEY CLOUD0301_API_SECRET PARTNER_API_KEY PARTNER_API_SECRET
}

cloudflare_api() {
  local method=$1 path=$2 payload=${3:-} response
  local -a args=(--config "$CF_CONFIG" --silent --show-error --fail-with-body --connect-timeout 10 --max-time 45
    --request "$method" "https://api.cloudflare.com/client/v4/$path")
  [[ $method != GET ]] || args+=(--retry 2)
  [[ -z $payload ]] || args+=(--data "$payload")
  if ! response=$(curl "${args[@]}"); then
    printf '%s' "$response" | jq -r '.errors[]?.message // empty' >&2 || true
    die 'Cloudflare API недоступен или отклонил запрос. Проверьте токен и права зоны.'
  fi
  if ! jq -e '.success == true' >/dev/null <<< "$response"; then
    jq -r '.errors[]?.message // "Неизвестная ошибка Cloudflare"' <<< "$response" >&2
    die 'Не удалось настроить DNS через Cloudflare.'
  fi
  printf '%s' "$response"
}

cloudflare_zone() {
  local zone_name=$1 zone_id='' result
  while [[ $zone_name == *.* ]]; do
    result=$(cloudflare_api GET "zones?name=$zone_name&status=active") || return "$?"
    zone_id=$(jq -r '.result[0].id // empty' <<< "$result")
    [[ -z $zone_id ]] || break
    zone_name=${zone_name#*.}
  done
  [[ $zone_id =~ ^[a-f0-9]{32}$ ]] || die "Активная зона Cloudflare для $1 не найдена. Проверьте права токена и NS домена."
  printf '%s' "$zone_id"
}

configure_cloudflare() {
  STAGE='настройка Cloudflare DNS'
  CF_CONFIG=$(mktemp /run/activationsite-cloudflare.XXXXXX)
  printf 'header = "Authorization: Bearer %s"\nheader = "Content-Type: application/json"\n' "$CF_TOKEN" > "$CF_CONFIG"
  unset CF_TOKEN
  local domain zone_id records record_id type first_a payload index
  local -a domains=("$DOMAIN" "$TUTORIAL_DOMAIN") zones=()
  local -a backups=("$BACKUP_DIR/cloudflare-records.json" "$BACKUP_DIR/cloudflare-tutorial-records.json")
  # Check access and save records for both names before changing either one.
  for index in "${!domains[@]}"; do
    domain=${domains[$index]}
    zones[$index]=$(cloudflare_zone "$domain") || return "$?"
    records=$(cloudflare_api GET "zones/${zones[$index]}/dns_records?name=$domain&per_page=100") || return "$?"
    [[ $(jq -r '.result_info.total_pages // 1' <<< "$records") -le 1 ]] || die "Более 100 DNS-записей для $domain: настройте его вручную."
    printf '%s\n' "$records" > "${backups[$index]}"
  done
  for index in "${!domains[@]}"; do
    domain=${domains[$index]}
    zone_id=${zones[$index]}
    records=$(< "${backups[$index]}")
    first_a=''
    payload=$(jq -nc --arg name "$domain" --arg ip "$SERVER_IPV4" \
      '{type:"A",name:$name,content:$ip,ttl:120,proxied:false}')
    while IFS=$'\t' read -r record_id type; do
      [[ -n $record_id ]] || continue
      [[ $record_id =~ ^[a-f0-9]{32}$ ]] || die 'Cloudflare вернул некорректный ID записи.'
      if [[ $type == A && -z $first_a ]]; then
        first_a=$record_id
      else
        cloudflare_api DELETE "zones/$zone_id/dns_records/$record_id" >/dev/null || return "$?"
      fi
    done < <(jq -r --arg name "$domain" '.result[] | select(.name == $name) | select(.type == "A" or .type == "AAAA" or .type == "CNAME") | [.id,.type] | @tsv' <<< "$records")
    if [[ -n $first_a ]]; then
      cloudflare_api PUT "zones/$zone_id/dns_records/$first_a" "$payload" >/dev/null || return "$?"
    else
      cloudflare_api POST "zones/$zone_id/dns_records" "$payload" >/dev/null || return "$?"
    fi
  done
  rm -f -- "$CF_CONFIG"
  CF_CONFIG=''
  info "DNS настроен: $DOMAIN и $TUTORIAL_DOMAIN → $SERVER_IPV4. Прежние записи сохранены в $BACKUP_DIR"
}

dns_ready() {
  local domain resolver answer v4 v6
  for domain in "$DOMAIN" "$TUTORIAL_DOMAIN"; do
    for resolver in 1.1.1.1 8.8.8.8; do
      answer=$(dig "@$resolver" "$domain" A +short +time=2 +tries=1 2>/dev/null) || return 1
      v4=$(printf '%s\n' "$answer" | grep -E '^([0-9]{1,3}\.){3}[0-9]{1,3}$' | sort -u || true)
      v6=$(dig "@$resolver" "$domain" AAAA +short +time=2 +tries=1 2>/dev/null) || return 1
      [[ $v4 == "$SERVER_IPV4" ]] || return 1
      # CNAME lines contain no colon; an IPv6 answer must not point elsewhere.
      [[ $v6 != *:* ]] || return 1
      [[ $v6 != *'timed out'* && $v6 != *'no servers could be reached'* ]] || return 1
    done
  done
}

wait_dns() {
  STAGE='ожидание DNS'
  if [[ $DNS_MODE == 2 ]]; then
    printf '\nВ DNS-панели задайте A для %s и %s со значением %s.\n' "$DOMAIN" "$TUTORIAL_DOMAIN" "$SERVER_IPV4" >&3
    printf 'Удалите AAAA для обоих имён, если есть; при Cloudflare выберите DNS only. Для корневого домена имя записи обычно @.\n' >&3
    printf 'Скрипт сам заметит изменение. Покупка домена и смена NS у регистратора выполняются в его панели.\n' >&3
  fi
  info 'Проверяю DNS через 1.1.1.1 и 8.8.8.8 (первые 15 минут автоматически)'
  local deadline=$((SECONDS + 900)) choice last_report=0
  until dns_ready; do
    if (( SECONDS - last_report >= 30 )); then
      printf 'DNS пока не указывает только на %s или присутствует AAAA; продолжаю ждать...\n' "$SERVER_IPV4"
      last_report=$SECONDS
    fi
    if (( SECONDS >= deadline )); then
      ask choice 'DNS ещё не обновился. Ждать ещё 15 минут? (y/n)' y
      [[ $choice == y || $choice == Y ]] || die 'Ожидание DNS остановлено. После настройки DNS повторите запуск.'
      deadline=$((SECONDS + 900))
    fi
    sleep 10
  done
  info 'DNS подтверждён'
}

configure_firewall() {
  STAGE='настройка firewall'
  info 'Открываю SSH, HTTP и HTTPS'
  local port
  ufw allow "$SSH_PORT/tcp" comment 'SSH access'
  # Preserve the actual connected port and all sshd listening ports as well.
  if [[ ${SSH_CONNECTION:-} =~ [[:space:]]([0-9]+)$ ]]; then
    ufw allow "${BASH_REMATCH[1]}/tcp" comment 'Current SSH connection'
  fi
  while IFS= read -r port; do
    [[ $port =~ ^[0-9]+$ ]] && ufw allow "$port/tcp" comment 'Existing SSH listener'
  done < <(ss -H -ltnp | awk '/"sshd"/ {n=split($4,a,":"); if (a[n] ~ /^[0-9]+$/) print a[n]}' | sort -u)
  while IFS= read -r port; do
    [[ $port =~ ^[0-9]+$ ]] && ufw allow "$port/tcp" comment 'Configured SSH port'
  done < <(/usr/sbin/sshd -T 2>/dev/null | awk '$1 == "port" {print $2}')
  ufw allow 80/tcp comment 'HTTP and ACME'
  ufw allow 443/tcp comment 'HTTPS'
  ufw allow 443/udp comment 'HTTP3'
  ufw --force enable
}

start_and_verify() {
  STAGE='запуск контейнеров'
  # Recreate Caddy too: a replaced Caddyfile has a new inode, so an existing
  # single-file bind mount could otherwise retain the previous configuration.
  compose up -d --force-recreate --remove-orphans --wait --wait-timeout 180
  STAGE='выпуск сертификата и проверка HTTPS'
  info 'Ожидаю доверенные TLS-сертификаты и ответы двух сайтов (до 5 минут)'
  local deadline=$((SECONDS + 300)) last_report=0 result
  while (( SECONDS < deadline )); do
    # This checks the actual origin certificate, even before an external proxy is enabled.
    if result=$(curl -4fsS --noproxy '*' --resolve "$DOMAIN:443:127.0.0.1" \
        --connect-timeout 4 --max-time 10 "https://$DOMAIN/api/config" 2>/dev/null) && \
        jq -e '.providers | has("rainbow") and has("redeemgpt") and has("exchange")' >/dev/null <<< "$result" && \
        curl -4fsS --noproxy '*' --resolve "$DOMAIN:443:127.0.0.1" --connect-timeout 4 --max-time 10 \
          "https://$DOMAIN/" -o /dev/null 2>/dev/null && \
        curl -4fsS --noproxy '*' --resolve "$TUTORIAL_DOMAIN:443:127.0.0.1" --connect-timeout 4 --max-time 10 \
          "https://$TUTORIAL_DOMAIN/" -o /dev/null 2>/dev/null; then
      printf '\nГотово: https://%s\nИнструкции: https://%s\n' "$DOMAIN" "$TUTORIAL_DOMAIN"
      printf 'HTTPS обоих сайтов и API на сервере проверены. Сертификаты продлеваются автоматически; контейнеры запускаются после перезагрузки.\n'
      printf 'Проект: %s\nНастройки сайта: %s/.env\nНастройки API: %s/deploy/app.env\n' "$INSTALL_DIR" "$INSTALL_DIR" "$INSTALL_DIR"
      printf 'Состояние: cd %s && sudo docker compose ps\n' "$INSTALL_DIR"
      printf 'Логи: cd %s && sudo docker compose logs --tail=80 -f\n' "$INSTALL_DIR"
      return
    fi
    if (( SECONDS - last_report >= 30 )); then
      printf 'Caddy запрашивает сертификат; ожидаю HTTPS...\n'
      last_report=$SECONDS
    fi
    sleep 5
  done
  printf '\nHTTPS пока не подтверждён. Контейнеры оставлены запущенными; Caddy продолжит попытки автоматически.\n' >&2
  printf 'Проверьте входящие TCP 80/443 в панели VPS, A/AAAA, CAA (letsencrypt.org/zerossl.com), DNSSEC и время сервера.\n' >&2
  compose ps
  printf 'Причина в логах: cd %s && sudo docker compose logs --tail=100 caddy\n' "$INSTALL_DIR" >&2
  return 1
}

main() {
  if [[ ${1:-} == --help || ${1:-} == -h ]]; then
    printf 'Установка Subzy на чистый Ubuntu Server 24.04 (amd64/arm64).\n\nЗапуск: sudo bash deploy.sh\n\nМастер запросит домен активации, домен инструкций (tutorial.subzy.store по умолчанию), email, IPv4, способ DNS и данные API.\nCloudflare: автоматические A-записи обоих сайтов через API Token (Zone:Read, DNS:Edit).\nДругой DNS: мастер покажет записи и дождётся их обновления.\nНужны домены, публичный IPv4 и доступные TCP 80/443.\nПроект будет установлен в /opt/activationsite; повторный запуск обновляет его.\n'
    return
  fi
  [[ $# == 0 ]] || die 'Неизвестный аргумент. Используйте --help.'
  local source required
  source=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
  for required in package.json package-lock.json src server public e2e tutorial/index.html Dockerfile .dockerignore compose.yaml \
    deploy/Caddyfile tsconfig.json vite.config.ts playwright.config.ts index.html .env.example; do
    [[ -e $source/$required ]] || die "Не найден $required. Запускайте из полного проекта либо используйте единый install-activationsite.sh."
  done
  if (( EUID != 0 )); then
    command -v sudo >/dev/null || die 'Запустите установщик от root.'
    exec sudo env "SSH_CONNECTION=${SSH_CONNECTION:-}" bash "$source/deploy.sh" "$@"
  fi
  # shellcheck disable=SC1091
  . /etc/os-release
  [[ $ID == ubuntu && $VERSION_ID == 24.04 ]] || die 'Поддерживается только Ubuntu Server 24.04.'
  [[ $(dpkg --print-architecture) == amd64 || $(dpkg --print-architecture) == arm64 ]] || die 'Поддерживаются amd64 и arm64.'
  [[ -d /run/systemd/system ]] || die 'Нужен VPS с работающим systemd.'
  exec 3<> /dev/tty || die 'Нужен интерактивный терминал (SSH с -t).'
  exec 9> /run/lock/activationsite-install.lock
  flock -n 9 || die 'Другой экземпляр установщика уже запущен.'
  trap cleanup EXIT
  trap 'on_error "$LINENO"' ERR
  trap 'exit 130' INT
  trap 'exit 143' TERM
  if [[ -e $INSTALL_DIR && $source != "$INSTALL_DIR" && ! -f $INSTALL_DIR/.activationsite-managed ]]; then
    die "$INSTALL_DIR уже существует и не управляется этим установщиком. Сохраните его под другим именем."
  fi
  install_dependencies
  collect_settings
  check_ports
  save_project "$source"
  STAGE='проверка конфигурации и сборка образов'
  compose config --quiet
  info 'Собираю приложение и загружаю Caddy. На небольшом VPS это может занять несколько минут.'
  compose build --pull app
  compose pull caddy
  compose run --rm --no-deps caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
  if [[ $DNS_MODE == 1 ]]; then configure_cloudflare; fi
  wait_dns
  configure_firewall
  start_and_verify
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then main "$@"; fi
