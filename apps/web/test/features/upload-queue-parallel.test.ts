import { describe, expect, it } from 'vitest';
import type { UploadResult } from '@/features/upload-queue';
import { capabilityTests } from '../helpers/tags';
import { complete, failed, rateLimited, setupUploadQueue as setup } from '../helpers/upload-queue';

describe('uploading several files at once', capabilityTests, () => {
  const files = (uploads: ReturnType<typeof setup>['uploads']) => uploads.map(({ file }) => file);

  it('fills every free slot in selection order and never exceeds the limit', async () => {
    const { queue, uploads } = setup(3);
    queue.addFiles(['a', 'b', 'c', 'd', 'e']);
    expect(files(uploads)).toEqual(['a', 'b', 'c']);
    expect(queue.getSnapshot().counts).toMatchObject({ uploading: 3, pending: 2 });
    await complete(uploads[1]);
    expect(files(uploads)).toEqual(['a', 'b', 'c', 'd']);
    await complete(uploads[0], failed);
    expect(files(uploads)).toEqual(['a', 'b', 'c', 'd', 'e']);
    await complete(uploads[2]);
    expect(queue.getSnapshot().state.isProcessing).toBe(true);
    await complete(uploads[3]);
    await complete(uploads[4]);
    expect(uploads).toHaveLength(5);
    expect(queue.getSnapshot().state.files.map(({ file, status }) => [file, status])).toEqual([
      ['a', 'failed'],
      ['b', 'success'],
      ['c', 'success'],
      ['d', 'success'],
      ['e', 'success'],
    ]);
    expect(queue.getSnapshot().state.isProcessing).toBe(false);
  });

  it('starts nothing during a cooldown while the other active uploads finish', async () => {
    const { queue, uploads, advance } = setup(3);
    queue.addFiles(['a', 'b', 'c', 'd']);
    await complete(uploads[0], rateLimited);
    await complete(uploads[1]);
    expect(queue.getSnapshot().state).toMatchObject({ isPaused: true, isProcessing: true });
    advance(4999);
    expect(files(uploads)).toEqual(['a', 'b', 'c']);
    advance(1);
    expect(files(uploads)).toEqual(['a', 'b', 'c', 'a', 'd']);
    expect(uploads.some(({ cancelled }) => cancelled)).toBe(false);
  });

  it('keeps the longest cooldown and retries every file that it rejected', async () => {
    const { queue, uploads, advance, timers } = setup(2);
    queue.addFiles(['a', 'b']);
    await complete(uploads[0], {
      ...rateLimited,
      error: { type: 'rate_limit', message: 'Slow down', retryAfter: 9 },
    });
    await complete(uploads[1], rateLimited);
    expect(timers.size).toBe(1);
    advance(8999);
    expect(uploads).toHaveLength(2);
    advance(1);
    expect(files(uploads)).toEqual(['a', 'b', 'a', 'b']);
  });

  it('uploads the whole batch when the service admits fewer files than are active', async () => {
    const { queue, uploads, advance } = setup(4);
    queue.addFiles(Array.from({ length: 12 }, (_, i) => String(i)));
    let answered = 0;
    // Each window admits one file and rejects every other file that starts in it.
    for (let window = 0; window < 12; window++) {
      await complete(uploads[answered++]);
      while (answered < uploads.length) await complete(uploads[answered++], rateLimited);
      advance(5000);
    }
    expect(queue.getSnapshot().counts).toMatchObject({ success: 12, failed: 0 });
  });

  it('pauses briefly and retries every file that an unavailable service interrupted', async () => {
    const { queue, uploads, advance } = setup(2);
    const unavailable: UploadResult = {
      success: false,
      isDuplicate: false,
      error: { type: 'unavailable', message: 'Failed to fetch' },
    };
    queue.addFiles(['a', 'b', 'c']);
    await complete(uploads[0], unavailable);
    await complete(uploads[1], unavailable);
    advance(1999);
    expect(files(uploads)).toEqual(['a', 'b']);
    expect(queue.getSnapshot()).toMatchObject({ progress: 0, counts: { pending: 3, failed: 0 } });
    expect(queue.getSnapshot().state.files[0].error?.message).toBe('Failed to fetch');
    advance(1);
    expect(files(uploads)).toEqual(['a', 'b', 'a', 'b']);
    expect(queue.getSnapshot().state.files[0].error).toBeUndefined();
    for (const upload of [2, 3, 4]) await complete(uploads[upload]);
    expect(queue.getSnapshot().counts).toMatchObject({ success: 3, failed: 0 });
  });

  it('cancels every active upload and ignores their late responses', async () => {
    const { queue, uploads } = setup(2);
    queue.addFiles(['a', 'b', 'c']);
    queue.cancelAll();
    expect(uploads.map(({ cancelled }) => cancelled)).toEqual([true, true]);
    const cleared = queue.getSnapshot();
    await complete(uploads[0]);
    await complete(uploads[1], rateLimited);
    expect(queue.getSnapshot()).toBe(cleared);
    expect(uploads).toHaveLength(2);
  });

  it('restarts every interrupted upload after React effect cleanup', () => {
    const { queue, uploads, deactivate } = setup(2);
    queue.addFiles(['a', 'b', 'c']);
    deactivate();
    expect(uploads.map(({ cancelled }) => cancelled)).toEqual([true, true]);
    expect(queue.getSnapshot().counts).toMatchObject({ uploading: 0, pending: 3 });
    queue.activate();
    expect(files(uploads)).toEqual(['a', 'b', 'a', 'b']);
  });

  it('returns files that have not started sending to the queue when stopped', async () => {
    const { queue, uploads } = setup(3);
    queue.addFiles(['a', 'b', 'c']);
    uploads[1].sending = false;
    uploads[2].sending = false;
    queue.stopQueue();
    expect(uploads.map(({ cancelled }) => cancelled)).toEqual([false, true, true]);
    await complete(uploads[0]);
    await complete(uploads[1], failed);
    expect(queue.getSnapshot().state.files.map(({ file, status }) => [file, status])).toEqual([
      ['a', 'success'],
      ['b', 'pending'],
      ['c', 'pending'],
    ]);
    expect(queue.getSnapshot().state).toMatchObject({ isStopped: true, isProcessing: false });
    queue.resumeQueue();
    expect(files(uploads)).toEqual(['a', 'b', 'c', 'b', 'c']);
  });

  it('keeps a rate-limited file when the other uploads finish after a stop', async () => {
    const { queue, uploads, advance } = setup(2);
    queue.addFiles(['a', 'b']);
    await complete(uploads[0], rateLimited);
    queue.stopQueue();
    await complete(uploads[1]);
    expect(queue.getSnapshot().counts).toMatchObject({ total: 2, pending: 1, success: 1 });
    advance(5000);
    queue.resumeQueue();
    expect(files(uploads)).toEqual(['a', 'b', 'a']);
  });

  it('finishes every sending upload before clearing a stopped queue', async () => {
    const { queue, uploads } = setup(2);
    queue.addFiles(['a', 'b']);
    queue.stopQueue();
    await complete(uploads[0]);
    expect(queue.getSnapshot().counts.total).toBe(2);
    await complete(uploads[1]);
    expect(queue.getSnapshot().counts.total).toBe(0);
  });

  it('stops cleanly if a subscriber stops the queue as an upload begins', () => {
    const { queue, uploads } = setup(2);
    const unsubscribe = queue.subscribe(() => {
      if (queue.getSnapshot().counts.uploading > 0) queue.stopQueue();
    });
    queue.addFiles(['a']);
    unsubscribe();
    expect(uploads).toHaveLength(0);
    expect(queue.getSnapshot()).toMatchObject({
      counts: { total: 1, pending: 1, uploading: 0 },
      state: { isStopped: true, isProcessing: false },
    });
    queue.resumeQueue();
    expect(files(uploads)).toEqual(['a']);
  });
});
