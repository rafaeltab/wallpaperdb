import { describe, expect, it } from 'vitest';
import type {
  PlannedRenditionJob,
  RenditionProcessorPort,
} from '../../src/capabilities/sources/index.js';

export function outputKeyContract(
  tags: { tags: string[] },
  withPort: (use: (port: RenditionProcessorPort) => void) => Promise<void>
) {
  describe('RenditionProcessor output key contract', tags, () => {
    const job: PlannedRenditionJob = {
      assetId: 'asset_contract',
      sourceId: 'source_contract',
      sourceFacts: {
        model: 'sdr-jpeg',
        mimeType: 'image/jpeg',
        width: 640,
        height: 360,
        byteLength: 1024,
        digest: 'a'.repeat(64),
        hasAlpha: false,
        orientation: 1,
      },
      path: 'sdr-resize',
      format: 'jpg',
      mimeType: 'image/jpeg',
      width: 320,
      height: 180,
      framing: 'proportional',
      contentWidth: 320,
      contentHeight: 180,
      motion: 'static',
      range: 'sdr',
      gamut: 'srgb',
      depth: { kind: 'single', bits: 8 },
      alpha: 'opaque',
      gamutOperation: 'keep',
      alphaOperation: { kind: 'keep' },
      maxOutputBytes: 1024,
    };

    it('is equal for equal jobs only', () =>
      withPort((port) => {
        const key = port.outputKey(job);
        expect(key).toMatch(/^[a-f0-9]{64}$/);
        expect(port.outputKey({ ...job })).toBe(key);
        expect(port.outputKey({ ...job, width: 319 })).not.toBe(key);
      }));

    it('is absent for animated AVIF, which never repeats', () =>
      withPort((port) => {
        const animated = { path: 'hdr-resize', format: 'avif', motion: 'animated' } as const;
        expect(port.outputKey({ ...job, ...animated })).toBeUndefined();
      }));
  });
}
