import { createInbox, type Msg, type NatsConnection } from 'nats';
import { parseInfo } from 'nats/lib/jetstream/jsmsg.js';
import { ChangeSignal } from './change-signal.js';

type SignalKind = 'Acknowledged' | 'Returned' | 'Renewed';

interface ConsumerSignal {
  readonly kind: SignalKind;
  readonly stream: string;
  readonly consumer: string;
  readonly sequence: number;
  /** Whether consumer information that is read from now on reflects the signal. */
  settled: boolean;
}

interface QuarantineRecord {
  readonly data: {
    readonly subject: string;
    readonly original: string;
    readonly consumer: string;
    readonly outcome: string;
  };
}

const quarantineStream = 'GATEWAY_QUARANTINE';

const payloadKinds: ReadonlyArray<readonly [string, SignalKind]> = [
  ['+ACK', 'Acknowledged'],
  ['-NAK', 'Returned'],
  ['+WPI', 'Renewed'],
];

/** Observes what consumers tell the broker about their deliveries. */
export class ConsumerSignals {
  private readonly signals: ConsumerSignal[] = [];
  /** Acknowledgements that the broker has not processed yet, by the inbox for its answer. */
  private readonly unsettled = new Map<string, ConsumerSignal>();
  private readonly inbox = createInbox();
  private readonly changed = new ChangeSignal();
  private changes = 0;
  private answers = 0;

  private constructor(private readonly connection: NatsConnection) {}

  static async observe(connection: NatsConnection): Promise<ConsumerSignals> {
    const signals = new ConsumerSignals(connection);
    connection.subscribe('$JS.ACK.>', {
      callback: (error, message) => {
        if (!error) signals.receive(message);
      },
    });
    connection.subscribe(`${signals.inbox}.*`, {
      callback: (_error, message) => signals.settle(message.subject),
    });
    await connection.flush();
    return signals;
  }

  /** Forgets earlier deliveries, which a recreated consumer or stream can repeat. */
  clear(): void {
    this.signals.length = 0;
  }

  /** What the consumer signalled so far, in the order in which the broker received it. */
  kinds(stream: string, consumer: string): SignalKind[] {
    return this.of(stream, consumer).map(({ kind }) => kind);
  }

  waitForCount(
    kind: SignalKind,
    stream: string,
    consumer: string,
    count: number,
    timeoutMs?: number
  ): Promise<void> {
    const seen = () =>
      this.of(stream, consumer).filter((signal) => signal.kind === kind && signal.settled).length;
    return this.changed.waitUntil(
      () => seen() >= count,
      () => `${count} ${kind} signals of ${consumer}, but it sent ${seen()}`,
      timeoutMs
    );
  }

  /**
   * Reads broker state again after every consumer signal, with a periodic fallback so state
   * changes that emit no acknowledgement signal (such as a pull prefetch) cannot stall.
   */
  async waitForBrokerState(
    holds: () => Promise<boolean>,
    describe: () => string,
    timeoutMs = 10_000,
    pollIntervalMs = 25
  ): Promise<void> {
    const timedOut = new Error();
    const deadline = performance.now() + timeoutMs;
    let ticks = 0;
    let interval: ReturnType<typeof setInterval> | undefined;
    try {
      for (;;) {
        const seenChanges = this.changes;
        const seenTicks = ticks;
        if (await holds()) return;
        const remaining = Math.ceil(deadline - performance.now());
        if (remaining <= 0) {
          timedOut.message = `Timed out waiting for ${describe()}`;
          throw timedOut;
        }
        if (this.changes !== seenChanges || ticks !== seenTicks) continue;
        if (!interval) {
          interval = setInterval(() => {
            ticks++;
            this.changed.notify();
          }, pollIntervalMs);
          interval.unref();
        }
        await this.changed.waitUntil(
          () => this.changes !== seenChanges || ticks !== seenTicks,
          describe,
          remaining
        );
      }
    } finally {
      if (interval) clearInterval(interval);
    }
  }

  /**
   * Publishes an event and waits until every consumer acknowledged it. Fails if one quarantined it:
   * Gateway acknowledges such an event too, once its quarantine record is stored.
   */
  async publishProjected(
    subject: string,
    payload: string,
    consumers: readonly string[],
    timeoutMs = 30_000
  ): Promise<void> {
    const earlier = await this.lastQuarantined();
    const { stream, seq } = await this.connection.jetstream().publish(subject, payload);
    const event = `${subject} (${stream} sequence ${seq})`;
    const acknowledged = (consumer: string) =>
      this.of(stream, consumer).some(
        ({ kind, sequence, settled }) => kind === 'Acknowledged' && sequence === seq && settled
      );
    // One consumer's quarantine must not wait for the others.
    await Promise.all(
      consumers.map(async (consumer) => {
        await this.changed.waitUntil(
          () => acknowledged(consumer),
          () => `${consumer} to acknowledge ${event}`,
          timeoutMs
        );
        const record = await this.findQuarantined(earlier, { subject, payload, consumer });
        if (record)
          throw new Error(
            `${consumer} quarantined ${event} with outcome ${record.data.outcome} instead of projecting it`
          );
      })
    );
  }

  private async lastQuarantined(): Promise<number> {
    const manager = await this.connection.jetstreamManager();
    return (await manager.streams.info(quarantineStream)).state.last_seq;
  }

  /**
   * Reads the stream, because a subscription to its subject would answer for it: Gateway would no
   * longer notice at once that the stream is unavailable.
   */
  private async findQuarantined(
    after: number,
    event: { readonly subject: string; readonly payload: string; readonly consumer: string }
  ): Promise<QuarantineRecord | undefined> {
    const manager = await this.connection.jetstreamManager();
    const original = Buffer.from(event.payload).toString('base64');
    const last = await this.lastQuarantined();
    for (let seq = after + 1; seq <= last; seq++) {
      const record = (
        await manager.streams.getMessage(quarantineStream, { seq })
      ).json<QuarantineRecord>();
      const { data } = record;
      if (
        data.subject === event.subject &&
        data.consumer === event.consumer &&
        data.original === original
      )
        return record;
    }
    return undefined;
  }

  private of(stream: string, consumer: string): ConsumerSignal[] {
    return this.signals.filter(
      (signal) => signal.stream === stream && signal.consumer === consumer
    );
  }

  private receive(message: Msg): void {
    if (message.reply?.startsWith(this.inbox)) return;
    const payload = message.string();
    const kind = payloadKinds.find(([prefix]) => payload.startsWith(prefix))?.[1];
    if (kind === undefined) return;
    const { stream, consumer, streamSequence } = parseInfo(message.subject);
    const signal = { kind, stream, consumer, sequence: streamSequence };
    if (kind !== 'Acknowledged') {
      this.record({ ...signal, settled: true });
      return;
    }
    const answer = `${this.inbox}.${this.answers++}`;
    this.unsettled.set(answer, this.record({ ...signal, settled: false }));
    // The broker processes acknowledgements in order and answers those that ask for a reply, so the
    // answer to a repeated one follows the original.
    this.connection.publish(message.subject, message.data, { reply: answer });
  }

  private settle(answer: string): void {
    const acknowledged = this.unsettled.get(answer);
    if (!acknowledged) return;
    this.unsettled.delete(answer);
    acknowledged.settled = true;
    this.change();
  }

  private record(signal: ConsumerSignal): ConsumerSignal {
    this.signals.push(signal);
    this.change();
    return signal;
  }

  private change(): void {
    this.changes++;
    this.changed.notify();
  }
}
