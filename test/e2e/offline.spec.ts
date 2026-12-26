import { expect, test } from '@playwright/test';
import { adminToken, apiJson, feedSeqs, lastSeq, MATCH, openApp, simulate } from './helpers';

test('after a dropped connection the feed catches up with no gap and no duplicate', async ({ page, context, request }) => {
  await openApp(page);
  await expect.poll(async () => (await feedSeqs(page)).length).toBeGreaterThan(2);
  const seenBefore = Math.max(...(await feedSeqs(page)));

  await context.setOffline(true);
  await expect(page.getByRole('status').filter({ hasText: /Offline|Reconnecting/ }).first()).toBeVisible();

  // The server keeps bowling; the admin adds a burst so there are certainly balls to miss.
  await simulate(request, await adminToken(request), { balls: 8, event: 'dot' });
  const serverLast = await lastSeq(request);
  expect(serverLast).toBeGreaterThanOrEqual(seenBefore + 8);
  await expect.poll(async () => Math.max(...(await feedSeqs(page))), { message: 'balls bowled offline must not reach the page' }).toBeLessThan(serverLast);

  await context.setOffline(false);
  await expect(page.getByRole('status').filter({ hasText: 'Live' }).first()).toBeVisible({ timeout: 40_000 });
  await expect.poll(async () => Math.max(...(await feedSeqs(page))), { timeout: 20_000 }).toBeGreaterThanOrEqual(serverLast);

  const seqs = await feedSeqs(page);
  const newestFirst = [...seqs].sort((x, y) => y - x);
  expect(seqs, 'feed is ordered newest first with no repeat').toEqual(newestFirst);
  expect(new Set(seqs).size).toBe(seqs.length);
  for (let i = 1; i < seqs.length; i++) expect(seqs[i - 1]! - seqs[i]!, `gap between ${seqs[i]} and ${seqs[i - 1]}`).toBe(1);

  const oldest = seqs[seqs.length - 1]!;
  const newest = seqs[0]!;
  const api = await apiJson<{ balls: { seq: number }[] }>(await request.get(`/api/matches/${MATCH}/balls?since=${oldest - 1}&limit=${seqs.length}`));
  expect(newest).toBeGreaterThanOrEqual(serverLast);
  expect(api.balls.map((b) => b.seq).reverse()).toEqual(seqs.filter((s) => s <= api.balls[api.balls.length - 1]!.seq));
});
