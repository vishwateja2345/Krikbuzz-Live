import { LockCountdown } from '../LockCountdown';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { LeaderboardEntry, PredictionDTO } from '../../../../shared/types';
import { legalBalls, makeMatch, makeUser, mockFetch, renderApp } from '../../shared/__tests__/testkit';
import { ballsUntilLock, buildSlots, inningsLabel, predictionChip, upsertPrediction } from '../predictModel';
import { buildGameState } from '../../../../shared/scoreboard';
import PredictPanel from '../PredictPanel';

const OPEN = 'GET /api/matches/demo/predictions/open';
const MINE = 'GET /api/matches/demo/predictions/mine';
const POST = 'POST /api/matches/demo/predictions';

const pred = (over: Partial<PredictionDTO> = {}): PredictionDTO => ({
  id: 1,
  matchId: 'demo',
  game: 1,
  innings: 1,
  over: 4,
  bucket: '6-10',
  status: 'pending',
  points: 0,
  actualRuns: null,
  actualBucket: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  ...over,
});

const entry = (over: Partial<LeaderboardEntry> = {}): LeaderboardEntry => ({
  rank: 5,
  userId: 'u1',
  name: 'Asha',
  points: 23,
  correct: 2,
  near: 1,
  scored: 3,
  ...over,
});

const openBody = (picks: Record<number, PredictionDTO> = {}) => ({
  game: 1,
  open: { innings: 1, over: 4 },
  upcoming: [4, 5, 6].map((over) => ({ innings: 1, over, prediction: picks[over] ?? null })),
});

const fan = makeUser({ id: 'u1', name: 'Asha' });
// 21 legal balls: over 3 has three deliveries left, so over 4 (displayed as "Over 5") locks after four more.
const LIVE = { balls: legalBalls(21), predictionOpen: { innings: 1, over: 4 } };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const bucketButton = (label: RegExp) => screen.findByRole('button', { name: label });

describe('PredictPanel', () => {
  it('shows the open over with its innings, a countdown and the three run ranges', async () => {
    mockFetch({ [OPEN]: { body: openBody() }, [MINE]: { body: { predictions: [], rank: null } } });
    renderApp(<PredictPanel />, { live: LIVE, auth: { user: fan } });

    expect(screen.getByRole('heading', { name: 'Predict the over', level: 2 })).toBeTruthy();
    expect(document.querySelector('[aria-busy="true"]')).toBeTruthy();

    expect(await screen.findByRole('heading', { name: 'Predict the runs in Over 5', level: 3 })).toBeTruthy();
    expect(screen.getByText('1st innings, Mumbai Monsoons batting')).toBeTruthy();
    expect(screen.getByRole('timer').textContent).toBe('Over locks in about 10s');

    const group = screen.getByRole('group', { name: 'Predict the runs in Over 5' });
    const ranges = within(group).getAllByRole('button');
    expect(ranges.map((b) => b.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'false']);
    expect(ranges.map((b) => b.textContent)).toEqual(['0-5 runsQuiet over', '6-10 runsPar over', '11+ runsBig over']);
  });

  it('marks the chosen range as pressed and locks it in', async () => {
    const user = userEvent.setup();
    let saved: PredictionDTO[] = [];
    const net = mockFetch({
      [OPEN]: { body: openBody() },
      [MINE]: () => ({ body: { predictions: saved, rank: null } }),
      [POST]: () => {
        saved = [pred({ id: 7, over: 4, bucket: '6-10' })];
        return { status: 201, body: { prediction: saved[0], window: { innings: 1, over: 5 } } };
      },
    });
    renderApp(<PredictPanel />, { live: LIVE, auth: { user: fan } });

    const six = await bucketButton(/6-10 runs/);
    await user.click(six);
    expect(six.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: /0-5 runs/ }).getAttribute('aria-pressed')).toBe('false');

    await user.click(screen.getByRole('button', { name: 'Lock in 6-10' }));

    expect(await screen.findByText('Locked in: 6-10')).toBeTruthy();
    expect(net.calls(POST)[0]?.body).toEqual({ innings: 1, over: 4, bucket: '6-10' });
    expect(screen.queryByRole('button', { name: /Lock in/ })).toBeNull();
    const item = screen.getByText('Pending').closest('li') as HTMLElement;
    expect(item.textContent).toContain('Over 5');
    expect(item.textContent).toContain('predicted 6-10');
  });

  it('asks for a range first when none is chosen', async () => {
    const user = userEvent.setup();
    const net = mockFetch({ [OPEN]: { body: openBody() }, [MINE]: { body: { predictions: [], rank: null } } });
    renderApp(<PredictPanel />, { live: LIVE, auth: { user: fan } });

    await user.click(await screen.findByRole('button', { name: 'Lock in' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Choose a run range first.');
    expect(net.calls(POST)).toHaveLength(0);
  });

  it('explains a locked over, offers the next open one and reloads the window', async () => {
    const user = userEvent.setup();
    const net = mockFetch({
      [OPEN]: { body: openBody() },
      [MINE]: { body: { predictions: [], rank: null } },
      [POST]: { status: 409, body: { error: 'over_locked', message: 'locked', nextOpen: { innings: 1, over: 5 } } },
    });
    const { live } = renderApp(<PredictPanel />, { live: LIVE, auth: { user: fan } });

    await user.click(await bucketButton(/11\+ runs/));
    await user.click(screen.getByRole('button', { name: 'Lock in 11+' }));

    expect((await screen.findByRole('alert')).textContent).toBe('Over 5 has already started, so it is locked. Predictions are open for Over 6.');
    await waitFor(() => expect(net.calls(OPEN)).toHaveLength(2));
    expect(live.refresh).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /Lock in/ })).toBeTruthy();
  });

  it('shows the fan pick when the over was already predicted', async () => {
    const user = userEvent.setup();
    let predicted = false;
    mockFetch({
      [OPEN]: () => ({ body: openBody(predicted ? { 4: pred({ id: 3, bucket: '11+' }) } : {}) }),
      [MINE]: () => ({ body: { predictions: predicted ? [pred({ id: 3, bucket: '11+' })] : [], rank: null } }),
      [POST]: () => {
        predicted = true;
        return { status: 409, body: { error: 'already_predicted', message: 'duplicate' } };
      },
    });
    renderApp(<PredictPanel />, { live: LIVE, auth: { user: fan } });

    await user.click(await bucketButton(/0-5 runs/));
    await user.click(screen.getByRole('button', { name: 'Lock in 0-5' }));

    expect(await screen.findByText('Locked in: 11+')).toBeTruthy();
    expect(screen.getByText('You already predicted Over 5. Your pick is final.')).toBeTruthy();
  });

  it('opens the sign-in dialog for a signed-out fan and continues once they are in', async () => {
    const user = userEvent.setup();
    const openAuth = vi.fn(async () => true);
    const net = mockFetch({
      [OPEN]: { body: openBody() },
      [POST]: { status: 201, body: { prediction: pred({ id: 9, bucket: '6-10' }), window: null } },
    });
    renderApp(<PredictPanel />, { live: LIVE, auth: { user: null, openAuth } });

    expect(await screen.findByText('You will be asked to sign in before your pick is saved.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /6-10 runs/ }));
    await user.click(screen.getByRole('button', { name: 'Lock in 6-10' }));

    await waitFor(() => expect(net.calls(POST)).toHaveLength(1));
    expect(openAuth).toHaveBeenCalledWith('Sign in to predict');
    expect(net.calls(POST)[0]?.body).toEqual({ innings: 1, over: 4, bucket: '6-10' });
  });

  it('saves nothing when the fan closes the sign-in dialog', async () => {
    const user = userEvent.setup();
    const openAuth = vi.fn(async () => false);
    const net = mockFetch({ [OPEN]: { body: openBody() } });
    renderApp(<PredictPanel />, { live: LIVE, auth: { user: null, openAuth } });

    await user.click(await bucketButton(/6-10 runs/));
    await user.click(screen.getByRole('button', { name: 'Lock in 6-10' }));

    await waitFor(() => expect(openAuth).toHaveBeenCalledTimes(1));
    expect(net.calls(POST)).toHaveLength(0);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: 'Lock in 6-10' }).getAttribute('aria-disabled')).toBe('false');
  });

  it('invites signed-out fans to sign in to see their predictions', async () => {
    const user = userEvent.setup();
    const openAuth = vi.fn(async () => false);
    mockFetch({ [OPEN]: { body: openBody() } });
    renderApp(<PredictPanel />, { live: LIVE, auth: { user: null, openAuth } });

    await screen.findByText('Sign in to see your predictions, points and rank.');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(openAuth).toHaveBeenCalledWith('Sign in to see your predictions');
  });

  it('shows validation and network failures from the server in plain words', async () => {
    const user = userEvent.setup();
    const net = mockFetch({
      [OPEN]: { body: openBody() },
      [MINE]: { body: { predictions: [], rank: null } },
      [POST]: { status: 422, body: { error: 'invalid_over', message: 'over must be between 0 and 19 (0 is the first over)' } },
    });
    renderApp(<PredictPanel />, { live: LIVE, auth: { user: fan } });

    await user.click(await bucketButton(/6-10 runs/));
    await user.click(screen.getByRole('button', { name: 'Lock in 6-10' }));
    expect((await screen.findByRole('alert')).textContent).toBe('over must be between 0 and 19 (0 is the first over)');

    net.fn.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await user.click(screen.getByRole('button', { name: 'Lock in 6-10' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Cannot reach the server. Check your connection.'));
  });

  it('lets the fan plan ahead for the next overs', async () => {
    const user = userEvent.setup();
    const net = mockFetch({
      [OPEN]: { body: openBody({ 5: pred({ id: 4, over: 5, bucket: '0-5' }) }) },
      [MINE]: { body: { predictions: [], rank: null } },
      [POST]: { status: 201, body: { prediction: pred({ id: 8, over: 6, bucket: '11+' }), window: null } },
    });
    renderApp(<PredictPanel />, { live: LIVE, auth: { user: fan } });

    const slots = within(await screen.findByRole('group', { name: 'Choose which over to predict' })).getAllByRole('button');
    expect(slots.map((b) => b.textContent)).toEqual(['Over 5', 'Over 6predicted 0-5', 'Over 7']);

    await user.click(slots[2]!);
    expect(screen.getByRole('heading', { name: 'Predict the runs in Over 7', level: 3 })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /11\+ runs/ }));
    await user.click(screen.getByRole('button', { name: 'Lock in 11+' }));

    await waitFor(() => expect(net.calls(POST)).toHaveLength(1));
    expect(net.calls(POST)[0]?.body).toEqual({ innings: 1, over: 6, bucket: '11+' });
  });

  it('updates the list, points and rank live when a prediction is scored, and announces it', async () => {
    let list = [pred({ id: 7, over: 3, bucket: '6-10' })];
    let rank: LeaderboardEntry | null = entry({ rank: 9, points: 0, correct: 0, near: 0, scored: 0 });
    mockFetch({ [OPEN]: { body: openBody() }, [MINE]: () => ({ body: { predictions: list, rank } }) });
    const { live } = renderApp(<PredictPanel />, { live: LIVE, auth: { user: fan } });
    await screen.findByText('Pending');

    const scored = pred({ id: 7, over: 3, bucket: '6-10', status: 'scored', points: 10, actualRuns: 8, actualBucket: '6-10' });
    list = [scored];
    rank = entry({ rank: 2, points: 10, correct: 1, near: 0, scored: 1 });
    act(() => live.emit({ type: 'prediction_result', matchId: 'demo', prediction: scored, rank: 2 }));

    expect(await screen.findByText('+10')).toBeTruthy();
    expect(screen.getByText('made 8')).toBeTruthy();
    expect(screen.getByText('Over 4 scored. You predicted 6-10. The over made 8 runs. You scored 10 points.')).toBeTruthy();
    await waitFor(() => expect(screen.getByText('#2')).toBeTruthy());
    expect(screen.queryByText('Pending')).toBeNull();
  });

  it('refetches the open window and predictions after an over', async () => {
    const net = mockFetch({ [OPEN]: { body: openBody() }, [MINE]: { body: { predictions: [], rank: null } } });
    const { live } = renderApp(<PredictPanel />, { live: LIVE, auth: { user: fan } });
    await screen.findByRole('heading', { name: 'Predict the runs in Over 5', level: 3 });

    act(() =>
      live.emit({
        type: 'over',
        matchId: 'demo',
        over: { matchId: 'demo', game: 1, innings: 1, over: 3, runs: 9, wickets: 0, legalBalls: 6, complete: true, bucket: '6-10', bowler: 'X', ts: 0 },
        prediction: { innings: 1, over: 4 },
      }),
    );
    await waitFor(() => expect(net.calls(OPEN)).toHaveLength(2));
    expect(net.calls(MINE)).toHaveLength(2);
  });

  it('moves to the next over when the open window advances', async () => {
    const net = mockFetch({ [OPEN]: { body: openBody() }, [MINE]: { body: { predictions: [], rank: null } } });
    const { update } = renderApp(<PredictPanel />, { live: LIVE, auth: { user: fan } });
    await screen.findByRole('heading', { name: 'Predict the runs in Over 5', level: 3 });

    update({ live: { predictionOpen: { innings: 1, over: 5 }, balls: legalBalls(27), game: buildGameState(legalBalls(27), 20), lastSeq: 27 } });
    expect(await screen.findByRole('heading', { name: 'Predict the runs in Over 6', level: 3 })).toBeTruthy();
    await waitFor(() => expect(net.calls(OPEN)).toHaveLength(2));
  });

  it('keeps the picker on screen while the fan\u2019s own data loads after signing in', async () => {
    let calls = 0;
    let release: () => void = () => undefined;
    mockFetch({
      [OPEN]: () => {
        calls += 1;
        return calls === 1 ? { body: openBody() } : new Promise((resolve) => (release = () => resolve({ body: openBody() })));
      },
      [MINE]: { body: { predictions: [], rank: null } },
    });
    const { update } = renderApp(<PredictPanel />, { live: LIVE, auth: { user: null } });
    const picker = (await screen.findByRole('heading', { name: 'Predict the runs in Over 5', level: 3 })).closest('.predict__picker');
    expect(picker).toBeTruthy();

    update({ auth: { user: fan, token: 'tok' } });
    await waitFor(() => expect(calls).toBe(2));
    expect(screen.queryByText('Loading predictions...')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Predict the runs in Over 5', level: 3 }).closest('.predict__picker')).toBe(picker);
    release();
  });

  it('shows rank and points for the signed-in fan, and collapses older predictions', async () => {
    const user = userEvent.setup();
    const many = Array.from({ length: 8 }, (_, i) => pred({ id: 20 - i, over: i, bucket: '0-5', status: 'scored', points: 3, actualRuns: 7, actualBucket: '6-10' }));
    mockFetch({ [OPEN]: { body: openBody() }, [MINE]: { body: { predictions: many, rank: entry() } } });
    renderApp(<PredictPanel />, { live: LIVE, auth: { user: fan } });

    expect(await screen.findByText('#5')).toBeTruthy();
    expect(screen.getByText('23')).toBeTruthy();
    expect(screen.getAllByText('+3')).toHaveLength(5);
    await user.click(screen.getByRole('button', { name: 'Show all 8' }));
    expect(screen.getAllByText('+3')).toHaveLength(8);
  });

  it('keeps the scoring rules in a collapsed disclosure', async () => {
    mockFetch({ [OPEN]: { body: openBody() }, [MINE]: { body: { predictions: [], rank: null } } });
    renderApp(<PredictPanel />, { live: LIVE, auth: { user: fan } });

    const summary = await screen.findByText('How scoring works');
    const details = summary.closest('details') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(within(details).getByText(/10 points when you pick the right range/)).toBeTruthy();
    expect(within(details).getByText(/3 points when you pick the range next to it/)).toBeTruthy();
    expect(within(details).getByText(/locks when the over starts/i)).toBeTruthy();
    expect(within(details).getByText('You get one prediction per over.')).toBeTruthy();
  });

  it('has nothing to predict once a manually driven match is over, but keeps the demo ready for its next game', async () => {
    const balls = [...legalBalls(2), { ...legalBalls(3)[2]!, seq: 3, inningsEnd: true, matchEnd: true, result: 'Mumbai Monsoons won by 5 runs' }];
    const finished = { balls, game: buildGameState(balls, 20), predictionOpen: { innings: 1, over: 0 } };
    mockFetch({ [OPEN]: { body: { game: 1, open: null, upcoming: [] } }, [MINE]: { body: { predictions: [], rank: null } } });
    renderApp(<PredictPanel />, { live: { ...finished, match: makeMatch({ mode: 'manual', status: 'completed' }) }, auth: { user: fan } });
    expect(await screen.findByText('This match is over.')).toBeTruthy();
    expect(await screen.findByText('Your picks will show up here.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Lock in/ })).toBeNull();
    cleanup();

    mockFetch({ [OPEN]: { body: openBody() }, [MINE]: { body: { predictions: [], rank: null } } });
    renderApp(<PredictPanel />, { live: { ...finished, match: makeMatch({ mode: 'auto', status: 'completed' }) }, auth: { user: fan } });
    expect(await screen.findByRole('heading', { name: 'Predict the runs in Over 1', level: 3 })).toBeTruthy();
  });

  it('shows an empty state when no over is open', async () => {
    mockFetch({ [OPEN]: { body: { game: 1, open: null, upcoming: [] } }, [MINE]: { body: { predictions: [], rank: null } } });
    renderApp(<PredictPanel />, { live: { predictionOpen: null }, auth: { user: fan } });
    expect(await screen.findByText('No over is open for predictions')).toBeTruthy();
  });

  it('shows an error with retry when the open window cannot load', async () => {
    const user = userEvent.setup();
    let calls = 0;
    mockFetch({
      [OPEN]: () => {
        calls += 1;
        return calls === 1 ? { status: 500, body: { error: 'internal', message: 'boom' } } : { body: openBody() };
      },
    });
    renderApp(<PredictPanel />, { live: LIVE });

    expect((await screen.findByRole('alert')).textContent).toContain('The server had a problem');
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { name: 'Predict the runs in Over 5', level: 3 })).toBeTruthy();
  });

  it('does not show a countdown for manually driven matches', async () => {
    mockFetch({ [OPEN]: { body: openBody() }, [MINE]: { body: { predictions: [], rank: null } } });
    renderApp(<PredictPanel />, { live: { ...LIVE, match: makeMatch({ mode: 'manual' }) }, auth: { user: fan } });
    expect(await screen.findByText('Over locks when its first ball is bowled.')).toBeTruthy();
    expect(screen.queryByRole('timer')).toBeNull();
  });
});

describe('predictModel', () => {
  it('lists the open over first and never repeats it', () => {
    const open = { innings: 1, over: 4 };
    const entries = [4, 5, 6, 7].map((over) => ({ innings: 1, over, prediction: null }));
    expect(buildSlots(open, entries)).toEqual([open, { innings: 1, over: 5 }, { innings: 1, over: 6 }]);
    expect(buildSlots(open, entries.slice(1))).toEqual([open, { innings: 1, over: 5 }, { innings: 1, over: 6 }]);
    expect(buildSlots(open, undefined)).toEqual([open]);
    expect(buildSlots(null, entries)).toEqual([]);
  });

  it('estimates the deliveries until an over locks from the legal balls bowled', () => {
    const game = buildGameState(legalBalls(21), 20);
    expect(ballsUntilLock({ innings: 1, over: 4 }, game)).toBe(4);
    expect(ballsUntilLock({ innings: 1, over: 6 }, game)).toBe(16);
    expect(ballsUntilLock({ innings: 1, over: 3 }, game)).toBe(0);
    expect(ballsUntilLock({ innings: 1, over: 0 }, buildGameState([], 20))).toBe(1);
    // a closed over leaves only the first delivery of the next one
    expect(ballsUntilLock({ innings: 1, over: 4 }, buildGameState(legalBalls(24), 20))).toBe(1);
  });

  it('names the batting side of either innings', () => {
    const game = buildGameState(legalBalls(3), 20);
    const match = makeMatch();
    expect(inningsLabel({ innings: 1, over: 0 }, game, match)).toBe('1st innings, Mumbai Monsoons batting');
    expect(inningsLabel({ innings: 2, over: 0 }, game, match)).toBe('2nd innings, Chennai Chargers batting');
    expect(inningsLabel({ innings: 1, over: 0 }, buildGameState([], 20), null)).toBe('1st innings');
  });

  it('labels scored predictions and keeps the list newest first', () => {
    expect(predictionChip(pred())).toMatchObject({ text: 'Pending', tone: 'pending' });
    expect(predictionChip(pred({ status: 'scored', points: 10 }))).toMatchObject({ text: '+10', tone: 'exact' });
    expect(predictionChip(pred({ status: 'scored', points: 3 }))).toMatchObject({ text: '+3', tone: 'near' });
    expect(predictionChip(pred({ status: 'scored', points: 0 }))).toMatchObject({ text: '0', tone: 'miss' });
    expect(predictionChip(pred({ status: 'void' }))).toMatchObject({ text: 'Void', tone: 'void' });
    expect(upsertPrediction([pred({ id: 1 }), pred({ id: 3 })], pred({ id: 2 })).map((p) => p.id)).toEqual([3, 2, 1]);
    expect(upsertPrediction([pred({ id: 2 })], pred({ id: 2, points: 10 }))).toHaveLength(1);
  });
});

it('keeps the lock progress relative to the selected over after a ball', () => {
  vi.useFakeTimers();
  const view = render(<LockCountdown balls={6} ballIntervalMs={2500} resetKey={1} />);
  view.rerender(<LockCountdown balls={3} ballIntervalMs={2500} resetKey={4} />);
  expect(view.container.querySelector<HTMLElement>('.predict__bar-fill')?.style.width).toBe('50%');
  vi.useRealTimers();
});
