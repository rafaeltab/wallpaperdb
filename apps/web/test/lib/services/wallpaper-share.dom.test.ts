import { env } from '#src/env.js';
import { wallpaperShareDependencies } from '#src/features/wallpaper-details/adapters/share.js';
import { notificationsDependencies } from '#src/dependencies/notifications.js';
import { replaceDependencies } from '../../replace-dependencies.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock sonner
replaceDependencies(notificationsDependencies, {
	toast: {
		success: vi.fn(),
		error: vi.fn(),
	},
});

function buildExpectedUrl(origin: string, wallpaperId: string): string {
	const basePath = env.VITE_BASE_PATH || '';
	return `${origin}${basePath}/wallpapers/${wallpaperId}`;
}

describe('wallpaper-share service', () => {
	const mockWallpaperId = 'wlpr_test123';
	const mockOrigin = 'https://example.com';
	const expectedUrl = buildExpectedUrl(mockOrigin, mockWallpaperId);

	beforeEach(() => {
		// Reset mocks
		vi.clearAllMocks();

		// Mock window.location.origin using vi.stubGlobal
		vi.stubGlobal('location', { origin: mockOrigin });
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	describe('Native Share API', () => {
		it('uses native share when navigator.share is available', async () => {
			const mockShare = vi.fn().mockResolvedValue(undefined);
			Object.defineProperty(navigator, 'share', {
				value: mockShare,
				writable: true,
				configurable: true,
			});

			await wallpaperShareDependencies.shareWallpaper(mockWallpaperId);

			expect(mockShare).toHaveBeenCalledWith({
				title: 'Wallpaper',
				text: 'Check out this wallpaper',
				url: expectedUrl,
			});
		});

		it('returns the native share outcome without UI feedback', async () => {
			const mockShare = vi.fn().mockResolvedValue(undefined);
			Object.defineProperty(navigator, 'share', {
				value: mockShare,
				writable: true,
				configurable: true,
			});

			await expect(wallpaperShareDependencies.shareWallpaper(mockWallpaperId)).resolves.toBe('shared');

			expect(notificationsDependencies.toast.success).not.toHaveBeenCalled();
			expect(notificationsDependencies.toast.error).not.toHaveBeenCalled();
		});

		it('falls back to clipboard when native share is cancelled', async () => {
			const mockShare = vi.fn().mockRejectedValue(new Error('User cancelled'));
			const mockWriteText = vi.fn().mockResolvedValue(undefined);

			Object.defineProperty(navigator, 'share', {
				value: mockShare,
				writable: true,
				configurable: true,
			});

			Object.defineProperty(navigator, 'clipboard', {
				value: { writeText: mockWriteText },
				writable: true,
				configurable: true,
			});

			await expect(wallpaperShareDependencies.shareWallpaper(mockWallpaperId)).resolves.toBe('copied');

			expect(mockWriteText).toHaveBeenCalledWith(expectedUrl);
			expect(notificationsDependencies.toast.success).not.toHaveBeenCalled();
		});

		it('falls back to clipboard when native share fails', async () => {
			const mockShare = vi.fn().mockRejectedValue(new Error('Share failed'));
			const mockWriteText = vi.fn().mockResolvedValue(undefined);

			Object.defineProperty(navigator, 'share', {
				value: mockShare,
				writable: true,
				configurable: true,
			});

			Object.defineProperty(navigator, 'clipboard', {
				value: { writeText: mockWriteText },
				writable: true,
				configurable: true,
			});

			await wallpaperShareDependencies.shareWallpaper(mockWallpaperId);

			expect(mockWriteText).toHaveBeenCalledWith(expectedUrl);
		});
	});

	describe('Clipboard Fallback', () => {
		beforeEach(() => {
			// Remove native share
			Object.defineProperty(navigator, 'share', {
				value: undefined,
				writable: true,
				configurable: true,
			});
		});

		it('copies to clipboard when native share unavailable', async () => {
			const mockWriteText = vi.fn().mockResolvedValue(undefined);
			Object.defineProperty(navigator, 'clipboard', {
				value: { writeText: mockWriteText },
				writable: true,
				configurable: true,
			});

			await wallpaperShareDependencies.shareWallpaper(mockWallpaperId);

			expect(mockWriteText).toHaveBeenCalledWith(expectedUrl);
		});

		it('returns copied on successful clipboard copy', async () => {
			const mockWriteText = vi.fn().mockResolvedValue(undefined);
			Object.defineProperty(navigator, 'clipboard', {
				value: { writeText: mockWriteText },
				writable: true,
				configurable: true,
			});

			await expect(wallpaperShareDependencies.shareWallpaper(mockWallpaperId)).resolves.toBe('copied');

			expect(notificationsDependencies.toast.success).not.toHaveBeenCalled();
		});

		it('returns failed on clipboard failure', async () => {
			const mockWriteText = vi.fn().mockRejectedValue(new Error('Clipboard denied'));
			Object.defineProperty(navigator, 'clipboard', {
				value: { writeText: mockWriteText },
				writable: true,
				configurable: true,
			});

			await expect(wallpaperShareDependencies.shareWallpaper(mockWallpaperId)).resolves.toBe('failed');

			expect(notificationsDependencies.toast.error).not.toHaveBeenCalled();
		});

		it('handles clipboard not available', async () => {
			Object.defineProperty(navigator, 'clipboard', {
				value: undefined,
				writable: true,
				configurable: true,
			});

			await expect(wallpaperShareDependencies.shareWallpaper(mockWallpaperId)).resolves.toBe('failed');

			expect(notificationsDependencies.toast.error).not.toHaveBeenCalled();
		});
	});

	describe('URL Generation', () => {
		beforeEach(() => {
			const mockWriteText = vi.fn().mockResolvedValue(undefined);
			Object.defineProperty(navigator, 'clipboard', {
				value: { writeText: mockWriteText },
				writable: true,
				configurable: true,
			});
			Object.defineProperty(navigator, 'share', {
				value: undefined,
				writable: true,
				configurable: true,
			});
		});

		it('generates correct URL format', async () => {
			const mockWriteText = vi.fn().mockResolvedValue(undefined);
			Object.defineProperty(navigator, 'clipboard', {
				value: { writeText: mockWriteText },
				writable: true,
				configurable: true,
			});

			await wallpaperShareDependencies.shareWallpaper('wlpr_abc123');

			expect(mockWriteText).toHaveBeenCalledWith(
				buildExpectedUrl('https://example.com', 'wlpr_abc123'),
			);
		});

		it('uses current origin', async () => {
			vi.stubGlobal('location', { origin: 'https://wallpaperdb.com' });

			const mockWriteText = vi.fn().mockResolvedValue(undefined);
			Object.defineProperty(navigator, 'clipboard', {
				value: { writeText: mockWriteText },
				writable: true,
				configurable: true,
			});

			await wallpaperShareDependencies.shareWallpaper('wlpr_test');

			expect(mockWriteText).toHaveBeenCalledWith(
				buildExpectedUrl('https://wallpaperdb.com', 'wlpr_test'),
			);
		});

		it('works with different wallpaper IDs', async () => {
			const mockWriteText = vi.fn().mockResolvedValue(undefined);
			Object.defineProperty(navigator, 'clipboard', {
				value: { writeText: mockWriteText },
				writable: true,
				configurable: true,
			});

			await wallpaperShareDependencies.shareWallpaper('wlpr_01JFABC123');

			expect(mockWriteText).toHaveBeenCalledWith(
				buildExpectedUrl('https://example.com', 'wlpr_01JFABC123'),
			);
		});

		it('includes VITE_BASE_PATH in URL when set', async () => {
			const mockWriteText = vi.fn().mockResolvedValue(undefined);
			Object.defineProperty(navigator, 'clipboard', {
				value: { writeText: mockWriteText },
				writable: true,
				configurable: true,
			});

			await wallpaperShareDependencies.shareWallpaper('wlpr_test');

			expect(mockWriteText).toHaveBeenCalledWith(
				expect.stringContaining('/wallpapers/wlpr_test'),
			);

			const calledUrl = mockWriteText.mock.calls[0][0] as string;
			const basePath = env.VITE_BASE_PATH || '';
			if (basePath) {
				expect(calledUrl).toContain(basePath);
			}
		});
	});
});
