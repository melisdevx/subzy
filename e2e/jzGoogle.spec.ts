import { expect, test, type Locator, type Page } from '@playwright/test';

const key = 'JZ-GOOGLE-BROWSER-AUDIT';
const accountId = '550e8400-e29b-41d4-a716-446655440000';
const userId = '550e8400-e29b-41d4-a716-446655440001';
const session = JSON.stringify({ account: { id: accountId, planType: 'free' }, user: { id: userId, email: 'audit@example.invalid' }, accessToken: 'private-browser-audit-token' }, null, 2);
const prefix = '/api/providers/jzgoogle';
const ok = (data: unknown) => ({ code: 0, message: 'success', data });
const verification = (fields: Record<string, unknown> = {}) => ({ valid: true, status: 0, statusDesc: 'Unused', productId: 'oai.chatgpt.plus', ...fields });
const inventory = { available: 75, plusAvailable: 60, proliteAvailable: 10, proAvailable: 5, queued: 6, plusQueued: 3, proliteQueued: 2, proQueued: 1, todayConsumed: 12, maintenance: false };
const detail = (fields: Record<string, unknown> = {}) => ({ key, state: 'unused', channel: 'local', plan_type: 'oai.chatgpt.plus', email: null, account_id: null, used_at: null, ...fields });
const status = { operation: null, uncertain: false };
const config = { configured: true, clientVersion: null, providers: { rainbow: { configured: false }, redeemgpt: { configured: false }, exchange: { configured: false, batchConfigured: false }, cloud0301: { configured: false }, jzgoogle: { configured: true } } };
type Reply = { body: unknown; status?: number };
type Handler = (path: string, body: any) => Reply | undefined | Promise<Reply | undefined>;

// Every API request is intercepted: these tests never contact any supplier.
async function mock(page: Page, handler: Handler = () => undefined) {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (['error', 'warning'].includes(message.type()) && !message.text().startsWith('Failed to load resource:')) errors.push(message.text());
  });
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const body = request.postData() ? request.postDataJSON() : {};
    const reply = await handler(path, body) ?? (path === '/api/config' ? { body: config }
      : path === '/api/card/resolve' ? { body: { code: 0, msg: 'success', data: { provider: 'jzgoogle', vendor: 'chatgpt', card: verification() } } }
      : path === `${prefix}/inventory-status` ? { body: ok(inventory) }
      : path === `${prefix}/verify-cardkey` ? { body: ok(verification()) }
      : path === `${prefix}/operations/status` ? { body: ok(status) }
      : path === `${prefix}/cards/query` ? { body: ok(body.keys.map((value: string) => detail({ key: value }))) }
      : { status: 404, body: { code: 'TEST_UNMOCKED_ROUTE', message: 'Unexpected test route' } });
    await route.fulfill({ status: reply.status ?? 200, contentType: 'application/json', body: JSON.stringify(reply.body) });
  });
  return errors;
}

async function open(page: Page) {
  await page.goto(`/?cdkey=${key}`);
  await expect(page).toHaveTitle(/Subzy/);
  await expect(page.getByRole('heading', { name: 'Активировать ChatGPT Plus', exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Полный Session JSON', exact: true })).toBeEnabled();
  await expect(page.locator('vite-error-overlay')).toHaveCount(0);
  expect(new URL(page.url()).searchParams.has('cdkey')).toBe(false);
}

async function prepare(page: Page, value = session) {
  const mode = value.trim().startsWith('{') ? 'Session JSON' : 'Account ID';
  await page.getByRole('radio', { name: mode, exact: true }).check();
  await page.getByRole('textbox', { name: mode === 'Session JSON' ? 'Полный Session JSON' : 'Account ID', exact: true }).fill(value);
  await page.getByRole('button', { name: 'Продолжить', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Проверьте целевой аккаунт' })).toBeVisible();
}

async function technicalDetails(page: Page) {
  const details = page.locator('details').filter({ has: page.locator('summary').filter({ hasText: /^Сведения о ключе и состоянии$/ }) });
  if (await details.getAttribute('open') === null) await details.locator('summary').click();
  return details;
}

async function visibleRecoveryAction(page: Page) {
  await expect(page.locator('details.jz-google__state-details')).not.toHaveAttribute('open', '');
  const action = page.getByRole('button', { name: 'Проверить состояние', exact: true });
  await expect(action).toHaveCount(1);
  await expect(action).toBeVisible();
  return action;
}

async function expectFieldError(input: Locator, page: Page) {
  const error = page.getByRole('alert');
  await expect(error).toBeVisible();
  await expect(input).toBeFocused();
  await expect(input).toHaveAttribute('aria-invalid', 'true');
  const errorId = await error.getAttribute('id');
  expect(errorId).toBeTruthy();
  expect((await input.getAttribute('aria-describedby'))?.split(/\s+/)).toContain(errorId);
  return errorId!;
}

async function expectFieldErrorCleared(input: Locator, page: Page, errorId: string) {
  await expect(page.getByRole('alert')).toBeHidden();
  await expect(input).not.toHaveAttribute('aria-invalid', 'true');
  expect((await input.getAttribute('aria-describedby'))?.split(/\s+/)).not.toContain(errorId);
}

async function expectCheckboxTarget(checkbox: Locator) {
  const target = await checkbox.evaluate(element => {
    const bounds = element.closest('label')!.getBoundingClientRect();
    return { width: bounds.width, height: bounds.height };
  });
  expect(target.width).toBeGreaterThanOrEqual(44);
  expect(target.height).toBeGreaterThanOrEqual(44);
}

async function actionContrast(action: Locator) {
  return action.evaluate(element => {
    const style = getComputedStyle(element);
    const luminance = (color: string) => {
      const values = color.match(/\d+(?:\.\d+)?/g)!.slice(0, 3).map(Number).map(value => {
        const channel = value / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return values[0] * 0.2126 + values[1] * 0.7152 + values[2] * 0.0722;
    };
    const foreground = luminance(style.color);
    const background = luminance(style.backgroundColor);
    return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
  });
}

async function consent(page: Page) {
  await page.getByRole('checkbox', { name: 'Подтверждаю Account ID и активацию ChatGPT Plus для этого аккаунта.' }).check();
}

async function tools(page: Page, tab: string) {
  await page.goto('/#tools');
  await page.getByRole('combobox', { name: 'Поставщик', exact: true }).selectOption('jzgoogle');
  await page.getByRole('tab', { name: tab, exact: true }).click();
}

test('JZ resolves the key, previews account.id, requires consent, sends the exact session once and fits both viewports', async ({ page }, testInfo) => {
  const writes: unknown[] = [];
  const reads = new Set<string>();
  const errors = await mock(page, (path, body) => {
    reads.add(path);
    if (path === `${prefix}/redeem`) { writes.push(body); return { body: ok({ success: true, recordId: 901, expiresDate: '2026-11-24T00:00:00Z' }) }; }
  });
  await open(page);
  await prepare(page);
  const preview = page.locator('.jz-google__confirmation');
  await expect(preview).toContainText(accountId);
  await expect(preview).toContainText('audit@example.invalid');
  await expect(preview).not.toContainText(userId);
  await expect(page.getByRole('button', { name: 'Активировать Plus', exact: true })).toBeDisabled();
  await consent(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: `/tmp/jz-google-${testInfo.project.name}.png`, fullPage: true });
  await page.getByRole('button', { name: 'Активировать Plus', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Активация подтверждена' })).toBeVisible();
  expect(writes).toEqual([{ cardKey: key, accountSession: session }]);
  for (const path of ['/api/card/resolve', `${prefix}/inventory-status`, `${prefix}/operations/status`, `${prefix}/cards/query`, `${prefix}/verify-cardkey`]) expect(reads.has(path)).toBe(true);
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain('private-browser-audit-token');
  expect(errors).toEqual([]);
});

test('JZ 60804 requires separate override consent and resends exactly the original session bytes', async ({ page }) => {
  const writes: any[] = [];
  const errors = await mock(page, (path, body) => {
    if (path === `${prefix}/redeem`) {
      writes.push(body);
      return writes.length === 1 ? { status: 409, body: { code: 60804, message: 'Existing subscription', data: { success: false, requireConfirm: true, currentPlan: 'plus' } } }
        : { body: ok({ success: true }) };
    }
  });
  await open(page); await prepare(page); await consent(page);
  await page.getByRole('button', { name: 'Активировать Plus', exact: true }).click();
  const override = page.getByRole('button', { name: 'Подтвердить существующую подписку и отправить', exact: true });
  await expect(override).toBeDisabled();
  await expect(page.getByText('Поставщик запросил подтверждение подписки:', { exact: false })).toContainText('подписки: plus.');
  await expect(page.getByText('Будут отправлены тот же ключ и те же данные аккаунта.', { exact: false })).toBeVisible();
  expect(writes).toHaveLength(1);
  const overrideConsent = page.getByRole('checkbox', { name: 'Я понимаю предупреждение и разрешаю активацию поверх существующей подписки для этого аккаунта.' });
  await expectCheckboxTarget(overrideConsent);
  await overrideConsent.check();
  await override.click();
  await expect(page.getByRole('heading', { name: 'Активация подтверждена' })).toBeVisible();
  expect(writes).toEqual([{ cardKey: key, accountSession: session }, { cardKey: key, accountSession: session, confirmOverride: true }]);
  expect(errors).toEqual([]);
});

test('JZ uncertain activation stays locked when the supplier says unused, after checking, navigation and reload', async ({ page }) => {
  let writes = 0;
  let uncertain = false;
  const errors = await mock(page, path => {
    if (path === `${prefix}/redeem`) { writes++; uncertain = true; return { status: 502, body: { code: 'UPSTREAM_TIMEOUT', message: 'Timeout', uncertain: true } }; }
    if (uncertain && path === `${prefix}/operations/status`) return { body: ok({ operation: { kind: 'redeem', phase: 'uncertain', accountId, updatedAt: new Date().toISOString() }, uncertain: true }) };
  });
  await open(page); await prepare(page, accountId); await consent(page);
  await page.getByRole('button', { name: 'Активировать Plus', exact: true }).click();
  await expect(page.getByText('Даже ответ «Не использован» не разрешает повторную активацию', { exact: false })).toBeVisible();
  await (await visibleRecoveryAction(page)).click();
  await expect(page.getByRole('button', { name: 'Другой ключ', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Активировать Plus', exact: true })).toBeHidden();
  await page.getByRole('link', { name: 'Проверка ключей и другие инструменты' }).click();
  await page.getByRole('link', { name: 'Вернуться к активации' }).click();
  await expect(page.getByRole('heading', { name: 'Проверяем исходную активацию' })).toBeVisible();
  await visibleRecoveryAction(page);
  await page.goto(`/?cdkey=${key}`);
  await expect(page.getByRole('heading', { name: 'Проверяем исходную активацию' })).toBeVisible();
  await expect(page.getByText('Подтверждённый Account ID:', { exact: false })).toBeVisible();
  await expect(page.getByText('Подтверждённый Account ID:', { exact: false })).toContainText(accountId);
  await expect(await visibleRecoveryAction(page)).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Активировать Plus', exact: true })).toBeHidden();
  expect(writes).toBe(1); expect(errors).toEqual([]);
});

test('JZ rejects an incomplete inventory response and does not enable account preparation', async ({ page }) => {
  const errors = await mock(page, path => path === `${prefix}/inventory-status` ? { body: ok({ maintenance: false }) } : undefined);
  await page.goto(`/?cdkey=${key}`);
  await expect(page.getByText('Временно недоступно', { exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Полный Session JSON', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Продолжить', exact: true })).toBeDisabled();
  expect(errors).toEqual([]);
});

test('JZ accepts inventory without ancillary counts and completes activation', async ({ page }) => {
  const writes: unknown[] = [];
  const errors = await mock(page, (path, body) => {
    if (path === `${prefix}/inventory-status`) return { body: ok({ plusAvailable: 60, maintenance: false }) };
    if (path === `${prefix}/redeem`) { writes.push(body); return { body: ok({ success: true }) }; }
  });
  await open(page); await prepare(page, accountId); await consent(page);
  await page.getByRole('button', { name: 'Активировать Plus', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Активация подтверждена' })).toBeVisible();
  expect(writes).toEqual([{ cardKey: key, accountSession: accountId }]);
  expect(errors).toEqual([]);
});

test('JZ durable redemption success clears an ambiguous client result without another write', async ({ page }) => {
  let writes = 0;
  let releaseRecovery!: () => void;
  const recovery = new Promise<void>(resolve => { releaseRecovery = resolve; });
  const errors = await mock(page, async path => {
    if (path === `${prefix}/redeem`) { writes++; return { status: 502, body: { code: 'UPSTREAM_TIMEOUT', message: 'Timeout', uncertain: true } }; }
    if (writes && path === `${prefix}/operations/status`) {
      await recovery;
      return { body: ok({ operation: { kind: 'redeem', phase: 'succeeded', accountId, updatedAt: new Date().toISOString() }, uncertain: false }) };
    }
  });
  await open(page); await prepare(page, accountId); await consent(page);
  await page.getByRole('button', { name: 'Активировать Plus', exact: true }).click();
  await expect(page.getByText('Даже ответ «Не использован» не разрешает повторную активацию', { exact: false })).toBeVisible();
  releaseRecovery();
  await expect(page.getByRole('heading', { name: 'Активация подтверждена' })).toBeVisible();
  await expect(page.getByText('Результат отправки ещё не определён.', { exact: false })).toBeHidden();
  await expect(page.getByRole('button', { name: 'Другой ключ', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Активировать Plus', exact: true })).toBeHidden();
  await expect(await visibleRecoveryAction(page)).toBeEnabled();
  expect(writes).toBe(1); expect(errors).toEqual([]);
});

test('JZ only a fresh rejection for the submitted account releases an ambiguous redemption', async ({ page }) => {
  let writes = 0;
  let operation = { kind: 'redeem', phase: 'rejected', accountId, updatedAt: '2026-10-23T00:00:00Z' };
  const errors = await mock(page, path => {
    if (path === `${prefix}/operations/status`) return { body: ok({ operation, uncertain: false }) };
    if (path === `${prefix}/redeem`) { writes++; return { status: 502, body: { code: 'UPSTREAM_TIMEOUT', message: 'Timeout', uncertain: true } }; }
  });
  await open(page); await prepare(page, accountId); await consent(page);
  await page.getByRole('button', { name: 'Активировать Plus', exact: true }).click();
  const check = await visibleRecoveryAction(page);
  await expect(check).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Другой ключ', exact: true })).toBeDisabled();
  operation = { ...operation, accountId: userId, updatedAt: '2026-10-24T00:00:00Z' };
  await check.click();
  await expect(check).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Другой ключ', exact: true })).toBeDisabled();
  operation = { ...operation, accountId };
  await check.click();
  await expect(page.getByRole('textbox', { name: 'Account ID', exact: true })).toBeEnabled();
  await expect(page.getByText('Результат отправки ещё не определён.', { exact: false })).toBeHidden();
  await expect(page.getByRole('button', { name: 'Другой ключ', exact: true })).toBeEnabled();
  expect(writes).toBe(1); expect(errors).toEqual([]);
});

test('JZ replacement stays locked for a stale rejection and unlocks after a fresh terminal rejection', async ({ page }) => {
  let writes = 0;
  let updatedAt = '2026-10-23T00:00:00Z';
  const errors = await mock(page, path => {
    if (path === `${prefix}/operations/status`) return { body: ok({ operation: { kind: 'recycle', phase: 'rejected', updatedAt }, uncertain: false }) };
    if (path === `${prefix}/cardkey/recycle`) { writes++; return { status: 502, body: { code: 'UPSTREAM_TIMEOUT', message: 'Timeout', uncertain: true } }; }
  });
  await tools(page, 'Замена и очередь');
  const input = page.getByLabel('Исходный ключ', { exact: true });
  const check = page.getByRole('button', { name: 'Проверить ключ и исходную операцию' });
  const destroy = page.getByRole('button', { name: 'Уничтожить ключ и выдать новый', exact: true });
  await input.fill(key); await check.click();
  await page.getByRole('checkbox', { name: 'Подтверждаю, что незавершённых активаций нет, и разрешаю уничтожить старый ключ с выдачей нового.' }).check();
  await destroy.click();
  await expect(page.getByText('Повторная замена запрещена.', { exact: false })).toBeVisible();
  await check.click();
  await expect(check).toBeEnabled();
  await expect(input).toBeDisabled();
  await expect(destroy).toBeDisabled();
  updatedAt = '2026-10-24T00:00:00Z';
  await check.click();
  await expect(input).toBeEnabled();
  await expect(page.getByLabel('Действие с ключом')).toBeEnabled();
  await expect(destroy).toBeDisabled();
  await expect(page.getByText('Для ключа есть незавершённая или неподтверждённая операция.', { exact: false })).toBeHidden();
  await expect(page).toHaveTitle(/Subzy/);
  await expect(page.locator('vite-error-overlay')).toHaveCount(0);
  expect(writes).toBe(1); expect(errors).toEqual([]);
});

test('JZ navigation replaces delayed recovery reads and releases the loading state', async ({ page }) => {
  let releaseReads!: () => void;
  const delayedReads = new Promise<void>(resolve => { releaseReads = resolve; });
  const firstReads = new Set<string>();
  const recoveryPaths = new Set([`${prefix}/operations/status`, `${prefix}/cards/query`, `${prefix}/verify-cardkey`]);
  const errors = await mock(page, async path => {
    if (recoveryPaths.has(path) && !firstReads.has(path)) { firstReads.add(path); await delayedReads; }
    return undefined;
  });
  await page.goto(`/?cdkey=${key}`);
  await expect(page.getByRole('heading', { name: 'Активировать ChatGPT Plus', exact: true })).toBeVisible();
  await expect.poll(() => firstReads.size).toBe(3);
  await expect(page.getByRole('textbox', { name: 'Полный Session JSON', exact: true })).toBeDisabled();
  await expect(await visibleRecoveryAction(page)).toBeDisabled();
  await page.getByRole('link', { name: 'Проверка ключей и другие инструменты' }).click();
  await page.getByRole('link', { name: 'Вернуться к активации' }).click();
  releaseReads();
  await expect(page.getByRole('textbox', { name: 'Полный Session JSON', exact: true })).toBeEnabled();
  await technicalDetails(page);
  await expect(page.getByRole('button', { name: 'Проверить состояние', exact: true })).toBeEnabled();
  await prepare(page, accountId);
  await expect(page).toHaveTitle(/Subzy/);
  await expect(page.locator('vite-error-overlay')).toHaveCount(0);
  expect(errors).toEqual([]);
});

for (const scenario of [
  { name: 'restored pending operation', phase: 'pending', invalid: false },
  { name: 'invalid supplier card', phase: null, invalid: true },
  { name: 'saved rejected operation', phase: 'rejected', invalid: false },
]) {
  test(`JZ keeps recovery available with diagnostics closed for a ${scenario.name}`, async ({ page }) => {
    let checks = 0;
    const writes: string[] = [];
    const errors = await mock(page, path => {
      if (path === `${prefix}/operations/status`) {
        checks++;
        return { body: ok({ operation: scenario.phase ? { kind: 'redeem', phase: scenario.phase, accountId, updatedAt: '2026-10-24T00:00:00Z' } : null, uncertain: false }) };
      }
      if (path === `${prefix}/verify-cardkey` && scenario.invalid) return { body: ok(verification({ valid: false, status: 4 })) };
      if (path === `${prefix}/redeem`) writes.push(path);
    });
    await page.goto(`/?cdkey=${key}`);
    const check = await visibleRecoveryAction(page);
    await expect(check).toBeEnabled();
    if (scenario.phase === 'pending') {
      await expect(page.getByRole('heading', { name: 'Проверяем исходную активацию' })).toBeVisible();
      await expect(page.getByText('Подтверждённый Account ID:', { exact: false })).toBeVisible();
      await expect(page.getByText('Подтверждённый Account ID:', { exact: false })).toContainText(accountId);
      await expect(page.getByRole('button', { name: 'Активировать Plus', exact: true })).toBeHidden();
    } else if (scenario.invalid) {
      await expect(page.getByText('Активация завершилась ошибкой.', { exact: false })).toBeVisible();
      await expect(page.getByRole('textbox', { name: 'Полный Session JSON', exact: true })).toBeHidden();
    } else await expect(page.getByRole('textbox', { name: 'Полный Session JSON', exact: true })).toBeEnabled();
    const beforeCheck = checks;
    await check.click();
    await expect.poll(() => checks).toBe(beforeCheck + 1);
    await expect(check).toBeEnabled();
    await visibleRecoveryAction(page);
    expect(writes).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test('JZ inventory refresh finishes after an activation changes the request revision', async ({ page }) => {
  let inventoryReads = 0;
  let releaseInventory!: () => void;
  const delayedInventory = new Promise<void>(resolve => { releaseInventory = resolve; });
  const errors = await mock(page, async path => {
    if (path === `${prefix}/inventory-status` && ++inventoryReads > 1) await delayedInventory;
    if (path === `${prefix}/redeem`) return { body: ok({ success: true }) };
  });
  await page.clock.install();
  await open(page); await prepare(page, accountId); await consent(page);
  await page.clock.fastForward(30_001);
  const stock = page.getByRole('button', { name: 'Наличие', exact: true });
  await stock.click();
  await expect.poll(() => inventoryReads).toBe(2);
  await expect(stock).toBeDisabled();
  await page.getByRole('button', { name: 'Активировать Plus', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Активация подтверждена' })).toBeVisible();
  releaseInventory();
  await expect(stock).toBeEnabled();
  await expect(page.locator('.jz-google__inventory [aria-busy="true"]')).toHaveCount(0);
  await expect(page).toHaveTitle(/Subzy/);
  await expect(page.locator('vite-error-overlay')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('JZ unknown inherited object names render as fallback states without crashing React', async ({ page }) => {
  const errors = await mock(page, (path, body) => path === `${prefix}/cards/query`
    ? { body: ok(body.keys.map((value: string, index: number) => detail({ key: value, state: ['__proto__', 'constructor'][index] }))) } : undefined);
  await tools(page, 'Подробности ключей');
  const panel = page.getByRole('tabpanel', { name: 'Подробности ключей', exact: true });
  await panel.getByLabel('Ключи, по одному на строку').fill(`${key}\nSECOND-KEY`);
  await panel.getByRole('button', { name: 'Получить подробности' }).click();
  await expect(panel.getByText('Неизвестное состояние: __proto__', { exact: true })).toBeVisible();
  await expect(panel.getByText('Неизвестное состояние: constructor', { exact: true })).toBeVisible();
  await expect(page).toHaveTitle(/Subzy/);
  await expect(page.locator('vite-error-overlay')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('JZ tools validate batch identity, display UTC report time, and preserve detailed account identity', async ({ page }) => {
  let mismatched = true;
  const errors = await mock(page, (path, body) => {
    if (path === `${prefix}/cardkey/batch-status`) return { body: ok(body.cardKeys.map((value: string) => ({ cardKey: mismatched ? 'WRONG-KEY' : value, valid: true, status: 2, statusDesc: 'Used', externalEmail: 'audit@example.invalid', usedTime: '2026-10-24T08:15:00' }))) };
    if (path === `${prefix}/cards/query`) return { body: ok(body.keys.map((value: string) => detail({ key: value, state: 'used', account_id: accountId, email: 'audit@example.invalid', used_at: '2026-10-24T08:15:00' }))) };
  });
  await tools(page, 'Краткие статусы');
  let panel = page.getByRole('tabpanel', { name: 'Краткие статусы', exact: true });
  await panel.getByLabel('Ключи, по одному на строку').fill(`${key}\nSECOND-KEY`);
  await panel.getByRole('button', { name: 'Проверить краткие статусы' }).click();
  await expect(panel.getByText('Не удалось подтвердить ответ сервиса.', { exact: false })).toBeVisible();
  await expect(panel.getByRole('table')).toHaveCount(0);
  mismatched = false;
  await panel.getByRole('button', { name: 'Проверить краткие статусы' }).click();
  await expect(panel.getByRole('row')).toHaveCount(3);
  await expect(panel.getByRole('table')).toContainText('audit@example.invalid');
  await expect(panel.getByRole('table')).toContainText(/\(.*\)/);
  await expect(panel.getByText('Исходное время этого отчёта — UTC.', { exact: false })).toBeVisible();
  await page.getByRole('tab', { name: 'Подробности ключей', exact: true }).click();
  panel = page.getByRole('tabpanel', { name: 'Подробности ключей', exact: true });
  await panel.getByLabel('Ключи, по одному на строку').fill(key);
  await panel.getByRole('button', { name: 'Получить подробности' }).click();
  await expect(panel).toContainText(accountId);
  await expect(panel).toContainText('часовой пояс не указан');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});

test('JZ recycle needs explicit destruction consent and recovers the saved replacement after reload', async ({ page }) => {
  let writes = 0;
  let recoveries = 0;
  const replacement = 'JZ-GOOGLE-NEW-KEY';
  const errors = await mock(page, (path, body) => {
    if (path === `${prefix}/cardkey/recycle`) { expect(body).toEqual({ cardKey: key, confirmed: true }); writes++; return { body: ok({ newCardKey: replacement }) }; }
    if (writes && path === `${prefix}/operations/status`) return { body: ok({ operation: { kind: 'recycle', phase: 'succeeded', updatedAt: new Date().toISOString() }, uncertain: false }) };
    if (path === `${prefix}/cardkey/recycle-result`) { recoveries++; return { body: ok({ newCardKey: replacement }) }; }
  });
  await tools(page, 'Замена и очередь');
  await page.getByLabel('Исходный ключ', { exact: true }).fill(key);
  await page.getByRole('button', { name: 'Проверить ключ и исходную операцию' }).click();
  const destroy = page.getByRole('button', { name: 'Уничтожить ключ и выдать новый', exact: true });
  await expect(destroy).toBeDisabled();
  await page.getByRole('checkbox', { name: 'Подтверждаю, что незавершённых активаций нет, и разрешаю уничтожить старый ключ с выдачей нового.' }).check();
  await destroy.click();
  await expect(page.getByLabel('Новый ключ', { exact: true })).toHaveText(replacement);
  await expect(page.getByLabel('Исходный ключ', { exact: true })).toBeDisabled();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Скачать ключ', exact: true }).click();
  expect((await download).suggestedFilename()).toBe('jz-google-new-key.txt');
  await page.reload(); await page.getByRole('combobox', { name: 'Поставщик', exact: true }).selectOption('jzgoogle');
  await page.getByRole('tab', { name: 'Замена и очередь', exact: true }).click();
  await page.getByLabel('Исходный ключ', { exact: true }).fill(key);
  await page.getByRole('button', { name: 'Проверить ключ и исходную операцию' }).click();
  await expect(page.getByLabel('Новый ключ', { exact: true })).toHaveText(replacement);
  expect(writes).toBe(1); expect(recoveries).toBe(1); expect(errors).toEqual([]);
});

test('JZ cancellation is available only for status 3 and sends explicit consent once', async ({ page }) => {
  let supplierStatus = 0;
  const writes: unknown[] = [];
  const errors = await mock(page, (path, body) => {
    if (path === `${prefix}/verify-cardkey`) return { body: ok(verification({ valid: supplierStatus === 0, status: supplierStatus })) };
    if (path === `${prefix}/cardkey/cancel-queue`) { writes.push(body); return { body: ok({ cancelled: true }) }; }
  });
  await tools(page, 'Замена и очередь');
  await page.getByLabel('Исходный ключ', { exact: true }).fill(key);
  await page.getByRole('button', { name: 'Проверить ключ и исходную операцию' }).click();
  await page.getByLabel('Действие с ключом').selectOption('cancel-queue');
  const cancel = page.getByRole('button', { name: 'Подтвердить отмену исторической очереди', exact: true });
  await expect(cancel).toBeDisabled();
  supplierStatus = 3;
  await page.getByRole('button', { name: 'Проверить ключ и исходную операцию' }).click();
  await expect(cancel).toBeDisabled();
  await page.getByRole('checkbox', { name: 'Я подтверждаю отмену именно исторической очереди для проверенного ключа.' }).check();
  await cancel.click();
  await expect(page.getByText('Историческая очередь отменена. Перед дальнейшими действиями проверьте ключ заново.')).toBeVisible();
  expect(writes).toEqual([{ cardKey: key, confirmed: true }]); expect(errors).toEqual([]);
});

test('JZ confirmation keeps keyboard focus and readable action colors', async ({ page }) => {
  const errors = await mock(page);
  await open(page);
  await prepare(page);
  await expect(page.getByRole('heading', { name: 'Проверьте целевой аккаунт' })).toBeFocused();
  await page.getByRole('button', { name: 'Изменить аккаунт', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Полный Session JSON', exact: true })).toBeFocused();
  await prepare(page, accountId);
  await consent(page);
  const action = page.getByRole('button', { name: 'Активировать Plus', exact: true });
  const contrast = await action.evaluate(element => {
    const style = getComputedStyle(element);
    const luminance = (color: string) => {
      const values = color.match(/\d+(?:\.\d+)?/g)!.slice(0, 3).map(Number).map(value => {
        const channel = value / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return values[0] * 0.2126 + values[1] * 0.7152 + values[2] * 0.0722;
    };
    const foreground = luminance(style.color);
    const background = luminance(style.backgroundColor);
    return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
  });
  expect(contrast).toBeGreaterThanOrEqual(4.5);
  expect(errors).toEqual([]);
});

test('JZ redesign defaults to Session JSON and opens safe, account-specific instructions', async ({ page }, testInfo) => {
  const errors = await mock(page);
  await open(page);
  await expect(page.getByRole('radiogroup', { name: 'Способ активации' })).toBeVisible();
  await expect(page.getByRole('radio', { name: 'Session JSON', exact: true })).toBeChecked();
  await expect(page.getByRole('radio', { name: 'Account ID', exact: true })).not.toBeChecked();
  await expect(page.getByRole('textbox', { name: 'Полный Session JSON', exact: true })).toBeEmpty();
  await expect(page.getByRole('button', { name: 'Продолжить', exact: true })).toBeDisabled();
  const desktopGuide = page.locator('.jz-google__guide-desktop');
  const mobileGuide = page.locator('details.jz-google__guide-mobile');
  if (testInfo.project.name === 'mobile') {
    await expect(desktopGuide).toBeHidden();
    await expect(mobileGuide).not.toHaveAttribute('open', '');
  } else {
    await expect(desktopGuide).toBeVisible();
    await expect(mobileGuide).toBeHidden();
  }
  await page.getByRole('button', { name: 'Где взять?', exact: true }).click();
  const guide = testInfo.project.name === 'mobile' ? mobileGuide : desktopGuide;
  await expect(guide).toBeVisible();
  if (testInfo.project.name === 'mobile') await expect(mobileGuide).toHaveAttribute('open', '');
  else await expect(desktopGuide).toBeFocused();
  const links = guide.locator('a[href="https://chatgpt.com/api/auth/session"]:visible');
  expect(await links.count()).toBeGreaterThan(0);
  for (const link of await links.all()) {
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', /\bnoopener\b/);
    await expect(link).toHaveAttribute('rel', /\bnoreferrer\b/);
  }
  await expect(guide).toContainText('Session JSON');
  expect(errors).toEqual([]);
});

test('JZ redesign Account ID instructions distinguish account.id from user.id and preview the selected target', async ({ page }, testInfo) => {
  const errors = await mock(page);
  await open(page);
  await page.getByRole('radio', { name: 'Account ID', exact: true }).check();
  const input = page.getByRole('textbox', { name: 'Account ID', exact: true });
  await expect(input).toHaveJSProperty('tagName', 'INPUT');
  await expect(page.getByText('Текущая подписка в этом режиме не проверяется.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Где взять?', exact: true }).click();
  const guide = page.locator(testInfo.project.name === 'mobile' ? '.jz-google__guide-mobile' : '.jz-google__guide-desktop');
  await expect(guide).toContainText('account.id');
  await expect(guide).toContainText('user.id');
  await prepare(page, accountId);
  const preview = page.locator('.jz-google__confirmation');
  await expect(preview).toContainText(accountId);
  await expect(preview).not.toContainText(userId);
  await expect(preview).toContainText('Не предоставлен (режим Account ID)');
  await expect(page.getByRole('button', { name: 'Активировать Plus', exact: true })).toBeDisabled();
  expect(errors).toEqual([]);
});

test('JZ Session JSON without an email keeps its selected mode and original activation data', async ({ page }) => {
  const source = JSON.stringify({ account: { id: accountId }, user: { id: userId }, accessToken: 'private-no-email-token' }, null, 2);
  const writes: unknown[] = [];
  const errors = await mock(page, (path, body) => {
    if (path === `${prefix}/redeem`) { writes.push(body); return { body: ok({ success: true }) }; }
  });
  await open(page);
  await prepare(page, source);
  const preview = page.locator('.jz-google__confirmation');
  await expect(preview).toContainText(accountId);
  await expect(preview).toContainText('Не указан в Session JSON');
  await expect(preview).not.toContainText('режим Account ID');
  await expect(preview).not.toContainText(userId);
  await consent(page);
  await page.getByRole('button', { name: 'Активировать Plus', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Активация подтверждена' })).toBeVisible();
  expect(writes).toEqual([{ cardKey: key, accountSession: source }]);
  expect(errors).toEqual([]);
});

test('JZ redesign enforces the selected input mode and never substitutes user.id for account.id', async ({ page }) => {
  const writes: unknown[] = [];
  const errors = await mock(page, (path, body) => {
    if (path === `${prefix}/redeem`) { writes.push(body); return { body: ok({ success: true }) }; }
  });
  await open(page);
  const next = page.getByRole('button', { name: 'Продолжить', exact: true });
  const json = page.getByRole('textbox', { name: 'Полный Session JSON', exact: true });
  await json.fill(accountId);
  await next.click();
  const firstErrorId = await expectFieldError(json, page);
  await expect(page.getByRole('heading', { name: 'Проверьте целевой аккаунт' })).toBeHidden();
  await json.fill(JSON.stringify({ user: { id: userId, email: 'audit@example.invalid' } }));
  await expectFieldErrorCleared(json, page, firstErrorId);
  await next.click();
  const jsonErrorId = await expectFieldError(json, page);
  await expect(page.getByRole('alert')).toContainText('account.id');
  await expect(page.getByRole('heading', { name: 'Проверьте целевой аккаунт' })).toBeHidden();
  await page.getByRole('radio', { name: 'Account ID', exact: true }).check();
  await expect(page.getByRole('alert')).toBeHidden();
  const input = page.getByRole('textbox', { name: 'Account ID', exact: true });
  await expectFieldErrorCleared(input, page, jsonErrorId);
  await input.fill(session);
  await next.click();
  const inputErrorId = await expectFieldError(input, page);
  await expect(page.getByRole('heading', { name: 'Проверьте целевой аккаунт' })).toBeHidden();
  await input.fill(accountId.toUpperCase());
  await expectFieldErrorCleared(input, page, inputErrorId);
  await next.click();
  const uppercaseErrorId = await expectFieldError(input, page);
  await expect(page.getByRole('heading', { name: 'Проверьте целевой аккаунт' })).toBeHidden();
  await input.fill(accountId);
  await expectFieldErrorCleared(input, page, uppercaseErrorId);
  await prepare(page, accountId);
  await expect(page.getByRole('alert')).toBeHidden();
  await expect(page.locator('.jz-google__confirmation')).toContainText(accountId);
  expect(writes).toEqual([]);
  expect(errors).toEqual([]);
});

test('JZ redesign mode switches clear credentials and edited targets require fresh consent', async ({ page }) => {
  const errors = await mock(page);
  await open(page);
  await page.getByRole('textbox', { name: 'Полный Session JSON', exact: true }).fill(session);
  await page.getByRole('radio', { name: 'Account ID', exact: true }).check();
  await expect(page.getByRole('textbox', { name: 'Account ID', exact: true })).toBeEmpty();
  await page.getByRole('textbox', { name: 'Account ID', exact: true }).fill(accountId);
  await page.getByRole('radio', { name: 'Session JSON', exact: true }).check();
  await expect(page.getByRole('textbox', { name: 'Полный Session JSON', exact: true })).toBeEmpty();
  await expect(page.getByRole('button', { name: 'Продолжить', exact: true })).toBeDisabled();
  await prepare(page);
  await consent(page);
  await expect(page.getByRole('button', { name: 'Активировать Plus', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Изменить аккаунт', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Полный Session JSON', exact: true })).toBeFocused();
  await page.getByRole('radio', { name: 'Account ID', exact: true }).check();
  await expect(page.getByRole('textbox', { name: 'Account ID', exact: true })).toBeEmpty();
  await expect(page.getByRole('heading', { name: 'Проверьте целевой аккаунт' })).toBeHidden();
  await expect(page.getByRole('button', { name: 'Активировать Plus', exact: true })).toBeHidden();
  await prepare(page, userId);
  await expect(page.locator('.jz-google__confirmation')).toContainText(userId);
  await expect(page.locator('.jz-google__confirmation')).not.toContainText(accountId);
  await expect(page.locator('.jz-google__confirmation')).not.toContainText('audit@example.invalid');
  await expect(page.getByRole('checkbox', { name: 'Подтверждаю Account ID и активацию ChatGPT Plus для этого аккаунта.' })).not.toBeChecked();
  await expect(page.getByRole('button', { name: 'Активировать Plus', exact: true })).toBeDisabled();
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain('private-browser-audit-token');
  expect(errors).toEqual([]);
});

test('JZ redesign keeps key diagnostics collapsed and supports guide disclosure without submitting', async ({ page }, testInfo) => {
  const reads: string[] = [];
  const errors = await mock(page, path => { reads.push(path); return undefined; });
  await open(page);
  const diagnostics = page.locator('details.jz-google__state-details');
  await expect(diagnostics).not.toHaveAttribute('open', '');
  await expect(page.getByRole('button', { name: 'Проверить состояние', exact: true })).toBeHidden();
  await technicalDetails(page);
  await expect(page.getByRole('button', { name: 'Проверить состояние', exact: true })).toBeVisible();
  await expect(diagnostics).toContainText(key);
  await expect(diagnostics).toContainText('Не использован');
  if (testInfo.project.name === 'mobile') {
    const guide = page.locator('details.jz-google__guide-mobile');
    await guide.locator('summary').click();
    await expect(guide).toHaveAttribute('open', '');
    await expect(guide.locator('.jz-google__guide-content')).toBeVisible();
    await guide.locator('summary').click();
    await expect(guide.locator('.jz-google__guide-content')).toBeHidden();
  } else await expect(page.locator('.jz-google__guide-desktop')).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Полный Session JSON', exact: true })).toBeEmpty();
  expect(reads).not.toContain(`${prefix}/redeem`);
  expect(errors).toEqual([]);
});

test('JZ redesign remains readable, focused and within the viewport at 360, 390, 768 and 1440 pixels', async ({ page }, testInfo) => {
  const errors = await mock(page);
  const widths = testInfo.project.name === 'mobile' ? [390, 360] : [1440, 768];
  for (const width of widths) {
    await page.setViewportSize({ width, height: width <= 390 ? 844 : 1000 });
    await open(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `initial overflow at ${width}px`).toBe(true);
    const guide = page.locator('details.jz-google__guide-mobile');
    if (width <= 860) {
      await expect(guide).toBeVisible();
      await expect(page.locator('.jz-google__guide-desktop')).toBeHidden();
      await page.getByRole('button', { name: 'Где взять?', exact: true }).click();
      await expect(guide).toHaveAttribute('open', '');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `guide overflow at ${width}px`).toBe(true);
      await guide.locator('summary').click();
    } else await expect(page.locator('.jz-google__guide-desktop')).toBeVisible();
    if (width === 1440 || width === 390) {
      await page.screenshot({ path: `/tmp/jz-redesign-after-${width === 1440 ? 'desktop' : 'mobile'}.png`, fullPage: true });
    }
    const input = page.getByRole('textbox', { name: 'Полный Session JSON', exact: true });
    expect(await input.evaluate(element => Number.parseFloat(getComputedStyle(element).fontSize)), `Session JSON font at ${width}px`).toBeGreaterThanOrEqual(16);
    await page.getByRole('radio', { name: 'Account ID', exact: true }).check();
    const accountInput = page.getByRole('textbox', { name: 'Account ID', exact: true });
    expect(await accountInput.evaluate(element => Number.parseFloat(getComputedStyle(element).fontSize)), `Account ID font at ${width}px`).toBeGreaterThanOrEqual(16);
    await page.getByRole('radio', { name: 'Session JSON', exact: true }).check();
    await input.fill(session);
    await input.focus();
    await page.keyboard.press('Tab');
    const next = page.getByRole('button', { name: 'Продолжить', exact: true });
    await expect(next).toBeFocused();
    expect(await next.evaluate(element => Number.parseFloat(getComputedStyle(element).outlineWidth))).toBeGreaterThanOrEqual(2);
    expect(await actionContrast(next), `Continue contrast at ${width}px`).toBeGreaterThanOrEqual(4.5);
    await next.click();
    await expect(page.getByRole('heading', { name: 'Проверьте целевой аккаунт' })).toBeFocused();
    await expectCheckboxTarget(page.getByRole('checkbox', { name: 'Подтверждаю Account ID и активацию ChatGPT Plus для этого аккаунта.' }));
    await consent(page);
    expect(await actionContrast(page.getByRole('button', { name: 'Активировать Plus', exact: true })), `activation contrast at ${width}px`).toBeGreaterThanOrEqual(4.5);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `confirmation overflow at ${width}px`).toBe(true);
    await page.getByRole('button', { name: 'Изменить аккаунт', exact: true }).click();
    await expect(input).toBeFocused();
  }
  expect(errors).toEqual([]);
});
