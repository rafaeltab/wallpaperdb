import { useCallback, useRef, useState } from 'react';
import {
  DeliveryError,
  type DeliveryProblem,
  deliveryProblem,
} from '@/features/wallpaper-delivery';
import { downloadAsset } from '@/features/wallpaper-details/adapters/download';

export type DownloadProgress =
  | { readonly phase: 'idle' | 'running' | 'saved' }
  | { readonly phase: 'failed'; readonly problem: DeliveryProblem };

const idle: DownloadProgress = { phase: 'idle' };

/** Downloads one file at a time. A running download is finished and saved even when its page has
 * closed, but then nothing is reported anymore. */
export function useDownload() {
  const [progress, setProgress] = useState<DownloadProgress>(idle);
  const running = useRef(false);

  const start = useCallback(async (url: string) => {
    if (running.current) return undefined;
    running.current = true;
    setProgress({ phase: 'running' });
    try {
      await downloadAsset({ url });
      setProgress({ phase: 'saved' });
      return undefined;
    } catch (error) {
      const problem = error instanceof DeliveryError ? error.problem : deliveryProblem();
      setProgress({ phase: 'failed', problem });
      return problem;
    } finally {
      running.current = false;
    }
  }, []);

  /** Forgets how the last download ended. */
  const reset = useCallback(() => {
    if (!running.current) setProgress(idle);
  }, []);

  return { progress, start, reset };
}

/** The pixels of this screen. They say nothing about its colors or dynamic range. */
export function currentDeviceSize() {
  const { width, height } = window.screen;
  const density = window.devicePixelRatio || 1;
  return { width: Math.round(width * density), height: Math.round(height * density) };
}
