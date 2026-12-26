import { expect, test } from '@playwright/test';
import { adminToken, apiJson, feedSeqs, goToTab, horizontalOverflow, MATCH, openApp, simulate, tabControl, watchForErrors, type Tab } from './helpers';

const TABS: Tab[] = ['Live', 'Scorecard', 'Predict', 'Chat', 'Ask'];

test('the scoreboard and the feed advance on their own', async ({ page }) => {
  await openApp(page);
  const overs = page.locator('.score__team--batting .score__overs').first();
  await expect(overs).toBeVisible();
  const before = await overs.textContent();
  const seqBefore = Math.max(...(await feedSeqs(page)));
  await expect(overs).not.toHaveText(before!);
  await expect.poll(async () => Math.max(...(await feedSeqs(page)))).toBeGreaterThan(seqBefore);
});

test('forced events from the admin show in the feed with the right outcome', async ({ page, request }) => {
  await openApp(page);
  const token = await adminToken(request);
  for (const [event, outcome] of [['six', 'SIX'], ['four', 'FOUR'], ['wicket', 'WICKET']] as const) {
    const { balls } = await simulate(request, token, { event });
    const row = page.locator(`.feed__list li[data-seq="${balls[0]!.seq}"]`);
    await expect(row).toContainText(outcome);
  }
});

test('scorecard lists the batters and the match story renders', async ({ page, request }) => {
  const token = await adminToken(request);
  await simulate(request, token, { balls: 14, event: 'single' });
  await openApp(page);
  await goToTab(page, 'Scorecard');
  const batting = page.getByRole('region', { name: /batting scorecard, scrollable/ }).first();
  await expect(batting).toBeVisible();
  await expect(batting.locator('tbody tr').first()).toBeVisible();
  const scorecard = await apiJson<{ current: { batters: { name: string }[] } | null }>(await request.get(`/api/matches/${MATCH}/scorecard`));
  expect(scorecard.current).not.toBeNull();

  await page.getByRole('button', { name: 'Match story' }).click();
  await expect(page.getByRole('heading', { name: 'Match story' })).toBeVisible();
  await expect(page.getByText('The match story fills in')).toHaveCount(0);
  await expect(page.getByRole('img', { name: /^Run progression by over/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Partnerships' })).toBeVisible();
  await page.getByRole('button', { name: 'Full scorecard' }).click();
  await expect(batting).toBeVisible();
});

test('the keyboard reaches every tab', async ({ page, isMobile }) => {
  await openApp(page);
  if (isMobile) {
    for (const tab of TABS.slice(1)) {
      await tabControl(page, tab).focus();
      await expect(tabControl(page, tab)).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(tabControl(page, tab)).toHaveAttribute('aria-current', 'page');
    }
    return;
  }
  await tabControl(page, 'Live').focus();
  await page.keyboard.press('ArrowRight');
  await expect(tabControl(page, 'Scorecard')).toHaveAttribute('aria-selected', 'true');
  await expect(tabControl(page, 'Scorecard')).toBeFocused();
  await page.keyboard.press('Home');
  await expect(tabControl(page, 'Live')).toHaveAttribute('aria-selected', 'true');
  await tabControl(page, 'Predict').focus();
  await page.keyboard.press('End');
  await expect(tabControl(page, 'Ask')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByLabel('Ask a question about this match')).toBeVisible();
});

test.describe('at 320px', () => {
  test.use({ viewport: { width: 320, height: 640 } });

  test('every screen fits without sideways scrolling and the console stays clean', async ({ page }) => {
    const watch = watchForErrors(page);
    await openApp(page);
    for (const tab of TABS) {
      await goToTab(page, tab);
      await expect(page.locator('main h2, main h3').first()).toBeVisible();
      expect(await horizontalOverflow(page), `${tab} overflows sideways`).toBeLessThanOrEqual(0);
    }
    expect(watch.problems).toEqual([]);
  });
});
