import { describe, expect, it } from 'vitest';
import { capabilityTests } from '../helpers/tags';
import {
  complete,
  failed,
  rateLimited,
  setupUploadQueue,
  success,
  unavailable,
} from '../helpers/upload-queue';

/** Answers every started upload, and those that start because of an answer. */
function setup(maxActiveUploads: number) {
  const context = setupUploadQueue(maxActiveUploads);
  let answered = 0;
  async function answer(respond: (file: string) => typeof success) {
    const files: string[] = [];
    while (answered < context.uploads.length) {
      const upload = context.uploads[answered++];
      files.push(upload.file);
      await complete(upload, respond(upload.file));
    }
    return files;
  }
  return { ...context, answer };
}
const names = (count: number) => Array.from({ length: count }, (_, i) => String(i));

describe('uploading through an outage', capabilityTests, () => {
  it('keeps every file through 30 seconds by testing the service with one file at a time', async () => {
    const { queue, advance, answer } = setup(12);
    queue.addFiles(names(20));
    expect(await answer(() => unavailable)).toHaveLength(12);
    advance(2000);
    expect(await answer(() => unavailable)).toHaveLength(12);
    const tested: string[] = [];
    for (const pause of [4000, 8000, 16_000]) {
      advance(pause - 1);
      expect(await answer(() => unavailable)).toEqual([]);
      advance(1);
      if (pause < 16_000) tested.push(...(await answer(() => unavailable)));
    }
    expect(tested).toEqual(['12', '13']);
    expect(queue.getSnapshot().counts).toMatchObject({ failed: 0, pending: 19, uploading: 1 });
    expect(await answer(() => success)).toHaveLength(20);
    expect(queue.getSnapshot().counts).toMatchObject({ success: 20 });
  });

  it('stops retrying after 46 seconds and lets the user retry every file', async () => {
    const { queue, uploads, advance, answer, timers } = setup(12);
    queue.addFiles(names(200));
    await answer(() => unavailable);
    for (const pause of [2000, 4000, 8000, 16_000, 16_000]) {
      expect(queue.getSnapshot().counts.failed).toBe(0);
      advance(pause);
      await answer(() => unavailable);
    }
    expect(queue.getSnapshot()).toMatchObject({
      counts: { failed: 200 },
      state: { isPaused: false, pausedUntil: null, isProcessing: false },
    });
    expect(queue.getSnapshot().state.files[199].error).toEqual(unavailable.error);
    expect(timers.size).toBe(0);
    expect(uploads.length).toBeLessThan(30);
    queue.retryFailed();
    await answer(() => success);
    expect(queue.getSnapshot().counts).toMatchObject({ success: 200 });
  });

  it('fails only the file that makes the service unavailable', async () => {
    const { queue, advance, answer } = setup(3);
    queue.addFiles(names(10));
    const respond = (file: string) => (file === '0' ? unavailable : success);
    for (let i = 0; i < 6; i++) {
      await answer(respond);
      advance(16_000);
    }
    expect(queue.getSnapshot().counts).toMatchObject({ success: 9, failed: 1 });
    expect(queue.getSnapshot().state.files[0].status).toBe('failed');
  });

  it('limits the retries of a file whose failures never start the pause', async () => {
    const { queue, uploads, advance } = setup(2);
    queue.addFiles(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    let answered = 0;
    let attempts = 0;
    while (queue.getSnapshot().counts.failed === 0) {
      const round = uploads.slice(answered);
      answered = uploads.length;
      attempts++;
      for (const upload of round) if (upload.file !== 'a') await complete(upload, rateLimited);
      for (const upload of round) if (upload.file === 'a') await complete(upload, unavailable);
      advance(16_000);
      if (attempts > 20) break;
    }
    expect(queue.getSnapshot().counts.failed).toBeGreaterThan(0);
    expect(attempts).toBeLessThanOrEqual(6);
  });

  it('sends the other files when the first ones fail one by one, long after each other', async () => {
    const { queue, uploads, advance } = setup(12);
    const isBad = (file: string) => Number(file) < 12;
    queue.addFiles(names(62));
    // Images are sent in turn, so uploads that started together can fail minutes apart.
    for (let next = 0; next < uploads.length && next < 300; next++) {
      const good = !isBad(uploads[next].file);
      await complete(uploads[next], good ? success : unavailable);
      if (!good) advance(20_000);
    }
    expect(queue.getSnapshot().counts).toMatchObject({ success: 50, failed: 12 });
  });

  it('tests the service again while an upload from before the outage still hangs', async () => {
    const { queue, uploads, advance } = setup(2);
    queue.addFiles(['a', 'hanging', 'b']);
    await complete(uploads[0], unavailable);
    advance(2000);
    await complete(uploads[2], unavailable);
    advance(4000);
    expect(uploads.map(({ file }) => file)).toEqual(['a', 'hanging', 'a', 'b']);
  });

  it('keeps the reason of a file that restarted without a pause and then failed for good', async () => {
    const { queue, uploads, advance } = setup(2);
    queue.addFiles(['a', 'b', 'c']);
    await complete(uploads[0], unavailable);
    advance(2000);
    await complete(uploads[1], unavailable);
    expect(uploads[3].file).toBe('b');
    expect(queue.getSnapshot().state.files[1].error).toBeUndefined();
    await complete(uploads[3], failed);
    await complete(uploads[2], unavailable);
    advance(2000);
    expect(queue.getSnapshot().state.files[1]).toMatchObject({
      status: 'failed',
      error: failed.error,
    });
  });

  it('gives a resumed queue the full time to survive an outage again', async () => {
    const { queue, uploads, advance, answer } = setup(1);
    queue.addFiles(names(5));
    for (const pause of [2000, 4000, 8000, 16_000]) {
      await answer(() => unavailable);
      advance(pause);
    }
    await answer(() => unavailable);
    queue.stopQueue();
    advance(3_600_000);
    queue.resumeQueue();
    await complete(uploads[5], unavailable);
    expect(queue.getSnapshot().counts).toMatchObject({ pending: 5, failed: 0 });
  });

  it('spends no retries while the browser is offline and continues soon after', async () => {
    const { queue, network, advance, answer } = setup(12);
    network.online = false;
    queue.addFiles(names(12));
    for (let seconds = 0; seconds < 300; seconds += 2) {
      expect(await answer(() => unavailable)).toHaveLength(12);
      advance(2000);
    }
    network.online = true;
    await answer(() => success);
    expect(queue.getSnapshot().counts).toMatchObject({ success: 12, failed: 0 });
  });

  it('starts the backoff again once a service answers', async () => {
    const { queue, uploads, advance, answer } = setup(1);
    queue.addFiles(['a', 'b', 'c']);
    await answer(() => unavailable);
    advance(2000);
    await answer(() => unavailable);
    advance(4000);
    // Even a rejection shows that the service is back.
    await complete(uploads[2], failed);
    await complete(uploads[3], unavailable);
    advance(1999);
    expect(uploads).toHaveLength(4);
    advance(1);
    expect(uploads).toHaveLength(5);
  });

  it('keeps the files of a stopped queue when the last test fails', async () => {
    const { queue, uploads, advance, answer } = setup(1);
    queue.addFiles(['a', 'b']);
    for (const pause of [2000, 4000, 8000, 16_000, 16_000]) {
      await answer(() => unavailable);
      advance(pause);
    }
    queue.stopQueue();
    await complete(uploads[5], unavailable);
    expect(queue.getSnapshot()).toMatchObject({
      counts: { total: 2, pending: 2 },
      state: { isStopped: true },
    });
  });

  it('reports only the unfinished files of a cleared queue as discarded', async () => {
    const { queue, uploads, discarded } = setup(1);
    queue.addFiles(['a', 'b']);
    await complete(uploads[0]);
    queue.clearCompleted();
    queue.cancelAll();
    expect(discarded).toEqual(['b']);
  });
});
