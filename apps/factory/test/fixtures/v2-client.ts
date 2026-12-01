import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import type {
  FactoryV2Command,
  FactoryV2CommandReceipt,
  FactoryV2Snapshot,
} from '../../src/http/index.js';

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
    return vi.waitFor(
      async () => {
        const snapshot = await board();
        const action = Object.values(snapshot.entities.actions).find(
          (entry) => entry.kind === kind && (target === undefined || entry.targetId === target)
        );
        if (action?.availability.state !== 'available') throw new Error(`${kind} unavailable`);
        const response = await fetch(`${origin}/api/v2/commands`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            commandId,
            actionId: action.id,
            precondition: action.availability.precondition,
            kind,
            payload,
          }),
        });
        expect(response.status, await response.clone().text()).toBe(202);
        return (await response.json()) as FactoryV2CommandReceipt;
      },
      { timeout: 8000, interval: 30 }
    );
  };
  const finish = (accepted: FactoryV2CommandReceipt) =>
    vi.waitFor(
      async (): Promise<FactoryV2CommandReceipt> => {
        const response = await fetch(`${origin}/api/v2/commands/${accepted.commandId}`);
        expect(response.status).toBe(200);
        const receipt = (await response.json()) as FactoryV2CommandReceipt;
        expect(['succeeded', 'rejected', 'uncertain']).toContain(receipt.state);
        return receipt;
      },
      { timeout: 10000, interval: 30 }
    );
  return {
    board,
    submit,
    finish,
    start: (issue: number, context = '') =>
      submit('start', { context }, `issue:rafaeltab/wallpaperdb/${issue}`),
  };
}
