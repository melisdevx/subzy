import { test, expect, type Page } from '@playwright/test';

const uid = '550e8400-e29b-41d4-a716-446655440000';
const otherUid = '550e8400-e29b-41d4-a716-446655440001';
const key = 'Audit-Only-Key';
const config = { configured: true, clientVersion: null,
  providers: { rainbow: { configured: true }, redeemgpt: { configured: true }, exchange: { configured: true, batchConfigured: true } } };
const ok = (data: unknown) => ({ code: 0, msg: 'success', data });
const card = (app = 'gpt', product = 'gptplus') => ({ cdkey: key, gift_name: product, service_product: product,
  app, use_status: 0, status_code: 'activation.ready', status_hint: 'Ready', account: '', completed_at: '', in_cooldown: false, cooldown_remaining: 0 });
const task = (challenge = true) => ({ task_id: 'audit-task', cdk_code: key, task_status: 'submitted', plan_type: 'p',
  account_email: 'audit@example.invalid', created_at: '', updated_at: '',
  ...(challenge ? { challenge: { type: 'stripe', publishable_key: 'pk_test_audit', client_secret: 'pi_audit_secret_audit' } } : {}) });

type Reply = { body: unknown; status?: number; headers?: Record<string, string> };
type Handler = (path: string, body: any) => Reply | Promise<Reply> | undefined | Promise<Reply | undefined>;
async function mock(page: Page, handler: Handler) {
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
      : path.endsWith('/service_status') ? { body: { success: true, msg: 'success', data: { product: body.product, level: 'normal' } } }
      : path.endsWith('/exchange/') ? { body: { status: 'ok', message: 'API available' } }
      : path.endsWith('/announcement') ? { body: { enabled: false, content: '', updated_at: '' } }
      : path.endsWith('/queue-events') ? { status: 503, body: { error: 'Use polling' } }
      : path.endsWith('/queue-status') ? { body: { status: 'ok', pending_count: 0, at: '2026-10-06T00:00:00Z' } }
      : { body: ok([]) });
    await route.fulfill({ status: reply.status ?? 200, contentType: 'application/json', headers: reply.headers, body: JSON.stringify(reply.body) });
  });
  return errors;
}

async function mockExchangeChallenge(page: Page, handler: Handler) {
  return mock(page, async (path, body) => {
    const reply = await handler(path, body);
    if (reply) return reply;
    if (path === '/api/card/resolve') return { body: ok({ provider: 'exchange', vendor: 'chatgpt', card: { valid: false, pending: true, task: task() } }) };
    if (path.endsWith('/lookup/task')) return { body: task() };
    if (path.endsWith('/verify-cdk')) return { body: { valid: false, pending: true } };
  });
}

test('a prefilled key is removed from the URL and remains fixed until its read completes', async ({ page }) => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  let writes = 0;
  const errors = await mock(page, async path => {
    if (path.endsWith('/activate')) writes += 1;
    if (path === '/api/card/resolve') { await pending; return { body: ok({ provider: 'redeemgpt', vendor: 'chatgpt', card: card() }) }; }
  });
  await page.goto(`/?cdkey=${key}`);
  await expect(page).toHaveTitle(/Subzy/);
  await expect(page.locator('vite-error-overlay')).toHaveCount(0);
  await expect(page.locator('#activation-key')).toBeDisabled();
  expect(new URL(page.url()).searchParams.has('cdkey')).toBe(false);
  finish();
  await expect(page.getByRole('heading', { name: 'Шаг 2: отправьте Session' })).toBeVisible();
  expect(writes).toBe(0);
  expect(errors).toEqual([]);
  const viewport = page.viewportSize()!;
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath(`provider-${viewport.width}.png`) });
});

test('Rainbow account identity cannot change while inspection is running', async ({ page }) => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  await mock(page, async path => {
    if (path === '/api/card/resolve') return { body: ok({ provider: 'rainbow', vendor: 'claude', card: { available: true, plan: 'Pro', status_text: 'Available', task_id: null } }) };
    if (path.endsWith('/inspect-claude')) { await pending; return { body: ok({ id: uid, identifier: uid, inspection_key: 'audit-inspection' }) }; }
  });
  await page.goto('/');
  await page.locator('#activation-key').fill(uid);
  await page.getByRole('button', { name: 'Продолжить' }).click();
  await page.locator('#claude-account').fill(uid);
  await page.getByRole('button', { name: 'Проверить UUID' }).click();
  await expect(page.locator('#claude-account')).toBeDisabled();
  finish();
  await expect(page.getByRole('heading', { name: 'Шаг 3: подтвердите активацию' })).toBeVisible();
});

test('duplicate CDKEY parameters are scrubbed even when the first value is empty', async ({ page }) => {
  let reads = 0;
  await mock(page, path => { if (path === '/api/card/resolve') reads += 1; return undefined; });
  await page.goto(`/?source=audit&cdkey=&cdkey=${key}#tools`);
  await expect.poll(() => new URL(page.url()).searchParams.has('cdkey')).toBe(false);
  const cleaned = new URL(page.url());
  expect(cleaned.searchParams.get('source')).toBe('audit');
  expect(cleaned.hash).toBe('#tools');
  expect(reads).toBe(0);
});

test('Rainbow activation skips CAPTCHA even with legacy CAPTCHA configuration', async ({ page }) => {
  const requests: { path: string; body: unknown }[] = [];
  const verificationRequests: string[] = [];
  page.on('request', request => {
    if (/captcha|alicdn\.com/i.test(request.url())) verificationRequests.push(request.url());
  });
  const errors = await mock(page, (path, body) => {
    requests.push({ path, body });
    if (path === '/api/config') return { body: { ...config, captcha: { sceneId: 'legacy-scene', prefix: 'legacy-prefix', region: 'cn', encrypted: true } } };
    if (path === '/api/card/resolve') return { body: ok({ provider: 'rainbow', vendor: 'claude', card: { available: true, plan: 'Pro', status_text: 'Available', task_id: null } }) };
    if (path === '/api/task/inspect-claude') return { body: ok({ id: uid, identifier: uid, inspection_key: 'inspection-without-captcha' }) };
    if (path === '/api/task/create') return { body: ok({ id: 'task-without-captcha', status: 'completed', status_text: null, plan: 'Pro' }) };
  });
  await page.goto('/');
  await page.locator('#activation-key').fill(uid);
  await page.getByRole('button', { name: 'Продолжить' }).click();
  await expect(page.getByRole('heading', { name: 'Шаг 2: ваш аккаунт Claude' })).toBeVisible();
  await page.locator('#claude-account').fill(uid);
  await page.getByRole('button', { name: 'Проверить UUID' }).click();
  await page.getByRole('button', { name: 'Активировать подписку', exact: true }).click();
  await expect(page.getByText('Активация завершена', { exact: true })).toBeVisible();
  expect(requests.filter(request => ['/api/card/resolve', '/api/task/inspect-claude', '/api/task/create'].includes(request.path))).toEqual([
    { path: '/api/card/resolve', body: { card_key: uid, vendor: 'claude' } },
    { path: '/api/task/inspect-claude', body: { id: uid } },
    { path: '/api/task/create', body: { vendor: 'claude', card_key: uid.toUpperCase(), inspection_key: 'inspection-without-captcha' } },
  ]);
  expect(verificationRequests).toEqual([]);
  await expect(page.locator('.captcha-modal')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('supplier verification refusal is reported once without opening CAPTCHA', async ({ page }) => {
  let checks = 0;
  const verificationRequests: string[] = [];
  page.on('request', request => {
    if (/captcha|alicdn\.com/i.test(request.url())) verificationRequests.push(request.url());
  });
  const errors = await mock(page, path => {
    if (path === '/api/card/resolve') {
      checks += 1;
      return { body: { code: 10001, msg: 'CAPTCHA required', data: null } };
    }
  });
  await page.goto('/');
  await page.locator('#activation-key').fill(uid);
  await page.getByRole('button', { name: 'Продолжить' }).click();
  await expect(page.getByText('Поставщик требует дополнительную проверку. Обратитесь к оператору сайта.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Продолжить' })).toBeEnabled();
  await expect(page.locator('.captcha-modal')).toHaveCount(0);
  expect(checks).toBe(1);
  expect(verificationRequests).toEqual([]);
  expect(errors).toEqual([]);
});

test('Rainbow key and account tools work without CAPTCHA', async ({ page }) => {
  const requests: { path: string; body: unknown }[] = [];
  const errors = await mock(page, (path, body) => {
    requests.push({ path, body });
    if (path === '/api/card/batch-query' || path === '/api/card/account-query') return { body: ok([]) };
  });
  await page.goto('/#tools');
  await page.locator('#batch-card-keys').fill(uid);
  await page.getByRole('button', { name: 'Проверить ключи', exact: true }).click();
  await expect(page.getByText('Записей не найдено.', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Поиск по аккаунту' }).click();
  await page.locator('#query-account').fill('USER@example.invalid');
  await page.getByRole('button', { name: 'Найти ключ', exact: true }).click();
  await expect(page.locator('#tool-panel-account').getByText('Записей не найдено.', { exact: true })).toBeVisible();
  expect(requests.filter(request => ['/api/card/batch-query', '/api/card/account-query'].includes(request.path))).toEqual([
    { path: '/api/card/batch-query', body: { card_keys: [uid.toUpperCase()] } },
    { path: '/api/card/account-query', body: { account: 'USER@example.invalid' } },
  ]);
  expect(requests.some(request => request.path.includes('captcha'))).toBe(false);
  await expect(page.locator('.captcha-modal')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('changing a Claude Max target requires a fresh account-age acknowledgement', async ({ page }) => {
  await mock(page, path => path === '/api/card/resolve'
    ? { body: ok({ provider: 'redeemgpt', vendor: 'claude', card: card('claude', 'claude5x') }) } : undefined);
  await page.goto(`/?cdkey=${key}`);
  await expect(page.locator('#redeem-claude-mode')).toHaveValue('uid');
  await page.locator('#redeem-claude-uid').fill(uid);
  await page.getByRole('button', { name: 'Продолжить', exact: true }).click();
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Изменить аккаунт' }).click();
  await page.locator('#redeem-claude-uid').fill(otherUid);
  await page.getByRole('button', { name: 'Продолжить', exact: true }).click();
  await expect(page.getByRole('checkbox')).not.toBeChecked();
  await expect(page.getByRole('button', { name: 'Активировать подписку', exact: true })).toBeDisabled();
});

test('account help preserves focus when Escape cancels IME composition', async ({ page }) => {
  await mock(page, path => path === '/api/card/resolve'
    ? { body: ok({ provider: 'redeemgpt', vendor: 'claude', card: card('claude', 'claude5x') }) } : undefined);
  await page.goto(`/?cdkey=${key}`);
  await expect(page.locator('#redeem-claude-mode')).toHaveValue('uid');
  const help = page.getByRole('button', { name: 'Как получить?', exact: true });
  await help.click();
  const input = page.locator('#redeem-claude-uid');
  await input.focus();
  await input.evaluate(element => element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true })));
  await expect(help).toHaveAttribute('aria-expanded', 'true');
  await expect(input).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(help).toHaveAttribute('aria-expanded', 'false');
  await expect(help).toBeFocused();
});

for (const alias of ['', 'claudepro']) {
  test(`Claude UID age consent handles the ${alias || 'missing'} banner alias`, async ({ page }) => {
    await mock(page, path => path === '/api/card/resolve'
      ? { body: ok({ provider: 'redeemgpt', vendor: 'claude', card: { ...card('claude', alias), gift_name: alias ? 'Claude Pro' : 'Claude Max 5x' } }) } : undefined);
    await page.goto(`/?cdkey=${key}`);
    await expect(page.locator('#redeem-claude-mode')).toHaveValue('uid');
    await page.locator('#redeem-claude-uid').fill(uid);
    await page.getByRole('button', { name: 'Продолжить', exact: true }).click();
    const submit = page.getByRole('button', { name: 'Активировать подписку', exact: true });
    if (alias === 'claudepro') {
      await expect(page.getByRole('checkbox')).toHaveCount(0);
      await expect(submit).toBeEnabled();
    } else {
      await expect(submit).toBeDisabled();
      await page.getByRole('checkbox').check();
      await expect(submit).toBeEnabled();
    }
  });
}

test('unknown supplier plan and status strings keep the Exchange workspace usable', async ({ page }) => {
  const unknownTask = { ...task(false), plan_type: '__proto__', task_status: '__proto__' };
  const errors = await mock(page, path => {
    if (path === '/api/card/resolve') return { body: ok({ provider: 'exchange', vendor: 'chatgpt', card: { valid: false, pending: true, task: unknownTask } }) };
    if (path.endsWith('/lookup/task')) return { body: unknownTask };
    if (path.endsWith('/verify-cdk')) return { body: { valid: false, pending: true } };
    if (path.endsWith('/check-subscription')) return { body: { ok: true, summary: { account_email: 'audit@example.invalid', plan_type: 'custom', subscription_plan: '',
      has_active_subscription: false, expires_at: null, renews_at: null, cancels_at: null, billing_currency: 'usd', billing_period: '__proto__',
      purchase_origin_platform: '', will_renew: false, subscription_cancelled_detected: false } } };
    if (path.endsWith('/queue-events')) return { status: 503, body: { error: 'Use polling' } };
    if (path.endsWith('/queue-status')) return { body: { status: 'ok', pending_count: 1, at: '2026-10-06T00:00:00Z' } };
    if (path.endsWith('/exchange/')) return { body: { status: 'ok' } };
    if (path.endsWith('/announcement')) return { body: { enabled: false, content: '' } };
  });
  await page.goto(`/?cdkey=${key}`);
  await expect(page.getByRole('heading', { name: 'Состояние заявки' })).toBeVisible();
  await expect(page.getByText('__proto__', { exact: true }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Проверить подписку аккаунта', exact: true }).click();
  await page.getByLabel('Session JSON или accessToken').fill('audit-access');
  await page.getByRole('button', { name: 'Проверить подписку', exact: true }).click();
  await expect(page.getByText('Активная подписка не обнаружена.', { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test('unknown provider message codes keep the activation screen usable', async ({ page }) => {
  const errors = await mock(page, path => path === '/api/card/resolve'
    ? { body: ok({ provider: 'redeemgpt', vendor: 'chatgpt', card: { ...card(), status_code: '__proto__' } }) } : undefined);
  await page.goto(`/?cdkey=${key}`);
  await expect(page.getByText('Проверьте состояние ключа', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Проверить состояние ключа', exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

for (const stripeStatus of ['canceled', 'requires_payment_method', 'requires_confirmation', 'succeeded', 'processing', 'requires_capture', 'requires_action']) {
  test(`Stripe ${stripeStatus} reports an intent that has left requires_action`, async ({ page }) => {
    let notifications = 0;
    const errors = await mock(page, path => {
      if (path === '/api/card/resolve') return { body: ok({ provider: 'exchange', vendor: 'chatgpt', card: { valid: false, pending: true, task: task() } }) };
      if (path.endsWith('/lookup/task')) return { body: task() };
      if (path.endsWith('/verify-cdk')) return { body: { valid: false, pending: true } };
      if (path.endsWith('/challenge-resolved')) { notifications += 1; return { body: { status: 'resolved' } }; }
      if (path.endsWith('/queue-events')) return { status: 503, body: { error: 'Use polling' } };
      if (path.endsWith('/queue-status')) return { body: { status: 'ok', pending_count: 1, at: '2026-10-06T00:00:00Z' } };
      if (path.endsWith('/exchange/')) return { body: { status: 'ok' } };
      if (path.endsWith('/announcement')) return { body: { enabled: false, content: '' } };
    });
    await page.addInitScript(status => {
      const calls: string[] = [];
      (window as any).__stripeCalls = calls;
      (window as any).Stripe = () => ({
        retrievePaymentIntent: async () => {
          calls.push('retrieve');
          return { paymentIntent: { status: status === 'requires_action' && calls.includes('action') ? 'requires_confirmation' : status } };
        },
        handleNextAction: async () => {
          if (status !== 'requires_action') throw new Error('An action is only valid in requires_action');
          calls.push('action');
          return { paymentIntent: { status: 'requires_confirmation' } };
        },
      });
    }, stripeStatus);
    await page.goto(`/?cdkey=${key}`);
    await page.getByRole('button', { name: 'Пройти проверку пользователя' }).click();
    await expect(page.getByText('Проверка передана поставщику. Ожидайте обновления статуса задачи.')).toBeVisible();
    expect(notifications).toBe(1);
    expect(await page.evaluate(() => (window as any).__stripeCalls)).toEqual(stripeStatus === 'requires_action' ? ['retrieve', 'action', 'retrieve'] : ['retrieve']);
    expect(errors).toEqual([]);
  });
}

for (const afterAction of ['requires_payment_method', 'canceled', 'requires_action', 'missing', 'retrieve_error']) {
  test(`Stripe action error is reconciled with the retrieved intent: ${afterAction}`, async ({ page }) => {
    const notifications: unknown[] = [];
    const errors = await mockExchangeChallenge(page, (path, body) => {
      if (path.endsWith('/challenge-resolved')) { notifications.push(body); return { body: { status: 'resolved' } }; }
    });
    await page.addInitScript(status => {
      const calls: string[] = [];
      (window as any).__stripeCalls = calls;
      (window as any).Stripe = () => ({
        retrievePaymentIntent: async () => {
          calls.push('retrieve');
          if (!calls.includes('action')) return { paymentIntent: { status: 'requires_action' } };
          if (status === 'missing') return {};
          if (status === 'retrieve_error') return { error: { message: 'Не удалось подтвердить результат проверки.' } };
          return { paymentIntent: { status } };
        },
        handleNextAction: async () => {
          calls.push('action');
          return { error: { message: 'Выберите другой способ оплаты.' } };
        },
      });
    }, afterAction);
    await page.goto(`/?cdkey=${key}`);
    const verify = page.getByRole('button', { name: 'Пройти проверку пользователя' });
    await verify.click();
    if (['requires_payment_method', 'canceled'].includes(afterAction)) {
      await expect(page.getByText('Проверка передана поставщику. Ожидайте обновления статуса задачи.')).toBeVisible();
      expect(notifications).toEqual([{ cdk_code: key, task_id: 'audit-task' }]);
    } else {
      await expect(page.getByText(afterAction === 'retrieve_error' ? 'Не удалось подтвердить результат проверки.' : 'Её можно пройти ещё раз', { exact: false })).toBeVisible();
      await expect(verify).toBeEnabled();
      expect(notifications).toEqual([]);
    }
    expect(await page.evaluate(() => (window as any).__stripeCalls)).toEqual(['retrieve', 'action', 'retrieve']);
    await expect(page.getByText('Выберите другой способ оплаты.', { exact: false })).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

test('Stripe unfinished action can be retried without notifying the supplier early', async ({ page }) => {
  let notifications = 0;
  const errors = await mockExchangeChallenge(page, path => {
    if (path.endsWith('/challenge-resolved')) { notifications += 1; return { body: { status: 'resolved' } }; }
  });
  await page.addInitScript(() => {
    let attempts = 0;
    (window as any).Stripe = () => ({
      retrievePaymentIntent: async () => ({ paymentIntent: { status: attempts < 2 ? 'requires_action' : 'requires_payment_method' } }),
      // The action's optimistic result must not override the next retrieve.
      handleNextAction: async () => { attempts += 1; return { paymentIntent: { status: 'succeeded' } }; },
    });
  });
  await page.goto(`/?cdkey=${key}`);
  await expect(page).toHaveTitle(/Subzy/);
  await expect(page.locator('vite-error-overlay')).toHaveCount(0);
  const verify = page.getByRole('button', { name: 'Пройти проверку пользователя' });
  await verify.click();
  await expect(page.getByText('Проверка ещё не завершена.', { exact: false })).toBeVisible();
  await expect(verify).toBeEnabled();
  expect(notifications).toBe(0);
  await verify.click();
  await expect(page.getByText('Проверка передана поставщику. Ожидайте обновления статуса задачи.')).toBeVisible();
  expect(notifications).toBe(1);
  expect(errors).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.locator('.exchange-challenge').screenshot({ path: `/tmp/activationsite-captcha-review/challenge-${test.info().project.name}.png` });
});

test('Stripe late rate limit updates a refreshed challenge and permits retry after its deadline', async ({ page }) => {
  await page.clock.install();
  let finish!: () => void;
  const delayed = new Promise<void>(resolve => { finish = resolve; });
  let sent!: () => void;
  const submitted = new Promise<void>(resolve => { sent = resolve; });
  let notifications = 0;
  let latest = task();
  const errors = await mockExchangeChallenge(page, async path => {
    if (path.endsWith('/lookup/task')) return { body: latest };
    if (path.endsWith('/challenge-resolved')) {
      notifications += 1;
      if (notifications > 1) return { body: { status: 'resolved' } };
      sent(); await delayed;
      return { status: 429, headers: { 'Retry-After': '60' }, body: { error: 'Повторите позже.' } };
    }
  });
  await page.addInitScript(() => {
    (window as any).Stripe = () => ({ retrievePaymentIntent: async () => ({ paymentIntent: { status: 'requires_confirmation' } }) });
  });
  await page.goto(`/?cdkey=${key}`);
  await expect(page.getByText('Восстанавливаем состояние ключа…', { exact: true })).toBeHidden();
  const verify = page.getByRole('button', { name: 'Пройти проверку пользователя' });
  await verify.click();
  await submitted;
  latest = { ...task(), challenge: { ...task().challenge!, client_secret: 'pi_new_secret_new' } };
  await page.getByRole('button', { name: 'Проверить состояние', exact: true }).click();
  await expect(verify).toBeEnabled();
  finish();
  await expect(page.getByText('Следующая попытка доступна через', { exact: false })).toBeVisible();
  await expect(verify).toBeDisabled();
  expect(notifications).toBe(1);
  await page.clock.fastForward(61_000);
  await expect(verify).toBeEnabled();
  await verify.click();
  await expect(page.getByText('Проверка передана поставщику. Ожидайте обновления статуса задачи.')).toBeVisible();
  expect(notifications).toBe(2);
  expect(errors).toEqual([]);
});

for (const stage of ['retrieve', 'action', 'confirm']) {
  test(`Stripe replaced challenge discards an unfinished ${stage} and uses the latest secret`, async ({ page }) => {
    let notifications = 0;
    let latest = task();
    const errors = await mockExchangeChallenge(page, path => {
      if (path.endsWith('/lookup/task')) return { body: latest };
      if (path.endsWith('/challenge-resolved')) { notifications += 1; return { body: { status: 'resolved' } }; }
    });
    await page.addInitScript(stage => {
      const secrets: string[] = [];
      const completed = new Set<string>();
      const pause = () => new Promise<void>(resolve => { (window as any).__finishStripe = resolve; });
      (window as any).__stripeSecrets = secrets;
      (window as any).Stripe = () => ({
        retrievePaymentIntent: async (secret: string) => {
          secrets.push(secret);
          if (secret === 'pi_audit_secret_audit' && (stage === 'retrieve' || (stage === 'confirm' && completed.has(secret)))) await pause();
          return { paymentIntent: { status: completed.has(secret) ? 'requires_confirmation' : 'requires_action' } };
        },
        handleNextAction: async ({ clientSecret }: { clientSecret: string }) => {
          if (clientSecret === 'pi_audit_secret_audit' && stage === 'action') await pause();
          completed.add(clientSecret);
          return {};
        },
      });
    }, stage);
    await page.goto(`/?cdkey=${key}`);
    await expect(page.getByText('Восстанавливаем состояние ключа…', { exact: true })).toBeHidden();
    const verify = page.getByRole('button', { name: 'Пройти проверку пользователя' });
    await verify.click();
    await expect.poll(() => page.evaluate(() => typeof (window as any).__finishStripe)).toBe('function');
    latest = { ...task(), challenge: { ...task().challenge!, client_secret: 'pi_new_secret_new' } };
    await page.getByRole('button', { name: 'Проверить состояние', exact: true }).click();
    await expect(verify).toBeEnabled();
    await page.evaluate(() => (window as any).__finishStripe());
    await verify.click();
    await expect(page.getByText('Проверка передана поставщику. Ожидайте обновления статуса задачи.')).toBeVisible();
    expect(await page.evaluate(() => (window as any).__stripeSecrets)).toEqual([
      'pi_audit_secret_audit', ...(stage === 'confirm' ? ['pi_audit_secret_audit'] : []), 'pi_new_secret_new', 'pi_new_secret_new',
    ]);
    expect(notifications).toBe(1);
    expect(errors).toEqual([]);
  });
}

for (const result of ['missing', 'empty_status', 'error']) {
  test(`Stripe initial retrieval ${result} allows retry without notifying the supplier`, async ({ page }) => {
    let notifications = 0;
    const errors = await mockExchangeChallenge(page, path => {
      if (path.endsWith('/challenge-resolved')) { notifications += 1; return { body: { status: 'resolved' } }; }
    });
    await page.addInitScript(result => {
      (window as any).Stripe = () => ({ retrievePaymentIntent: async () => result === 'error'
        ? { error: { message: 'Не удалось проверить состояние Stripe.' } }
        : result === 'missing' ? {} : { paymentIntent: {} } });
    }, result);
    await page.goto(`/?cdkey=${key}`);
    const verify = page.getByRole('button', { name: 'Пройти проверку пользователя' });
    await verify.click();
    await expect(page.getByText(result === 'error' ? 'Не удалось проверить состояние Stripe.' : 'Проверка ещё не завершена.', { exact: false })).toBeVisible();
    await expect(verify).toBeEnabled();
    expect(notifications).toBe(0);
    expect(errors).toEqual([]);
  });
}

test('a previous task cannot settle an uncertain batch or permit a different body', async ({ page }) => {
  const session = JSON.stringify({ accessToken: 'audit-access', sessionToken: 'audit-session', user: { email: 'audit@example.invalid' } });
  let batchWrites = 0;
  await mock(page, path => {
    if (path.endsWith('/verify-cdk')) return { body: { valid: true, plan_type: 'p' } };
    if (path.endsWith('/partner/tasks/batch')) { batchWrites += 1; return { status: 503, body: { code: 'UPSTREAM_TIMEOUT', error: 'Uncertain fixture', uncertain: true } }; }
    if (path.endsWith('/lookup/tasks')) return { body: { tasks: [{ ...task(false), task_status: 'failed' }] } };
    if (path.endsWith('/queue-events')) return { status: 503, body: { error: 'Use polling' } };
    if (path.endsWith('/queue-status')) return { body: { status: 'ok', pending_count: 0, at: '2026-10-06T00:00:00Z' } };
    if (path.endsWith('/exchange/')) return { body: { status: 'ok' } };
    if (path.endsWith('/announcement')) return { body: { enabled: false, content: '' } };
  });
  await page.goto('/#tools');
  await page.locator('#tools-provider').selectOption('exchange');
  await page.getByRole('tab', { name: 'Пакетная активация' }).click();
  await page.getByLabel('JSON партии заявок').fill(JSON.stringify([{ cdk_code: key, session_json: session }]));
  await page.getByRole('button', { name: 'Проверить партию', exact: true }).click();
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Отправить партию' }).click();
  await expect(page.getByText('Uncertain fixture', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Проверить задачи партии' }).click();
  await expect(page.getByRole('table', { name: 'Текущий статус задач партии' })).toBeVisible();
  await page.getByLabel('JSON партии заявок').fill(JSON.stringify([{ cdk_code: 'Another-Audit-Key', session_json: session }]));
  await page.getByRole('button', { name: 'Проверить партию', exact: true }).click();
  await expect(page.getByText('Результат предыдущей партии ещё неизвестен.', { exact: false })).toBeVisible();
  expect(batchWrites).toBe(1);
});

test('a prepared batch waits for a concurrent progress lookup to finish', async ({ page }) => {
  const session = JSON.stringify({ accessToken: 'audit-access', sessionToken: 'audit-session', user: { email: 'audit@example.invalid' } });
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  await mock(page, async (path, body) => {
    if (path.endsWith('/verify-cdk')) return { body: { valid: true, plan_type: 'p' } };
    if (path.endsWith('/partner/tasks/batch')) return { body: { batch_id: 'audit-batch', accepted: 1, rejected: 0, conflict: 0,
      results: [{ index: 0, cdk_code: body.items[0].cdk_code, status: 'accepted', task_id: 'audit-task', task_status: 'submitted' }] } };
    if (path.endsWith('/lookup/tasks')) { await pending; return { body: { tasks: [task(false)] } }; }
    if (path.endsWith('/queue-events')) return { status: 503, body: { error: 'Use polling' } };
    if (path.endsWith('/queue-status')) return { body: { status: 'ok', pending_count: 0, at: '2026-10-06T00:00:00Z' } };
    if (path.endsWith('/exchange/')) return { body: { status: 'ok' } };
    if (path.endsWith('/announcement')) return { body: { enabled: false, content: '' } };
  });
  await page.goto('/#tools');
  await page.locator('#tools-provider').selectOption('exchange');
  await page.getByRole('tab', { name: 'Пакетная активация' }).click();
  await page.getByLabel('JSON партии заявок').fill(JSON.stringify([{ cdk_code: key, session_json: session }]));
  await page.getByRole('button', { name: 'Проверить партию', exact: true }).click();
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Отправить партию' }).click();
  await expect(page.getByText('Партия audit-batch:', { exact: false })).toBeVisible();
  await page.getByLabel('JSON партии заявок').fill(JSON.stringify([{ cdk_code: 'Another-Audit-Key', session_json: session }]));
  await page.getByRole('button', { name: 'Проверить партию', exact: true }).click();
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Проверить задачи партии' }).click();
  await expect(page.getByRole('button', { name: 'Отправить партию' })).toBeDisabled();
  finish();
  await expect(page.getByRole('button', { name: 'Отправить партию' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Проверить задачи партии' })).toBeEnabled();
});

test('batch references survive submission and unknown task labels remain readable', async ({ page }) => {
  const session = JSON.stringify({ accessToken: 'audit-access', sessionToken: 'audit-session', email: 'audit@example.invalid' });
  let submitted: unknown;
  const errors = await mock(page, (path, body) => {
    if (path.endsWith('/verify-cdk')) return { body: { valid: true, plan_type: '__proto__' } };
    if (path.endsWith('/partner/tasks/batch')) {
      submitted = body;
      return { body: { batch_id: 'reference-batch', accepted: 2, rejected: 0, conflict: 0,
        results: body.items.map((item: any, index: number) => ({ index, ...item, session_json: undefined,
          status: 'accepted', task_id: `audit-task-${index}`, task_status: '__proto__' })) } };
    }
    if (path.endsWith('/lookup/tasks')) return { body: { tasks: [{ ...task(false), plan_type: '__proto__', task_status: '__proto__' }] } };
    if (path.endsWith('/queue-events')) return { status: 503, body: { error: 'Use polling' } };
    if (path.endsWith('/queue-status')) return { body: { status: 'ok', pending_count: 0, at: '2026-10-06T00:00:00Z' } };
    if (path.endsWith('/exchange/')) return { body: { status: 'ok' } };
    if (path.endsWith('/announcement')) return { body: { enabled: false, content: '' } };
  });
  const items = [{ cdk_code: key, session_json: session, ref: '' }, { cdk_code: 'Another-Audit-Key', session_json: session, ref: '   ' }];
  await page.goto('/#tools');
  await page.locator('#tools-provider').selectOption('exchange');
  await page.getByRole('tab', { name: 'Пакетная активация' }).click();
  await page.getByLabel('JSON партии заявок').fill(JSON.stringify(items));
  await page.getByRole('button', { name: 'Проверить партию', exact: true }).click();
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Отправить партию' }).click();
  await expect(page.getByText('Партия reference-batch:', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Проверить задачи партии' }).click();
  await expect(page.getByRole('table', { name: 'Текущий статус задач партии' })).toBeVisible();
  expect(submitted).toEqual({ items });
  expect(errors).toEqual([]);
});

for (const outcome of ['closed', 'replaced']) {
  test(`uncertain Exchange submission reconciles a ${outcome} key without endless polling`, async ({ page }) => {
    await page.clock.install();
    let submitted = false;
    let lookups = 0;
    let verifications = 0;
    const errors = await mock(page, path => {
      if (path === '/api/card/resolve') return { body: ok({ provider: 'exchange', vendor: 'chatgpt', card: { valid: true, plan_type: 'plus' } }) };
      if (path.endsWith('/create-task')) { submitted = true; return { status: 503, body: { code: 'UPSTREAM_TIMEOUT', error: 'Lost submission response', uncertain: true } }; }
      if (path.endsWith('/verify-cdk')) {
        if (!submitted) return { body: { valid: true, plan_type: 'plus' } };
        verifications++;
        return { body: { valid: false, code: outcome === 'closed' ? 'recharge_closed' : 'cdk_replaced', error: outcome } };
      }
      if (path.endsWith('/lookup/task')) {
        if (!submitted) return { status: 404, body: { error: 'Task not found' } };
        lookups++;
        if (outcome === 'replaced') return { status: 404, body: { code: 'cdk_replaced', error: 'replaced' } };
        return lookups === 1 ? { status: 503, body: { error: 'Lookup temporarily unavailable' } }
          : { body: { ...task(false), task_status: 'completed' } };
      }
    });
    await page.goto(`/?cdkey=${key}`);
    await page.getByLabel('Код сессии Chat Gpt', { exact: true }).fill(JSON.stringify({ accessToken: 'a', sessionToken: 's', email: 'audit@example.invalid' }));
    await page.getByRole('button', { name: 'Продолжить', exact: true }).click();
    await page.getByRole('button', { name: 'Подтвердить активацию', exact: true }).click();
    await expect(page.getByText('Отправляем заявку…', { exact: true })).toBeHidden();
    const warning = page.getByText('Ответ на отправку не подтверждён.', { exact: false });
    if (outcome === 'closed') {
      await expect(warning).toBeVisible();
      await page.clock.fastForward(3500);
      await expect(page.getByRole('heading', { name: 'Всё готово', exact: true })).toBeVisible();
    } else await expect(page.getByText('Ключ был заменён.', { exact: false })).toBeVisible();
    await expect(warning).toBeHidden();
    const finishedLookups = lookups;
    await page.clock.fastForward(10_000);
    expect(lookups).toBe(finishedLookups);
    expect(verifications).toBe(1);
    expect(errors).toEqual([]);
  });
}

test('rechecking cancellation closes the old confirmation until the read completes', async ({ page }) => {
  let finish!: () => void;
  const delayed = new Promise<void>(resolve => { finish = resolve; });
  let finishRestore!: () => void;
  const restoration = new Promise<void>(resolve => { finishRestore = resolve; });
  let verifications = 0;
  let canceled = false;
  const errors = await mock(page, async path => {
    const queued = { valid: false, pending: true, cancellable: true, plan_type: 'plus' };
    if (path === '/api/card/resolve') return { body: ok({ provider: 'exchange', vendor: 'chatgpt', card: { ...queued, task: { ...task(false), task_status: 'pending' } } }) };
    if (path.endsWith('/verify-cdk')) {
      if (++verifications === 3) await delayed;
      return { body: canceled ? { valid: true, plan_type: 'plus' } : queued };
    }
    if (path.endsWith('/lookup/task')) {
      await restoration;
      return canceled ? { status: 404, body: { error: 'Task not found' } } : { body: { ...task(false), task_status: 'pending' } };
    }
    if (path.endsWith('/cancel-task')) { canceled = true; return { body: { ok: true, message: 'Cancelled', plan_type: 'plus' } }; }
  });
  await page.goto(`/?cdkey=${key}`);
  const prepare = page.getByRole('button', { name: 'Отменить заявку в очереди', exact: true });
  await expect(prepare).toBeDisabled();
  finishRestore();
  await expect(page.getByText('Восстанавливаем состояние ключа…', { exact: true })).toBeHidden();
  await prepare.click();
  const confirm = page.getByRole('button', { name: 'Подтвердить отмену', exact: true });
  await expect(confirm).toBeVisible();
  await prepare.click();
  await expect(confirm).toBeHidden();
  expect(canceled).toBe(false);
  finish();
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(page.getByLabel('Код сессии Chat Gpt', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Состояние заявки', exact: true })).toBeHidden();
  expect(canceled).toBe(true);
  expect(errors).toEqual([]);
});

test('a failed health refresh invalidates the previous connected badge', async ({ page }) => {
  let checks = 0;
  await mock(page, path => path.endsWith('/exchange/') ? ++checks === 1
    ? { body: { status: 'ok', message: 'API available' } } : { status: 503, body: { error: 'Connectivity check failed' } } : undefined);
  await page.goto('/#tools');
  await page.locator('#tools-provider').selectOption('exchange');
  await expect(page.getByText('Exchange Station подключён', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Обновить состояние Exchange Station', exact: true }).click();
  await expect(page.getByText('Connectivity check failed', { exact: true })).toBeVisible();
  await expect(page.getByText('Exchange Station подключён', { exact: true })).toBeHidden();
  await expect(page.getByText('Подключение ещё не подтверждено', { exact: true })).toBeVisible();
});
