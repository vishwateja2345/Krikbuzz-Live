import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';

export const ADMIN = { email: 'admin@e2e.test', password: 'e2e-admin-password' };
export const FAN_PASSWORD = 'e2e-fan-password';
export const MATCH = 'demo';

export type Tab = 'Live' | 'Scorecard' | 'Predict' | 'Chat' | 'Ask';

export interface Fan {
  name: string;
  email: string;
}

const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

export function newFan(prefix = 'Fan'): Fan {
  const id = unique();
  return { name: `${prefix}${id.replace(/[0-9]/g, (d) => 'abcdefghij'[Number(d)]!)}`, email: `${prefix.toLowerCase()}-${id}@e2e.test` };
}

export async function apiJson<T>(res: Awaited<ReturnType<APIRequestContext['get']>>): Promise<T> {
  expect(res.ok(), `${res.url()} answered ${res.status()}`).toBe(true);
  return (await res.json()) as T;
}

export async function adminToken(request: APIRequestContext): Promise<string> {
  const res = await request.post('/api/auth/login', { data: ADMIN });
  return (await apiJson<{ token: string }>(res)).token;
}

export interface SimBall {
  seq: number;
  over: number;
  ball: number;
  [key: string]: unknown;
}

export async function simulate(request: APIRequestContext, token: string, body: { balls?: number; event?: string }): Promise<{ balls: SimBall[]; lastSeq: number }> {
  const res = await request.post(`/api/matches/${MATCH}/simulate`, { data: body, headers: { authorization: `Bearer ${token}` } });
  return apiJson(res);
}

export async function apiSignUp(request: APIRequestContext, fan: Fan): Promise<string> {
  const res = await request.post('/api/auth/signup', { data: { email: fan.email, password: FAN_PASSWORD, name: fan.name } });
  return (await apiJson<{ token: string }>(res)).token;
}

export async function lastSeq(request: APIRequestContext): Promise<number> {
  const res = await request.get(`/api/matches/${MATCH}/snapshot`);
  return (await apiJson<{ lastSeq: number }>(res)).lastSeq;
}

/** Opens the app and waits until the live match has loaded and the feed has balls. */
export async function openApp(page: Page, tab?: Tab): Promise<void> {
  await page.goto(tab && tab !== 'Live' ? `/?tab=${tab.toLowerCase()}` : '/');
  await expect(page.getByRole('heading', { name: 'Krikbuzz', exact: false, level: 1 })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Live' }).first()).toBeVisible();
}

/** Desktop shows a tab list, phones the bottom navigation; both are driven by their accessible names. */
export function tabControl(page: Page, tab: Tab): Locator {
  return page.getByRole('tab', { name: tab, exact: true }).or(page.getByRole('navigation', { name: 'Match sections' }).getByRole('button', { name: tab, exact: true }));
}

export async function goToTab(page: Page, tab: Tab): Promise<void> {
  const control = tabControl(page, tab);
  await control.click();
  const tabs = (await page.getByRole('tab').count()) > 0;
  await expect(control).toHaveAttribute(tabs ? 'aria-selected' : 'aria-current', tabs ? 'true' : 'page');
}

/** Seqs of the ball rows in the feed, newest first. */
export function feedSeqs(page: Page): Promise<number[]> {
  return page.locator('.feed__list li[data-seq]').evaluateAll((rows) => rows.map((r) => Number(r.getAttribute('data-seq'))));
}

export async function signUpInDialog(page: Page, fan: Fan): Promise<void> {
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Create account', exact: true }).first().click();
  await dialog.getByLabel('Name').fill(fan.name);
  await dialog.getByLabel('Email').fill(fan.email);
  await dialog.getByLabel('Password', { exact: true }).fill(FAN_PASSWORD);
  await dialog.locator('button[type="submit"]').click();
  await expect(dialog).toBeHidden();
}

/** Signs up through the header button and waits until the name shows. */
export async function signUp(page: Page, fan: Fan): Promise<void> {
  await page.getByRole('banner').getByRole('button', { name: 'Sign in' }).click();
  await signUpInDialog(page, fan);
  await expect(page.locator('.user-menu__name')).toHaveText(fan.name);
}

/** Collects what a visitor would call a broken page: console errors, uncaught exceptions and failed API calls. */
export function watchForErrors(page: Page): { problems: string[] } {
  const problems: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') problems.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`exception: ${e.message}`));
  page.on('requestfailed', (r) => {
    // The app cancels in-flight reads when a panel closes; that is not a failure.
    if (r.failure()?.errorText === 'net::ERR_ABORTED') return;
    if (new URL(r.url()).pathname.startsWith('/api/')) problems.push(`request failed: ${r.url()} ${r.failure()?.errorText ?? ''}`);
  });
  page.on('response', (r) => {
    if (new URL(r.url()).pathname.startsWith('/api/') && r.status() >= 400) problems.push(`HTTP ${r.status()}: ${r.url()}`);
  });
  return { problems };
}

export async function horizontalOverflow(page: Page): Promise<number> {
  return page.locator('html').evaluate((el) => el.scrollWidth - el.clientWidth);
}
