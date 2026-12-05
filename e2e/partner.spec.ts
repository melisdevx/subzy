import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';

test('Partner upgrade displays and requires quote confirmation, then restores the same activation', async ({ page }) => {
  const id = 'a'.repeat(32);
  const quote = '1798761900.' + 'a'.repeat(64);
  const session = '{"sessionToken":"synthetic-session"}';
  const cdk = 'Synthetic-Partner-CDK';
  const calls: string[] = [];
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    calls.push(path);
    if (path === '/api/config') {
      return route.fulfill({ json: { configured: true, providers: { rainbow: { configured: false }, partner: { configured: true } } } });
    }
    if (path === '/api/card/resolve') {
      return route.fulfill({ json: { code: 0, msg: 'success', data: { provider: 'partner', vendor: 'chatgpt', card: { available: true, plan: 'plus' } } } });
    }
    if (path.endsWith('/by-code')) return route.fulfill({ status: 404, json: { error: 'not_found' } });
    if (path.endsWith('/preflight')) {
      expect(route.request().postDataJSON().credential.session).toBe(session);
      return route.fulfill({ json: { eligible: true, product: 'gpt', plan: 'plus', upgrade_confirmation_required: true, quote: {
        quote_id: quote, amount_minor: 2500, currency: 'USD', minor_unit_exponent: 2,
        expires_at: new Date(Date.now() + 180_000).toISOString(),
      } } });
    }
    if (path.endsWith('/activations') && route.request().method() === 'POST') {
      expect(route.request().postDataJSON().quote_id).toBe(quote);
      expect(route.request().headers()['idempotency-key']).toMatch(/^[a-f0-9-]{36}$/);
      return route.fulfill({ json: { id, status: 'completed' } });
    }
    if (path.endsWith(id)) return route.fulfill({ json: { id, status: 'completed' } });
    if (path.endsWith('/invoice')) return route.fulfill({ json: { id, invoice_url: 'https://pay.openai.com/invoice/synthetic' } });
    await route.fulfill({ status: 404, json: { error: 'not_found' } });
  });

  await page.goto('/?cdkey=' + cdk);
  await page.getByLabel('JSON сессии ChatGPT').fill(session);
  await page.getByRole('checkbox', { name: 'Согласен на обработку и передачу сессии сервису активации.' }).check();
  await page.getByRole('button', { name: 'Подтвердить ключ и проверить аккаунт' }).click();
  await expect(page.getByText('25,00 USD')).toBeVisible();
  const submit = page.getByRole('button', { name: 'Активировать подписку' });
  await expect(submit).toBeDisabled();
  await page.getByRole('checkbox', { name: 'Подтверждаю активацию и указанную сумму повышения тарифа.' }).check();
  await submit.click();
  await expect(page.getByText('Активация завершена')).toBeVisible();
  await page.getByRole('button', { name: 'Получить счёт' }).click();
  await expect(page.getByRole('link', { name: 'Открыть счёт' })).toHaveAttribute('href', 'https://pay.openai.com/invoice/synthetic');

  await page.goto('/?cdkey=' + cdk);
  await expect(page.getByText('Активация завершена')).toBeVisible();
  expect(calls.filter(path => path === '/api/card/resolve')).toHaveLength(1);
  expect(calls.filter(path => path.endsWith('/activations'))).toHaveLength(1);
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('synthetic-session');
});

for (const found of [true, false]) {
  test(`Partner falls back to a read-only CDK lookup when saved status returns 404 (found: ${found})`, async ({ page }) => {
    const cdk = 'Synthetic-Partner-Saved-CDK';
    const staleId = 'a'.repeat(32);
    const currentId = 'b'.repeat(32);
    const storageKey = 'partner:activation:' + createHash('sha256').update(cdk).digest('hex');
    const reads: string[] = [];
    await page.addInitScript(({ key, id }) => localStorage.setItem(key, JSON.stringify({ orderId: id, plan: 'plus' })),
      { key: storageKey, id: staleId });
    await page.route('**/api/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/config') {
        return route.fulfill({ json: { configured: true, providers: { rainbow: { configured: false }, partner: { configured: true } } } });
      }
      if (path.endsWith('/' + staleId)) {
        expect(route.request().method()).toBe('GET');
        reads.push('saved status');
        return route.fulfill({ status: 404, json: { error: 'not_found' } });
      }
      if (path.endsWith('/by-code')) {
        expect(route.request().postDataJSON()).toEqual({ code: cdk });
        reads.push('CDK lookup');
        return found
          ? route.fulfill({ json: { id: currentId, status: 'completed' } })
          : route.fulfill({ status: 404, json: { error: 'not_found' } });
      }
      if (path.endsWith('/' + currentId) && found) {
        expect(route.request().method()).toBe('GET');
        reads.push('current status');
        return route.fulfill({ json: { id: currentId, status: 'completed' } });
      }
      throw new Error('Unexpected API request: ' + path);
    });
    await page.goto('/?cdkey=' + cdk);
    if (found) {
      await expect(page.getByText('Активация завершена')).toBeVisible();
      await expect(page.getByText(currentId)).toBeVisible();
      expect(reads).toEqual(['saved status', 'CDK lookup', 'current status']);
    } else {
      await expect(page.getByText('Запись пока недоступна. Проверьте состояние позже.')).toBeVisible();
      expect(reads).toEqual(['saved status', 'CDK lookup']);
    }
    await expect(page.getByLabel('JSON сессии ChatGPT')).toHaveCount(0);
    expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!).orderId, storageKey)).toBe(found ? currentId : staleId);
  });
}

test('Partner does not present confirmation for non-boolean eligibility', async ({ page }) => {
  const cdk = 'Synthetic-Partner-Eligibility';
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/config') {
      return route.fulfill({ json: { configured: true, providers: { rainbow: { configured: false }, partner: { configured: true } } } });
    }
    if (path === '/api/card/resolve') {
      return route.fulfill({ json: { code: 0, msg: 'success', data: { provider: 'partner', vendor: 'chatgpt', card: { available: true, plan: 'plus' } } } });
    }
    if (path.endsWith('/by-code')) return route.fulfill({ status: 404, json: { error: 'not_found' } });
    if (path.endsWith('/preflight')) {
      return route.fulfill({ json: { eligible: 'false', product: 'gpt', plan: 'plus' } });
    }
    throw new Error('Unexpected API request: ' + path);
  });
  await page.goto('/?cdkey=' + cdk);
  await page.getByLabel('JSON сессии ChatGPT').fill('{"sessionToken":"synthetic-session"}');
  await page.getByRole('checkbox', { name: 'Согласен на обработку и передачу сессии сервису активации.' }).check();
  await page.getByRole('button', { name: 'Подтвердить ключ и проверить аккаунт' }).click();
  await expect(page.getByText('Не удалось выполнить запрос. Обновите состояние и повторите проверку позже.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Активировать подписку' })).toHaveCount(0);
});
