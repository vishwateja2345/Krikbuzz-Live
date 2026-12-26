import { expect, test, type Page } from '@playwright/test';
import { apiJson, apiSignUp, adminToken, FAN_PASSWORD, goToTab, MATCH, newFan, openApp, signUp, signUpInDialog, simulate, watchForErrors } from './helpers';

interface OpenWindows {
  upcoming: { innings: number; over: number }[];
}

/** Picks the over furthest ahead, so a ball tick cannot lock it between the click and the save. */
async function chooseFurthestOver(page: Page): Promise<string> {
  const slots = page.getByRole('group', { name: 'Choose which over to predict' }).getByRole('button');
  const last = slots.last();
  await last.click();
  await expect(last).toHaveAttribute('aria-pressed', 'true');
  return ((await last.locator('span').first().textContent()) ?? '').trim();
}

test('a fan signs up, locks a prediction, sees it listed and cannot predict the same over twice', async ({ page, request }) => {
  const watch = watchForErrors(page);
  const fan = newFan();
  await openApp(page, 'Predict');
  await signUp(page, fan);

  const over = await chooseFurthestOver(page);
  await page.getByRole('button', { name: /11\+ runs/ }).click();
  await page.getByRole('button', { name: 'Lock in 11+' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Locked in: 11+' })).toBeVisible();

  const mine = page.locator('.predict__list .predict__item');
  await expect(mine).toHaveCount(1);
  await expect(mine.first()).toContainText(over);
  await expect(mine.first()).toContainText('11+');

  // Duplicate: the picker no longer offers a lock-in for that over, and the server refuses a second one.
  await expect(page.getByRole('button', { name: /^Lock in/ })).toHaveCount(0);
  const login = await apiJson<{ token: string }>(await request.post('/api/auth/login', { data: { email: fan.email, password: FAN_PASSWORD } }));
  const saved = await apiJson<{ predictions: { innings: number; over: number }[] }>(
    await request.get(`/api/matches/${MATCH}/predictions/mine`, { headers: { authorization: `Bearer ${login.token}` } }),
  );
  const again = await request.post(`/api/matches/${MATCH}/predictions`, {
    data: { innings: saved.predictions[0]!.innings, over: saved.predictions[0]!.over, bucket: '0-5' },
    headers: { authorization: `Bearer ${login.token}` },
  });
  expect(again.status()).toBe(409);
  expect((await again.json()).error).toBe('already_predicted');
  expect(watch.problems.filter((p) => !p.includes('/predictions'))).toEqual([]);
});

test('a scored prediction puts the fan on the leaderboard', async ({ page, request }) => {
  const fan = newFan('Scorer');
  const token = await apiSignUp(request, fan);
  const auth = { authorization: `Bearer ${token}` };
  const { upcoming } = await apiJson<OpenWindows>(await request.get(`/api/matches/${MATCH}/predictions/open`));
  const target = upcoming[upcoming.length - 1]!;
  const res = await request.post(`/api/matches/${MATCH}/predictions`, { data: { ...target, bucket: '6-10' }, headers: auth });
  expect(res.status()).toBe(201);

  // Singles only: no wicket can end the innings and void the over before it completes.
  await simulate(request, await adminToken(request), { balls: 40, event: 'single' });
  await expect
    .poll(async () => {
      const board = await apiJson<{ leaderboard: { name: string }[] }>(await request.get(`/api/matches/${MATCH}/leaderboard`));
      return board.leaderboard.some((e) => e.name === fan.name);
    })
    .toBe(true);

  await openApp(page, 'Predict');
  const table = page.getByRole('table', { name: /Prediction leaderboard/ });
  await expect(table).toBeVisible();
  await expect(table.getByRole('row', { name: new RegExp(fan.name) })).toBeVisible();
});

test('chat messages travel between two visitors and abuse is blocked', async ({ page, browser, baseURL }) => {
  const second = await browser.newContext({ baseURL, viewport: page.viewportSize()!, serviceWorkers: 'block' });
  const other = await second.newPage();
  try {
    const [a, b] = [newFan('Alice'), newFan('Bobby')];
    await openApp(page, 'Chat');
    await openApp(other, 'Chat');
    await page.getByRole('button', { name: 'Sign in to chat' }).click();
    await signUpInDialog(page, a);
    await other.getByRole('button', { name: 'Sign in to chat' }).click();
    await signUpInDialog(other, b);

    const hello = `Lovely shot ${a.name}`;
    await page.getByRole('textbox', { name: 'Message' }).fill(hello);
    await page.getByRole('button', { name: 'Send' }).click();
    const log = (p: Page) => p.getByRole('log', { name: 'Chat messages' });
    await expect(log(page).getByText(hello)).toBeVisible();
    await expect(log(other).getByText(hello)).toBeVisible();
    await expect(log(other).locator('.chat__msg', { hasText: hello }).locator('.chat__author')).toHaveText(a.name);

    const reply = `Agreed ${b.name}`;
    await other.getByRole('textbox', { name: 'Message' }).fill(reply);
    await other.getByRole('button', { name: 'Send' }).click();
    await expect(log(page).getByText(reply)).toBeVisible();

    const abuse = 'you absolute idiot, go and die, worthless loser';
    await page.getByRole('textbox', { name: 'Message' }).fill(abuse);
    await page.getByRole('button', { name: 'Send' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Message blocked' })).toBeVisible();
    await expect(log(page).getByText(abuse)).toHaveCount(0);

    // Messages arrive in order, so once this one reached the other visitor the blocked one would have too.
    await page.getByRole('textbox', { name: 'Message' }).fill(`Still friends ${a.name}`);
    await page.getByRole('button', { name: 'Send' }).click();
    await expect(log(other).getByText(`Still friends ${a.name}`)).toBeVisible();
    await expect(log(other).getByText(abuse)).toHaveCount(0);
  } finally {
    await second.close();
  }
});

test('Ask answers from the data and refuses what it cannot know', async ({ page, request }) => {
  await openApp(page, 'Ask');
  const box = page.getByLabel('Ask a question about this match');
  const answers = page.getByRole('list', { name: 'Questions and answers' });

  await box.fill('who is the top scorer?');
  await box.press('Enter');
  const answer = answers.locator('.ask__answer-text').first();
  await expect(answer).toBeVisible();
  const text = (await answer.textContent()) ?? '';
  const { balls } = await apiJson<{ balls: { batter: string }[] }>(await request.get(`/api/matches/${MATCH}/balls?since=0&limit=5000`));
  const batters = new Set(balls.map((b) => b.batter));
  expect([...batters].some((name) => text.includes(name)), `"${text}" names none of the real batters`).toBe(true);
  expect(text).toMatch(/\d/);

  await box.fill('who will win this match?');
  await box.press('Enter');
  await expect(answers.getByText('Cannot answer that one')).toBeVisible();
  await goToTab(page, 'Live');
});
