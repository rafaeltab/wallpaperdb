import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import type {
  FactoryV2Command,
  FactoryV2CommandReceipt,
  FactoryV2Problem,
  FactoryV2Snapshot,
} from '@wallpaperdb/factory-http-contract';

type CommandInput<Kind extends FactoryV2Command['kind']> = Extract<
  FactoryV2Command,
  { kind: Kind }
>['payload'];

export function factoryClient(origin: string) {
  const board = async (): Promise<FactoryV2Snapshot> => {
    const response = await fetch(`${origin}/api/v2/board`);
    expect(response.status).toBe(200);
    return (await response.json()) as FactoryV2Snapshot;
  };
  const submit = async (
    kind: FactoryV2Command['kind'],
    payload: CommandInput<'start' | 'configure'> | Record<string, never>,
    target?: string
  ): Promise<FactoryV2CommandReceipt> => {
    const commandId = randomUUID();
    const readyAction = () =>
      vi.waitFor(
        async () => {
          const snapshot = await board();
          const action = Object.values(snapshot.entities.actions).find(
            (entry) => entry.kind === kind && (target === undefined || entry.targetId === target)
          );
          if (action?.availability.state !== 'available') throw new Error(`${kind} unavailable`);
          return { actionId: action.id, precondition: action.availability.precondition };
        },
        { timeout: 8000, interval: 30 }
      );
    // Schedule saves still change the preconditions of other action kinds (#1152).
    const refreshes = kind === 'start' ? 0 : 2;
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(`${origin}/api/v2/commands`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ commandId, ...(await readyAction()), kind, payload }),
      });
      if (response.status === 412 && attempt < refreshes) {
        const problem = (await response.json()) as FactoryV2Problem;
        expect(problem).toMatchObject({ code: 'stale-action', retry: 'refresh', commandId });
        continue;
      }
      expect(response.status, await response.clone().text()).toBe(202);
      return (await response.json()) as FactoryV2CommandReceipt;
    }
  };
  const receipt = async (commandId: string): Promise<FactoryV2CommandReceipt> => {
    const response = await fetch(`${origin}/api/v2/commands/${commandId}`);
    expect(response.status).toBe(200);
    return (await response.json()) as FactoryV2CommandReceipt;
  };
  const finish = (accepted: FactoryV2CommandReceipt) =>
    vi.waitFor(
      async () => {
        const observed = await receipt(accepted.commandId);
        expect(['succeeded', 'rejected', 'uncertain']).toContain(observed.state);
        return observed;
      },
      { timeout: 10000, interval: 30 }
    );
  return {
    board,
    submit,
    finish,
    receipt,
    start: (issue: number, context = '') =>
      submit('start', { context }, `issue:rafaeltab/wallpaperdb/${issue}`),
    /** Start and settle, retrying while an automatic planning cycle occupies the scheduler. */
    startWhenFree: async (issue: number, context = '') => {
      const deadline = Date.now() + 15000;
      for (;;) {
        const settled = await finish(
          await submit('start', { context }, `issue:rafaeltab/wallpaperdb/${issue}`)
        );
        const occupied = (settled.reasons ?? []).some(({ code }) => code === 'occupied');
        if (!occupied || Date.now() >= deadline) {
          expect(occupied, 'Start remained occupied').toBe(false);
          return settled;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    },
  };
}
