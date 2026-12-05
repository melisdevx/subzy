import { expect, test, type Page } from '@playwright/test';
import { createHash, createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app';

const cdk = '0301-Browser-Audit-Key';
const account = 'browser-audit@example.invalid';
const credential = JSON.stringify({ accessToken: 'browser-private-session-token', user: { email: account, id: 'audit-account' } });
const config = { configured: true, clientVersion: null, providers: { rainbow: { configured: false }, redeemgpt: { configured: false },
  exchange: { configured: false, batchConfigured: false }, cloud0301: { configured: true }, jzgoogle: { configured: false } } };
const order = (fields: Record<string, unknown> = {}) => ({ order_id: 'TASK-browser-audit', client_order_id: 'site-browser-audit', plan: 'plus', status: 'processing',
  reason_code: '', message: 'Supplier message', cdk_returned: false, created_at: '2026-10-08T08:00:00Z', updated_at: '2026-10-08T08:01:00Z', finished_at: null,
  progress: [{ step: 'submitted', status: 'done', at: '2026-10-08T08:00:00Z' }, { step: 'account_ready', status: 'active', at: null }], ...fields });
const verify = (fields: Record<string, unknown> = {}) => ({ cdk_code: cdk, valid: true, plan: 'plus', status: 'active', reason_code: 'cdk_active', expires_at: '', message: '', ...fields });
type Reply = { body: unknown; status?: number; headers?: Record<string, string> };
type Handler = (path: string, body: any) => Reply | undefined | Promise<Reply | undefined>;
async function mock(page: Page, handler: Handler) {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (['error', 'warning'].includes(message.type()) && !message.text().startsWith('Failed to load resource:')) errors.push(message.text()); });
  await page.route('**/api/**', async route => {
    const request = route.request(); const path = new URL(request.url()).pathname;
    const body = request.postData() ? request.postDataJSON() : {};
    const result = await handler(path, body) ?? (path === '/api/config' ? { body: config }
      : path === '/api/card/resolve' ? { body: { code: 0, msg: 'success', data: { provider: 'cloud0301', vendor: 'chatgpt', card: verify() } } }
      : path.endsWith('/cdk/verify') ? { body: verify() }
      : path.endsWith('/ping') ? { body: { ok: true, server_time: '2026-10-08T08:00:00Z' } }
      : path.endsWith('/capacity') ? { body: { available: true, paused: false, plans: { plus: 'ok', '20x': 'low', future: 'out' } } }
      : { status: 404, body: { code: 'order_not_found', message: 'not found' } });
    await route.fulfill({ status: result.status ?? 200, headers: result.headers, contentType: 'application/json', body: JSON.stringify(result.body) });
  });
  return errors;
}
async function open(page: Page) {
  await page.goto(`/?cdkey=${cdk}`);
  await expect(page).toHaveTitle(/Subzy/);
  await expect(page.locator('vite-error-overlay')).toHaveCount(0);
  await expect(page.getByText('Восстанавливаем исходный заказ…')).toBeHidden();
}
async function prepare(page: Page, value = credential) {
  await page.getByLabel('JSON сессии ChatGPT').fill(value);
  await page.getByRole('button', { name: 'Проверить и подтвердить' }).click();
}
async function expectNoSupplierBrand(page: Page) {
  const content = await page.locator('body').evaluate(body => ({
    text: (body as HTMLElement).innerText,
    labels: [...body.querySelectorAll('[aria-label]')].map(element => element.getAttribute('aria-label')).join('\n'),
    links: [...body.querySelectorAll('a[href]')].map(element => element.getAttribute('href')).join('\n'),
  }));
  for (const [surface, value] of Object.entries(content)) {
    expect(value, `Customer-facing ${surface} must keep the activation supplier private`).not.toMatch(/0301(?:\.|\s+)cloud\b/i);
  }
}

test('0301 activates through the real backend despite another provider outage and restores the completed order', async ({ page }) => {
  const directory = await mkdtemp(join(tmpdir(), 'cloud0301-browser-backend-'));
  const storePath = join(directory, 'orders.json');
  const apiKey = 'ak_browser_test';
  const apiSecret = 'sk_browser_test';
  const signedPaths: string[] = [];
  const writes: Record<string, unknown>[] = [];
  const errors: string[] = [];
  let otherProviderChecks = 0;
  let supplierCompleted = false;
  let clientId = '';
  const supplierOrder = () => order({ client_order_id: clientId,
    ...(supplierCompleted ? { status: 'completed', reason_code: 'recharge_succeeded',
      finished_at: '2026-10-08T08:02:00Z', progress: [{ step: 'done', status: 'done', at: '2026-10-08T08:02:00Z' }] } : {}) });
  const upstreamFetch: typeof fetch = async (input, init) => {
    const target = new URL(String(input));
    if (target.origin === 'https://redeemgpt.test') {
      otherProviderChecks++;
      throw new Error('Unrelated provider is offline');
    }
    expect(target.origin).toBe('https://0301.test');
    const headers = new Headers(init?.headers);
    const raw = init?.body === undefined ? '' : String(init.body);
    const canonical = [init?.method, target.pathname, headers.get('X-Timestamp'), headers.get('X-Nonce'),
      createHash('sha256').update(raw).digest('hex')].join('\n');
    expect(headers.get('X-Api-Key')).toBe(apiKey);
    expect(headers.get('X-Signature')).toBe(createHmac('sha256', apiSecret).update(canonical).digest('hex'));
    signedPaths.push(target.pathname);
    let payload: unknown;
    if (target.pathname === '/api/open/v1/cdk/verify') {
      expect(JSON.parse(raw)).toEqual({ cdk_code: cdk });
      payload = verify(writes.length ? { valid: false, status: 'used' } : {});
    } else if (target.pathname === '/api/open/v1/orders' && init?.method === 'POST') {
      const body = JSON.parse(raw) as Record<string, unknown>;
      writes.push(body);
      expect(body.cdk_code).toBe(cdk);
      expect(body.session).toBe(credential);
      expect(body.client_order_id).toMatch(/^site-[0-9a-f-]{36}$/);
      clientId = String(body.client_order_id);
      payload = { order: supplierOrder(), duplicate: false };
    } else if (clientId && target.pathname === `/api/open/v1/client-orders/${clientId}`) {
      expect(init?.method).toBe('GET');
      payload = { order: supplierOrder() };
    } else {
      throw new Error(`Unexpected upstream request: ${target.pathname}`);
    }
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const server = createServer(createApp({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled', REDEEMGPT_API_BASE_URL: 'https://redeemgpt.test',
    CLOUD0301_API_BASE_URL: 'https://0301.test', CLOUD0301_API_KEY: apiKey, CLOUD0301_API_SECRET: apiSecret,
    CLOUD0301_STORE_PATH: storePath }, fetch: upstreamFetch }));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Backend test server did not open a TCP port');
    const backend = `http://127.0.0.1:${address.port}`;
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (['error', 'warning'].includes(message.type())) errors.push(message.text()); });
    // Forward the browser's requests through Express; only the external suppliers are simulated.
    await page.route('**/api/**', async route => {
      const target = new URL(route.request().url());
      const response = await route.fetch({ url: `${backend}${target.pathname}${target.search}` });
      await route.fulfill({ response });
    });
    await page.clock.install();
    await open(page);
    await expect(page.getByRole('heading', { name: 'Отправьте сессию ChatGPT' })).toBeVisible();
    expect(otherProviderChecks).toBe(1);
    expect(writes).toHaveLength(0);
    await prepare(page);
    await expect(page.getByText(account, { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Активировать подписку', exact: true })).toBeDisabled();
    await page.getByRole('checkbox').check();
    await page.getByRole('button', { name: 'Активировать подписку', exact: true }).click();
    await expect(page.getByText('TASK-browser-audit', { exact: true })).toBeVisible();
    await expect(page.locator('.cloud0301__badge').getByText('Выполняется', { exact: true })).toBeVisible();
    expect(writes).toHaveLength(1);
    supplierCompleted = true;
    await page.clock.runFor(15_100);
    await expect(page.locator('.cloud0301__badge').getByText('Активирована', { exact: true })).toBeVisible();
    expect(signedPaths).toContain(`/api/open/v1/client-orders/${clientId}`);
    expect(writes).toHaveLength(1);
    await page.reload();
    await page.locator('#activation-key').fill(cdk);
    await page.getByRole('button', { name: 'Продолжить', exact: false }).click();
    await expect(page.locator('.cloud0301__badge').getByText('Активирована', { exact: true })).toBeVisible();
    await expect(page.getByText(clientId, { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Активировать подписку', exact: true })).toHaveCount(0);
    await expectNoSupplierBrand(page);
    expect(writes).toHaveLength(1);
    expect(otherProviderChecks).toBe(2);
    const stored = await readFile(storePath, 'utf8');
    expect(stored).toContain(clientId);
    expect(stored).not.toContain('browser-private-session-token');
    expect(stored).not.toContain(account);
    expect(await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }))).not.toContain('browser-private-session-token');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(errors).toEqual([]);
    await page.screenshot({ path: test.info().outputPath(`0301-real-backend-${page.viewportSize()!.width}.png`), fullPage: true });
  } finally {
    await page.unrouteAll({ behavior: 'wait' });
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
    await rm(directory, { recursive: true, force: true });
  }
});

test('0301 activation confirms account, sends once and clears credentials on desktop and mobile', async ({ page }) => {
  const writes: unknown[] = [];
  let finish!: () => void; const pending = new Promise<void>(resolve => { finish = resolve; });
  const errors = await mock(page, async (path, body) => {
    if (path.endsWith('/orders')) { writes.push(body); await pending; return { body: { order: order(), duplicate: false } }; }
  });
  await open(page);
  expect(new URL(page.url()).searchParams.has('cdkey')).toBe(false);
  await expect(page.getByRole('heading', { name: 'Отправьте сессию ChatGPT' })).toBeVisible();
  await prepare(page);
  await expect(page.getByText(account, { exact: true })).toBeVisible();
  const send = page.getByRole('button', { name: 'Активировать подписку', exact: true });
  await expect(send).toBeDisabled(); expect(writes).toHaveLength(0);
  await page.getByRole('checkbox').check();
  await send.click();
  await expect(page.getByLabel('JSON сессии ChatGPT')).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Другой ключ' })).toBeDisabled();
  expect(writes).toHaveLength(1);
  finish();
  await expect(page.getByText('TASK-browser-audit', { exact: true })).toBeVisible();
  await expect(page.getByText('Заказ принят. Его состояние обновляется автоматически.')).toBeVisible();
  await expectNoSupplierBrand(page);
  expect(writes).toEqual([{ cdk_code: cdk, session: credential }]);
  expect(await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }))).not.toContain('browser-private-session-token');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(errors).toEqual([]);
  await page.screenshot({ path: test.info().outputPath(`0301-activation-${page.viewportSize()!.width}.png`), fullPage: true });
});

test('0301 session supports documented accessToken without sessionToken, and invalid input cannot submit', async ({ page }) => {
  let writes = 0;
  await mock(page, path => { if (path.endsWith('/orders')) { writes++; return { body: { order: order(), duplicate: false } }; } });
  await open(page);
  await prepare(page, JSON.stringify({ sessionToken: 'wrong-format' }));
  await expect(page.getByText('В сеансе отсутствует accessToken.')).toBeVisible();
  expect(writes).toBe(0);
  await prepare(page, JSON.stringify({ accessToken: 'valid-token-only' }));
  await expect(page.getByRole('heading', { name: 'Подтвердите аккаунт и тариф' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Активировать подписку', exact: true })).toBeDisabled();
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Активировать подписку', exact: true }).click();
  await expect(page.getByText('TASK-browser-audit', { exact: true })).toBeVisible();
  expect(writes).toBe(1);
});

test('0301 session rejection shows a fresh-session link and diagnostics before an explicit replacement session succeeds', async ({ page }) => {
  const writes: any[] = [];
  const freshCredential = JSON.stringify({ accessToken: 'browser-fresh-session-token', user: { email: account } });
  const errors = await mock(page, (path, body) => {
    if (path.endsWith('/orders')) {
      writes.push(body);
      return writes.length === 1
        ? { status: 400, body: { code: 'session_invalid', message: 'Do not expose upstream details', client_order_id: 'site-rejected-session' } }
        : { body: { order: order(), duplicate: false } };
    }
  });
  await page.clock.install();
  await open(page);
  await prepare(page);
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Активировать подписку', exact: true }).click();
  const diagnostic = page.getByRole('alert').filter({ hasText: 'Код для поддержки' });
  await expect(diagnostic).toContainText('Поставщик не смог подтвердить сессию ChatGPT. Получите свежую сессию и попробуйте снова.');
  await expect(diagnostic).toContainText('session_invalid');
  await expect(diagnostic).toContainText('Статус ответа: HTTP 400');
  await expect(diagnostic).toContainText('site-rejected-session');
  await expectNoSupplierBrand(page);
  await expect(page.getByRole('link', { name: 'страницу свежей сессии' })).toHaveAttribute('href', 'https://chatgpt.com/api/auth/session?refresh=true&reason=token_expired');
  await expect(page.getByLabel('JSON сессии ChatGPT')).toHaveValue('');
  expect(await page.locator('body').innerText()).not.toMatch(/истекла|Do not expose upstream details/);
  await page.clock.runFor(30_000);
  expect(writes).toHaveLength(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath(`0301-session-rejection-${page.viewportSize()!.width}.png`), fullPage: true });
  await prepare(page, '{}');
  await expect(page.getByText('В сеансе отсутствует accessToken.')).toBeVisible();
  await expect(diagnostic).toHaveCount(0);
  expect(writes).toHaveLength(1);
  await prepare(page, freshCredential);
  await expect(diagnostic).toHaveCount(0);
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Активировать подписку', exact: true }).click();
  await expect(page.getByText('TASK-browser-audit', { exact: true })).toBeVisible();
  expect(writes).toEqual([{ cdk_code: cdk, session: credential }, { cdk_code: cdk, session: freshCredential }]);
  expect(errors).toEqual([]);
});

for (const code of ['session_invalid', 'session_expired']) {
  test(`0301 HTTP 502 ${code} preserves uncertain recovery without claiming expiry or automatically resending`, async ({ page }) => {
    let writes = 0;
    let verificationReads = 0;
    let uncertain = false;
    let recovered = false;
    const clientId = 'site-uncertain-session';
    const errors = await mock(page, path => {
      if (path.endsWith('/orders')) {
        writes++;
        uncertain = true;
        return { status: 502, body: { code, message: 'Private upstream error text', uncertain: true, client_order_id: clientId } };
      }
      if (path.endsWith('/cdk/verify')) {
        verificationReads++;
        return { body: recovered ? verify({ valid: false, status: 'used', order: order({ client_order_id: clientId,
          status: 'completed', reason_code: 'recharge_succeeded', finished_at: '2026-10-08T08:02:00Z' }) })
          : uncertain ? verify({ uncertain: true, client_order_id: clientId }) : verify() };
      }
    });
    await page.clock.install();
    await open(page);
    await prepare(page);
    await page.getByRole('checkbox').check();
    await page.getByRole('button', { name: 'Активировать подписку', exact: true }).click();
    const diagnostic = page.getByRole('alert').filter({ hasText: 'Код для поддержки' });
    await expect(diagnostic).toContainText('Поставщик не подтвердил результат проверки сессии. Сначала обновите состояние заказа и ключа; до проверки не отправляйте заказ повторно.');
    await expect(diagnostic).toContainText(code);
    await expect(diagnostic).toContainText('Статус ответа: HTTP 502');
    await expect(diagnostic).toContainText(clientId);
    await expectNoSupplierBrand(page);
    expect(await page.locator('body').innerText()).not.toMatch(/истекла|попробуйте снова|Private upstream error text/);
    expect(writes).toBe(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath(`0301-session-uncertain-${code}-${page.viewportSize()!.width}.png`), fullPage: true });
    const before = verificationReads;
    await page.clock.runFor(15_100);
    await expect.poll(() => verificationReads).toBe(before + 1);
    expect(writes).toBe(1);
    await expect(page.getByText(/Исходный запрос мог быть принят/)).toBeVisible();
    recovered = true;
    await page.getByRole('button', { name: 'Обновить состояние заказа и ключа' }).click();
    await expect(page.locator('.cloud0301__badge').getByText('Активирована', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Повторить исходный запрос', exact: true })).toHaveCount(0);
    expect(writes).toBe(1);
    expect(errors).toEqual([]);
  });
}

test('0301 manually recovers a late accepted order after a certain session rejection without a second send', async ({ page }) => {
  let writes = 0;
  let accepted = false;
  let completed = false;
  const clientId = 'site-late-accepted-session';
  const errors = await mock(page, path => {
    if (path.endsWith('/orders')) {
      writes++;
      return { status: 400, body: { code: 'session_invalid', message: 'Session rejected', client_order_id: clientId } };
    }
    if (path.endsWith('/cdk/verify')) return { body: accepted ? verify({ valid: false, status: 'used', order: order({ client_order_id: clientId,
      ...(completed ? { status: 'completed', reason_code: 'recharge_succeeded', finished_at: '2026-10-08T08:02:00Z',
        progress: [{ step: 'done', status: 'done', at: '2026-10-08T08:02:00Z' }] } : {}) }) }) : verify() };
  });
  await page.clock.install();
  await open(page);
  await prepare(page);
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Активировать подписку', exact: true }).click();
  const diagnostic = page.getByRole('alert').filter({ hasText: 'Код для поддержки' });
  await expect(diagnostic).toContainText('Статус ответа: HTTP 400');
  await expect(diagnostic).toContainText(clientId);
  await expect(page.getByText(/Исходный запрос мог быть принят/)).toHaveCount(0);
  expect(writes).toBe(1);
  accepted = true;
  await page.getByRole('button', { name: 'Обновить состояние заказа и ключа' }).click();
  await expect(page.locator('.cloud0301__badge').getByText('Выполняется', { exact: true })).toBeVisible();
  await expect(page.getByText(clientId, { exact: true })).toBeVisible();
  await expect(diagnostic).toHaveCount(0);
  await expect(page.getByLabel('JSON сессии ChatGPT')).toHaveCount(0);
  expect(writes).toBe(1);
  completed = true;
  await page.clock.runFor(15_100);
  await expect(page.locator('.cloud0301__badge').getByText('Активирована', { exact: true })).toBeVisible();
  expect(writes).toBe(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(errors).toEqual([]);
  await page.screenshot({ path: test.info().outputPath(`0301-late-order-recovery-${page.viewportSize()!.width}.png`), fullPage: true });
});

test('0301 uncertain delivery only repeats explicitly using the reserved client ID', async ({ page }) => {
  const writes: any[] = []; let uncertain = false;
  await mock(page, (path, body) => {
    if (path.endsWith('/cdk/verify') && uncertain) return { body: verify({ uncertain: true, client_order_id: 'site-original-request' }) };
    if (path.endsWith('/orders')) {
      writes.push(body);
      if (writes.length === 1) { uncertain = true; return { status: 504, body: { code: 'UPSTREAM_TIMEOUT', message: 'timeout', uncertain: true, client_order_id: 'site-original-request' } }; }
      return { body: { order: order({ client_order_id: 'site-original-request' }), duplicate: true } };
    }
  });
  await open(page); await prepare(page); await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Активировать подписку', exact: true }).click();
  await expect(page.getByText('site-original-request', { exact: true })).toBeVisible();
  expect(writes).toHaveLength(1);
  await page.getByRole('button', { name: 'Обновить состояние заказа и ключа' }).click();
  await prepare(page); await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Повторить исходный запрос', exact: true }).click();
  await expect(page.getByText('Восстановлен исходный заказ. Второй заказ не создан.')).toBeVisible();
  expect(writes).toHaveLength(2);
  expect(writes[1].client_order_id).toBe('site-original-request');
  expect(writes[1].new_attempt).toBeUndefined();
});

test('0301 returned key requires an explicit new attempt and never retries a nonreturned key', async ({ page }) => {
  let returned = false; const writes: any[] = [];
  await mock(page, (path, body) => {
    if (path.endsWith('/cdk/verify')) return { body: verify({ valid: returned, status: returned ? 'active' : 'used',
      order: order({ status: 'failed', reason_code: 'no_charge_cdk_returned', cdk_returned: returned, finished_at: '2026-10-08T08:02:00Z' }) }) };
    if (path.endsWith('/orders')) { writes.push(body); return { body: { order: order({ order_id: 'TASK-new-attempt', client_order_id: 'site-new-attempt' }), duplicate: false } }; }
  });
  await open(page);
  await expect(page.getByRole('button', { name: 'Подготовить новую попытку' })).toHaveCount(0);
  returned = true;
  await page.getByRole('button', { name: 'Обновить состояние заказа и ключа' }).click();
  await page.getByRole('button', { name: 'Подготовить новую попытку' }).click();
  expect(writes).toHaveLength(0);
  await prepare(page); await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Создать новую попытку', exact: true }).click();
  await expect(page.getByText('TASK-new-attempt', { exact: true })).toBeVisible();
  expect(writes).toEqual([{ cdk_code: cdk, session: credential, new_attempt: true }]);
});

test('0301 completed order can reopen and unknown plan, reason or steps remain safe', async ({ page }) => {
  let reopened = false;
  const errors = await mock(page, path => {
    if (path.endsWith('/cdk/verify')) return { body: verify({ valid: false, status: 'used', plan: 'future-plan', order: order({ plan: 'future-plan',
      status: reopened ? 'processing' : 'completed', reason_code: reopened ? 'future_reason' : 'recharge_succeeded',
      finished_at: reopened ? null : '2026-10-08T08:02:00Z', progress: [{ step: 'new_provider_step', status: 'active', at: null }, { step: 'submitted', status: 'done', at: null }] }) }) };
  });
  await open(page);
  await expect(page.getByText('Активирована', { exact: true })).toBeVisible();
  await expect(page.getByText('new_provider_step')).toHaveCount(0);
  reopened = true;
  await page.getByRole('button', { name: 'Обновить состояние заказа и ключа' }).click();
  await expect(page.locator('.cloud0301__badge').getByText('Выполняется', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Активировать подписку', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Подготовить новую попытку' })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('0301 Retry-After disables refreshing and mutation without an automatic resend', async ({ page }) => {
  let writes = 0;
  await mock(page, path => {
    if (path.endsWith('/orders')) { writes++; return { status: 429, headers: { 'Retry-After': '60' }, body: { code: 'rate_limited', message: 'wait' } }; }
  });
  await open(page); await prepare(page); await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Активировать подписку', exact: true }).click();
  await expect(page.getByText(/Повторная проверка доступна через/)).toBeVisible();
  await expect(page.getByLabel('JSON сессии ChatGPT')).toBeDisabled();
  expect(writes).toBe(1);
});

test('0301 tools expose key and both ID lookups, batch results, tariff capacity and signed connection status', async ({ page }) => {
  const reads: { path: string; body: any }[] = [];
  const errors = await mock(page, (path, body) => {
    if (path.startsWith('/api/providers/cloud0301/')) reads.push({ path, body });
    if (path.endsWith('/cdk/verify')) return { body: verify({ valid: false, status: 'used', order: order() }) };
    if (path.endsWith('/orders/lookup') || path.endsWith('/client-orders/lookup')) return { body: { order: order() } };
    if (path.endsWith('/orders/query')) return { body: { orders: [order()], not_found: ['site-missing'] } };
  });
  await page.goto('/#tools');
  await page.getByRole('combobox', { name: 'Поставщик', exact: true }).selectOption('cloud0301');
  await expect(page.getByRole('heading', { name: 'Заказы и доступность ChatGPT' })).toBeVisible();
  await expectNoSupplierBrand(page);
  await page.getByLabel('Ключ активации для доступа к заказу').fill(cdk);
  await page.getByRole('button', { name: 'Найти и обновить заказ' }).click();
  await expect(page.getByText('TASK-browser-audit', { exact: true })).toBeVisible();
  await page.getByLabel('Способ поиска').selectOption('order');
  await page.getByLabel('Номер поставщика', { exact: true }).fill('TASK-browser-audit');
  await page.getByRole('button', { name: 'Найти и обновить заказ' }).click();
  await expect(page.getByText('TASK-browser-audit', { exact: true })).toBeVisible();
  await page.getByLabel('Способ поиска').selectOption('client');
  await page.getByLabel('Номер заказа сайта', { exact: true }).fill('site-browser-audit');
  await page.getByRole('button', { name: 'Найти и обновить заказ' }).click();
  await expect(page.getByText('TASK-browser-audit', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Пакетная проверка', exact: true }).click();
  await page.getByLabel('Номера поставщика', { exact: true }).fill('TASK-browser-audit');
  await page.getByLabel('Номера заказов сайта', { exact: true }).fill('site-missing');
  await page.getByLabel('Ключи активации этих заказов').fill(cdk);
  await page.getByRole('button', { name: 'Проверить заказы', exact: true }).click();
  await expect(page.getByRole('article').getByText('TASK-browser-audit', { exact: true })).toBeVisible();
  await expect(page.locator('span.code').filter({ hasText: /^site-missing$/ })).toBeVisible();
  await page.getByRole('tab', { name: 'Тарифы и связь' }).click();
  await page.getByRole('button', { name: 'Доступность тарифов', exact: true }).click();
  await expect(page.getByText('Поставщик принимает заказы.')).toBeVisible();
  await expect(page.getByText('Тариф future:', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Проверить связь', exact: true }).click();
  await expect(page.getByText('Соединение и подпись работают.', { exact: false })).toBeVisible();
  await expectNoSupplierBrand(page);
  expect(reads.map(read => read.path)).toEqual(['/cdk/verify', '/orders/lookup', '/client-orders/lookup', '/orders/query', '/capacity', '/ping'].map(path => `/api/providers/cloud0301${path}`));
  expect(reads[3].body).toEqual({ order_ids: ['TASK-browser-audit'], client_order_ids: ['site-missing'], cdk_codes: [cdk] });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(errors).toEqual([]);
  await page.screenshot({ path: test.info().outputPath(`0301-tools-${page.viewportSize()!.width}.png`), fullPage: true });
});

test('0301 batch limit counts both lists and navigation removes an unsubmitted session', async ({ page }) => {
  let batches = 0; let writes = 0;
  await mock(page, path => { if (path.endsWith('/orders/query')) batches++; if (path.endsWith('/orders')) writes++; return undefined; });
  await open(page);
  await page.getByLabel('JSON сессии ChatGPT').fill(credential);
  await page.getByRole('link', { name: 'Проверка ключей и другие инструменты' }).click();
  await page.getByRole('combobox', { name: 'Поставщик', exact: true }).selectOption('cloud0301');
  await page.getByRole('tab', { name: 'Пакетная проверка', exact: true }).click();
  await page.getByLabel('Номера поставщика', { exact: true }).fill(Array.from({ length: 60 }, (_, i) => `TASK-${i}`).join('\n'));
  await page.getByLabel('Номера заказов сайта', { exact: true }).fill(Array.from({ length: 41 }, (_, i) => `site-${i}`).join('\n'));
  await page.getByLabel('Ключи активации этих заказов').fill(cdk);
  await page.getByRole('button', { name: 'Проверить заказы', exact: true }).click();
  await expect(page.getByText('Всего допускается не более 100 номеров в двух списках.')).toBeVisible();
  expect(batches).toBe(0); expect(writes).toBe(0);
  await page.getByRole('link', { name: 'Вернуться к активации' }).click();
  await expect(page.getByLabel('JSON сессии ChatGPT')).toHaveValue('');
});

test('0301 navigation during Retry-After preserves the pause and resumes a fresh restoration after it expires', async ({ page }) => {
  let writes = 0; let reads = 0;
  await mock(page, path => {
    if (path.endsWith('/cdk/verify')) { reads++; return { body: verify() }; }
    if (path.endsWith('/orders')) { writes++; return { status: 429, headers: { 'Retry-After': '60' }, body: { code: 'rate_limited', message: 'wait' } }; }
  });
  await page.clock.install();
  await open(page); await prepare(page); await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Активировать подписку', exact: true }).click();
  await expect(page.getByText(/Повторная проверка доступна через/)).toBeVisible();
  const before = reads;
  await page.getByRole('link', { name: 'Проверка ключей и другие инструменты' }).click();
  await page.getByRole('link', { name: 'Вернуться к активации' }).click();
  await expect(page.getByText('Восстанавливаем исходный заказ…')).toBeVisible();
  await expect(page.getByLabel('JSON сессии ChatGPT')).toBeDisabled();
  await page.clock.runFor(59_000);
  expect(reads).toBe(before); expect(writes).toBe(1);
  await page.clock.runFor(1_500);
  await expect(page.getByText('Восстанавливаем исходный заказ…')).toBeHidden();
  await expect(page.getByLabel('JSON сессии ChatGPT')).toBeEnabled();
  expect(reads).toBe(before + 1); expect(writes).toBe(1);
  await expect(page.getByLabel('JSON сессии ChatGPT')).toHaveValue('');
});

test('0301 navigation during an unfinished mutation and a page reload restore the original order without a second send', async ({ page }) => {
  let writes = 0; let created = false;
  let finish!: () => void; const pending = new Promise<void>(resolve => { finish = resolve; });
  const errors = await mock(page, async path => {
    const recovered = verify({ valid: false, status: 'used', client_order_id: 'site-browser-audit', order: order() });
    if (path === '/api/card/resolve' && created) return { body: { code: 0, msg: 'success', data: { provider: 'cloud0301', vendor: 'chatgpt', card: recovered } } };
    if (path.endsWith('/cdk/verify')) return { body: created ? recovered : writes ? verify({ uncertain: true, client_order_id: 'site-browser-audit' }) : verify() };
    if (path.endsWith('/orders')) { writes++; await pending; created = true; return { body: { order: order(), duplicate: false } }; }
  });
  await open(page); await prepare(page); await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Активировать подписку', exact: true }).click();
  expect(writes).toBe(1);
  await page.getByRole('link', { name: 'Проверка ключей и другие инструменты' }).click();
  await page.getByRole('link', { name: 'Вернуться к активации' }).click();
  await expect(page.getByLabel('JSON сессии ChatGPT')).toHaveValue('');
  await expect(page.getByLabel('JSON сессии ChatGPT')).toBeDisabled();
  expect(writes).toBe(1);
  finish(); await expect(page.getByText('TASK-browser-audit', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Другой ключ' })).toBeEnabled();
  await page.reload();
  await page.locator('#activation-key').fill(cdk);
  await page.getByRole('button', { name: 'Продолжить', exact: false }).click();
  await expect(page.getByText('TASK-browser-audit', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Активировать подписку', exact: true })).toHaveCount(0);
  expect(writes).toBe(1);
  expect(await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }))).not.toContain('browser-private-session-token');
  expect(errors).toEqual([]);
});
