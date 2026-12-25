import { useEffect, useState } from 'react';
import {
  defaultPictureHdrPolicy,
  detectPictureDisplayEnvironment,
  parsePictureHdrPolicy,
  type PictureDisplayEnvironment,
  type PictureHdrPolicy,
} from '@/features/public-profile';

const hdrDisplayQuery = '(dynamic-range: high)';
const policyOverrideKey = '__WALLPAPERDB_PICTURE_HDR_POLICY__';

function readDynamicRangeHigh(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia(hdrDisplayQuery).matches;
}

function readDisplayEnvironment(dynamicRangeHigh: boolean): PictureDisplayEnvironment {
  const userAgent = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  const maxTouchPoints = typeof navigator === 'undefined' ? 0 : navigator.maxTouchPoints;
  return detectPictureDisplayEnvironment({ userAgent, maxTouchPoints, dynamicRangeHigh });
}

/** Reads the display's HDR capability and browser/OS identity without reading screen density. */
export function usePictureDisplayEnvironment(): PictureDisplayEnvironment {
  const [dynamicRangeHigh, setDynamicRangeHigh] = useState(readDynamicRangeHigh);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia(hdrDisplayQuery);
    const update = () => setDynamicRangeHigh(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  return readDisplayEnvironment(dynamicRangeHigh);
}

/** Active HDR support policy. Production always uses the built-in policy; non-production builds
 * accept a strictly validated global test override so automated browser suites can verify both
 * the empty default policy and an accepted combination without altering production behavior. */
export function activePictureHdrPolicy(): PictureHdrPolicy {
  if (import.meta.env.PROD) return defaultPictureHdrPolicy;
  return (
    parsePictureHdrPolicy(Reflect.get(globalThis, policyOverrideKey)) ?? defaultPictureHdrPolicy
  );
}
