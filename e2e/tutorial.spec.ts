import { test, expect, type Page } from '@playwright/test';

const observations = new WeakMap<Page, { errors: string[]; apiRequests: string[] }>();

test.beforeEach(async ({ page }) => {
  const observation = { errors: [] as string[], apiRequests: [] as string[] };
  observations.set(page, observation);
  page.on('pageerror', error => observation.errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error') observation.errors.push(message.text());
  });
  page.on('request', request => {
    if (new URL(request.url()).pathname.startsWith('/api/')) observation.apiRequests.push(request.url());
  });
});

test.afterEach(async ({ page }) => {
  const observation = observations.get(page)!;
  expect(observation.errors, 'Tutorial should load and respond without browser errors').toEqual([]);
  expect(observation.apiRequests, 'Instructions should not call the activation API').toEqual([]);
});

test('the standalone tutorial starts with guides collapsed and supports keyboard accordions', async ({ page }) => {
  await page.goto('/tutorial/');
  await expect(page.getByRole('heading', { name: 'Инструкции по подпискам от Subzy', exact: true })).toBeVisible();
  await expect(page.getByRole('searchbox', { name: 'Найти инструкцию' })).toHaveAttribute('placeholder', 'Название сервиса или подписки');
  await expect(page.locator('details.tutorial-guide[id][open]')).toHaveCount(0);
  await expect(page.locator('details#chatgpt')).not.toHaveAttribute('open', '');
  await expect(page.locator('details#claude')).not.toHaveAttribute('open', '');

  const claudeSummary = page.locator('details#claude > summary');
  await claudeSummary.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('details#claude')).toHaveAttribute('open', '');
  await page.keyboard.press('Enter');
  await expect(page.locator('details#claude')).not.toHaveAttribute('open', '');
});

test('search finds aliases and instruction text regardless of case, then resets after clearing', async ({ page }) => {
  await page.goto('/tutorial/');
  const search = page.getByRole('searchbox', { name: 'Найти инструкцию' });
  const originalCount = await page.locator('details.tutorial-guide[id]').count();

  await search.fill('mIdJoUrNeY');
  await expect(page.locator('details.tutorial-guide[id]')).toHaveCount(1);
  await expect(page.locator('details#higgsfield')).toBeVisible();
  await search.fill('ЗАДОЛЖЕННОСТ');
  await expect(page.locator('details#higgsfield')).toBeVisible();
  await search.fill('OpenAI');
  await expect(page.locator('details.tutorial-guide[id]')).toHaveCount(1);
  await expect(page.locator('details#chatgpt')).toBeVisible();
  await search.fill('АККАУНТ ВЫДАЕТСЯ');
  await expect(page.locator('details.tutorial-guide[id]')).toHaveCount(1);
  await expect(page.locator('details#google-ready-account')).toBeVisible();

  await search.fill('несуществующая подписка qzx938');
  await expect(page.locator('details.tutorial-guide[id]')).toHaveCount(0);
  await search.fill('');
  await expect(page.locator('details.tutorial-guide[id]')).toHaveCount(originalCount);
  await expect(page.locator('details#chatgpt')).toBeVisible();
});

test('category filters narrow guides and combine with search', async ({ page }) => {
  await page.goto('/tutorial/');
  const allCount = await page.locator('details.tutorial-guide[id]').count();

  await page.getByRole('button', { name: 'Подарочные карты', exact: true }).click();
  await expect(page.locator('details.tutorial-guide[id]')).toHaveCount(1);
  await expect(page.locator('details.tutorial-guide[id]').first().locator('summary')).toContainText(/Apple/i);

  await page.getByRole('button', { name: 'Готовые аккаунты', exact: true }).click();
  await expect(page.locator('details#chatgpt')).toHaveCount(0);
  expect(await page.locator('details.tutorial-guide[id]').count()).toBeGreaterThan(0);
  await page.getByRole('searchbox', { name: 'Найти инструкцию' }).fill('Midjourney');
  await expect(page.locator('details.tutorial-guide[id]')).toHaveCount(0);

  await page.getByRole('button', { name: 'Активация подписок', exact: true }).click();
  await expect(page.locator('details#higgsfield')).toBeVisible();
  await page.getByRole('searchbox', { name: 'Найти инструкцию' }).fill('');
  await expect(page.locator('details#chatgpt')).toBeVisible();
  await page.getByRole('button', { name: 'Все инструкции', exact: true }).click();
  await expect(page.locator('details.tutorial-guide[id]')).toHaveCount(allCount);
});

test('a direct link opens a noninitial guide and browser history restores it', async ({ page }) => {
  await page.goto('/tutorial/#claude');
  await expect(page.locator('details#claude')).toHaveAttribute('open', '');
  await page.getByRole('button', { name: 'Подарочные карты', exact: true }).click();
  await page.getByRole('searchbox', { name: 'Найти инструкцию' }).fill('qzx938');
  await expect(page.locator('details.tutorial-guide[id]')).toHaveCount(0);
  const serviceLink = page.locator('a[href="#higgsfield"]').first();
  if (!(await serviceLink.isVisible())) await page.getByText('Выбрать сервис', { exact: true }).click();
  await serviceLink.click();
  await expect(page.locator('details#higgsfield')).toHaveAttribute('open', '');
  await expect(page.getByRole('searchbox', { name: 'Найти инструкцию' })).toHaveValue('');
  await expect(page.locator('details#claude')).toBeVisible();
  await expect(page).toHaveURL(/#higgsfield$/);
  await page.goBack();
  await expect(page).toHaveURL(/#claude$/);
  await expect(page.locator('details#claude')).toHaveAttribute('open', '');
});

test('activation and manager links open their intended destination safely', async ({ page }) => {
  await page.goto('/tutorial/');
  const activation = page.locator('a[href="https://activate.subzy.store/"]').first();
  const support = page.locator('a[href="https://t.me/subzy000"]').first();
  for (const link of [activation, support]) {
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute('target', '_blank');
    const rel = (await link.getAttribute('rel'))?.split(/\s+/) ?? [];
    expect(rel).toContain('noopener');
    expect(rel).toContain('noreferrer');
  }
  await page.locator('details#chatgpt > summary').click();
  await expect(page.locator('details#chatgpt a[href="https://chatgpt.com/api/auth/session?refresh=true&reason=token_expired"]')).toBeVisible();
});

test('expanded instructions stay inside the viewport, including long service groups', async ({ page }) => {
  await page.goto('/tutorial/');
  const guides = page.locator('details.tutorial-guide[id]');
  for (let index = 0; index < await guides.count(); index += 1) {
    const guide = guides.nth(index);
    if (!(await guide.evaluate(element => (element as HTMLDetailsElement).open))) await guide.locator('summary').click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      `Guide ${await guide.getAttribute('id')} should not cause horizontal scrolling`).toBe(true);
  }
  await page.screenshot({ path: test.info().outputPath('tutorial-expanded.png'), fullPage: true });
});
