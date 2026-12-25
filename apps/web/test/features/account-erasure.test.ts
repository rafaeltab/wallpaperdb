import { describe, expect, it } from 'vitest';
import {
  copiesText,
  createErasureRequest,
  type ErasureReceipt,
  type ErasureRequestResult,
  erasureSteps,
  isConfirmed,
  isReceiptToken,
  summaryText,
} from '@/features/account-erasure';
import { capabilityTests } from '../helpers/tags';

const token = `${'Ab3_-'.repeat(8)}xyz`;
const accepted: ErasureRequestResult = { kind: 'accepted', receiptToken: token };
const unconfirmed: ErasureRequestResult = { kind: 'unconfirmed' };
const unauthorized: ErasureRequestResult = { kind: 'unauthorized' };

/** Answers in order; `credentials` can hold an Error for a lookup that fails. */
function setup(answers: ErasureRequestResult[], credentials: (string | null | Error)[]) {
  const sent: string[] = [];
  const opened: string[] = [];
  const requestErasure = createErasureRequest({
    async send(credential) {
      sent.push(credential);
      const answer = answers.shift();
      if (!answer) throw new Error('Unexpected request');
      return answer;
    },
    open: (receiptToken) => opened.push(receiptToken),
  });
  const request = () =>
    requestErasure(async () => {
      const next = credentials.shift();
      if (next instanceof Error) throw next;
      return next ?? null;
    });
  return { request, sent, opened };
}

describe('requesting an erasure', capabilityTests, () => {
  it('opens the receipt of an accepted request', async () => {
    const { request, opened } = setup([accepted], ['first']);
    await expect(request()).resolves.toEqual({ kind: 'accepted', receiptToken: token });
    expect(opened).toEqual([token]);
  });

  it('sends one request for a double click', async () => {
    const { request, sent } = setup([accepted], ['first', 'second']);
    const running = request();
    expect(request()).toBeNull();
    await running;
    expect(sent).toEqual(['first']);
  });

  it('gets a receipt by repeating a request whose response was lost', async () => {
    const { request, opened } = setup([unconfirmed, accepted], ['first', 'second']);
    await expect(request()).resolves.toEqual({ kind: 'failed', mayHaveStarted: true });
    await expect(request()).resolves.toMatchObject({ kind: 'accepted' });
    expect(opened).toEqual([token]);
  });

  it.each([null, new Error('offline')])(
    'repeats a lost request with the previous credential when the session ended (%s)',
    async (current) => {
      const { request, sent } = setup([unconfirmed, accepted], ['first', current]);
      await request();
      await expect(request()).resolves.toMatchObject({ kind: 'accepted' });
      expect(sent).toEqual(['first', 'first']);
    }
  );

  it('remembers that a lost request may have started once the session is refused', async () => {
    const { request } = setup([unconfirmed, unauthorized], ['first', null]);
    await request();
    await expect(request()).resolves.toEqual({ kind: 'signed-out', mayHaveStarted: true });
  });

  it('forgets the previous credential once a repeated request is refused', async () => {
    const { request, sent } = setup([unconfirmed, unauthorized], ['first', null, null]);
    await request();
    await request();
    await expect(request()).resolves.toEqual({ kind: 'signed-out', mayHaveStarted: true });
    expect(sent).toEqual(['first', 'first']);
  });

  it('sends nothing without a credential', async () => {
    const { request, sent } = setup([], [null]);
    await expect(request()).resolves.toEqual({ kind: 'signed-out', mayHaveStarted: false });
    expect(sent).toEqual([]);
  });

  it('does not reuse a credential that was refused', async () => {
    const { request, sent } = setup([unauthorized], ['first', null]);
    await request();
    await expect(request()).resolves.toEqual({ kind: 'signed-out', mayHaveStarted: false });
    expect(sent).toEqual(['first']);
  });

  it('reports a failed credential lookup as not sent', async () => {
    const { request, sent } = setup([], [new Error('offline')]);
    await expect(request()).resolves.toEqual({ kind: 'failed', mayHaveStarted: false });
    expect(sent).toEqual([]);
  });

  it('treats an answer without a usable token as unconfirmed', async () => {
    const { request, opened } = setup([{ kind: 'accepted', receiptToken: 'short' }], ['first']);
    await expect(request()).resolves.toEqual({ kind: 'failed', mayHaveStarted: true });
    expect(opened).toEqual([]);
  });

  it.each([
    ['delete my account', true],
    ['  Delete  MY account ', true],
    ['', false],
    ['delete', false],
    ['delete my accounts', false],
  ])('confirms only the whole phrase (%j)', (typed, confirmed) => {
    expect(isConfirmed(typed)).toBe(confirmed);
  });

  it.each([
    [token, true],
    [token.slice(1), false],
    [`${token}.`, false],
    [`${token}\n`, false],
    [undefined, false],
  ])('recognizes the shape of a receipt token (%j)', (value, valid) => {
    expect(isReceiptToken(value)).toBe(valid);
  });
});

const open: ErasureReceipt = {
  completed: false,
  wallpapers: 'in-progress',
  deletedWallpapers: null,
  assets: 'in-progress',
  identity: 'in-progress',
  copiesExpireAt: null,
};
const confirmed: ErasureReceipt = {
  ...open,
  wallpapers: 'deleted',
  deletedWallpapers: 2,
  assets: 'withdrawn',
  identity: 'deleted',
};

describe('describing a receipt', capabilityTests, () => {
  it('shows only the Profile as deleted while the other services work', () => {
    expect(erasureSteps(open).map(({ name, state }) => [name, state])).toEqual([
      ['Profile', 'Deleted'],
      ['Wallpapers', 'In progress'],
      ['Image files', 'In progress'],
      ['Search', 'Removal requested'],
      ['Sign-in account', 'In progress'],
    ]);
  });

  it('never says that withdrawn files are gone or that search confirmed anything', () => {
    const steps = new Map(erasureSteps({ ...confirmed, completed: true }).map((s) => [s.name, s]));
    expect(steps.get('Image files')).toMatchObject({
      state: 'No longer available',
      detail: expect.stringContaining('scheduled'),
    });
    expect(steps.get('Search')).toMatchObject({
      state: 'Removal requested',
      progress: 'requested',
    });
  });

  it.each([
    [null, undefined],
    [0, '0 Wallpapers deleted.'],
    [1, '1 Wallpaper deleted.'],
    [2, '2 Wallpapers deleted.'],
  ])('counts Wallpapers once known (%s)', (deletedWallpapers, expected) => {
    const steps = erasureSteps({ ...confirmed, deletedWallpapers });
    expect(steps.find((step) => step.name === 'Wallpapers')?.detail).toBe(expected);
  });

  it('keeps an erasure in progress until its status completes, even with every step done', () => {
    expect(summaryText(confirmed)).toEqual({
      title: 'Deletion in progress',
      detail: 'The services have reported their parts. Their final confirmation is still pending.',
    });
    expect(summaryText({ ...confirmed, completed: true }).title).toBe('Deletion completed');
  });

  it('gives a date for remaining copies only when it is known', () => {
    expect(copiesText(null)).toContain("isn't known yet");
    expect(copiesText('5 January 2027')).toContain('expire by 5 January 2027');
  });
});
