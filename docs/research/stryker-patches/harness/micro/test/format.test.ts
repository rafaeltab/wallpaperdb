import { describe, expect, it } from 'vitest';
import { formatDollars } from '../src/format.js';

describe('format', { tags: ['scope/capability'] }, () => {
  describe('dollars', () => {
    it('formats with a currency sign', () => {
      expect(formatDollars(1234.5)).toBe('$1,234.50');
    });
  });
});
