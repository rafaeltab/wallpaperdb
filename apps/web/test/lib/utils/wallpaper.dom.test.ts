import { downloadAsset } from '@/features/wallpaper-details/adapters/download';
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { formatAspectRatio, formatDate, truncateId } from '@/lib/utils/wallpaper';
import { drivenAdapterUnitTests, functionalDetailTests } from '../../helpers/tags';

describe('wallpaper utilities', () => {
  describe('formatAspectRatio', functionalDetailTests, () => {
    it('formats common ratios to readable format (16:9)', () => {
      expect(formatAspectRatio(1.7777777777777777)).toBe('16:9');
      expect(formatAspectRatio(1.78)).toBe('16:9');
    });

    it('formats 4:3 ratio', () => {
      expect(formatAspectRatio(1.3333333333333333)).toBe('4:3');
      expect(formatAspectRatio(1.33)).toBe('4:3');
    });

    it('formats 21:9 ultrawide ratio', () => {
      expect(formatAspectRatio(21 / 9)).toBe('21:9');
      expect(formatAspectRatio(2.33)).toBe('21:9');
    });

    it('formats 1:1 square ratio', () => {
      expect(formatAspectRatio(1.0)).toBe('1:1');
      expect(formatAspectRatio(1)).toBe('1:1');
    });

    it('formats 3:2 ratio', () => {
      expect(formatAspectRatio(1.5)).toBe('3:2');
    });

    it('formats uncommon ratios as decimal', () => {
      expect(formatAspectRatio(1.85)).toBe('1.85');
      expect(formatAspectRatio(2.5)).toBe('2.50');
    });

    it('rounds to 2 decimal places', () => {
      expect(formatAspectRatio(1.234567)).toBe('1.23');
      expect(formatAspectRatio(2.789123)).toBe('2.79');
    });

    it('handles portrait ratios', () => {
      expect(formatAspectRatio(0.75)).toBe('0.75'); // 3:4
      expect(formatAspectRatio(0.5625)).toBe('0.56'); // 9:16
    });
  });

  describe('formatDate', functionalDetailTests, () => {
    it('formats ISO date to readable format', () => {
      const isoDate = '2024-01-15T10:30:00.000Z';
      const formatted = formatDate(isoDate);

      // Should include month, day, year
      expect(formatted).toMatch(/Jan|15|2024/);
    });

    it('includes time (hour:minute AM/PM)', () => {
      const isoDate = '2024-01-15T14:30:00.000Z';
      const formatted = formatDate(isoDate);

      // Should include time information
      expect(formatted).toMatch(/\d{1,2}:\d{2}/);
    });

    it('handles different months correctly', () => {
      expect(formatDate('2024-12-25T12:00:00Z')).toMatch(/Dec/);
      expect(formatDate('2024-06-15T12:00:00Z')).toMatch(/Jun/);
    });

    it('handles midnight correctly', () => {
      const formatted = formatDate('2024-01-15T00:00:00Z');
      expect(formatted).toBeTruthy();
      expect(formatted).toMatch(/12:00/); // Should show as 12:00 AM
    });

    it('handles noon correctly', () => {
      const formatted = formatDate('2024-01-15T12:00:00Z');
      expect(formatted).toBeTruthy();
      expect(formatted).toMatch(/12:00/); // Should show as 12:00 PM
    });
  });

  describe('truncateId', functionalDetailTests, () => {
    it('shows full ID if short (<= 15 chars)', () => {
      expect(truncateId('wlpr_123')).toBe('wlpr_123');
      expect(truncateId('short')).toBe('short');
      expect(truncateId('123456789012345')).toBe('123456789012345');
    });

    it('truncates long IDs with ellipsis', () => {
      const longId = 'wlpr_01234567890123456789012345';
      const truncated = truncateId(longId);

      expect(truncated).toContain('...');
      expect(truncated.length).toBeLessThan(longId.length);
    });

    it('preserves prefix for recognition', () => {
      const truncated = truncateId('wlpr_01234567890123456789012345');

      expect(truncated).toMatch(/^wlpr_/);
    });

    it('handles edge case at exactly 15 characters', () => {
      const id = '123456789012345';
      expect(truncateId(id)).toBe(id);
    });

    it('handles edge case at 16 characters (should truncate)', () => {
      const id = '1234567890123456';
      const truncated = truncateId(id);

      expect(truncated).toContain('...');
    });
  });

  describe('downloadAsset', drivenAdapterUnitTests, () => {
    let mockFetch: ReturnType<typeof vi.fn<typeof fetch>>;
    let mockCreateElement: ReturnType<typeof vi.fn<typeof document.createElement>>;
    let mockLink: {
      href: string;
      download: string;
      click: ReturnType<typeof vi.fn>;
      remove: ReturnType<typeof vi.fn>;
    };
    const asset = { url: 'https://asset.example/assets/asset_1' };

    beforeEach(() => {
      vi.spyOn(globalThis.caches, 'open').mockResolvedValue({} as unknown as Cache);

      mockFetch = vi.fn();
      globalThis.fetch = mockFetch;

      mockLink = {
        href: '',
        download: '',
        click: vi.fn(),
        remove: vi.fn(),
      };

      mockCreateElement = vi.fn((tag: string) => {
        if (tag === 'a') {
          return mockLink as unknown as HTMLElement;
        }
        return document.createElement(tag);
      });

      vi.spyOn(document, 'createElement').mockImplementation(mockCreateElement);
      vi.spyOn(document.body, 'appendChild').mockImplementation(() => mockLink as unknown as Node);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('saves what the Asset delivers now, never a stored copy', async () => {
      mockFetch.mockResolvedValueOnce(
        new Response(new Blob(['original']), {
          headers: {
            'Content-Type': 'image/png',
            'Content-Disposition': 'inline; filename="asset_1.png"',
          },
        })
      );

      await downloadAsset(asset);

      expect(mockFetch).toHaveBeenCalledExactlyOnceWith(asset.url);
      expect(caches.open).not.toHaveBeenCalled();
      expect(mockLink.download).toBe('asset_1.png');
      expect(URL.createObjectURL).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ type: 'image/png' })
      );
      expect(mockLink.click).toHaveBeenCalledOnce();
      expect(mockLink.remove).toHaveBeenCalledOnce();
    });

    it('saves nothing when the Asset is unavailable', async () => {
      mockFetch.mockResolvedValueOnce(new Response(null, { status: 503 }));

      await expect(downloadAsset(asset)).rejects.toThrow('503');
      expect(mockLink.click).not.toHaveBeenCalled();
    });
  });
});
