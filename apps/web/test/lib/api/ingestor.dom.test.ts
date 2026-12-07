import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearTokenProvider, setTokenProvider } from '@/lib/auth/token-provider';
import { uploadWallpaper, uploadWallpaperWithDetails } from '@/lib/api/ingestor';
import { drivenAdapterUnitTests } from '../../helpers/tags';

// Mock fetch globally
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

function createMockFile(name = 'test.jpg'): File {
  return new File(['test'], name, { type: 'image/jpeg' });
}

function createSuccessResponse(status: 'processing' | 'already_uploaded' = 'processing') {
  return {
    wallpaperId: 'wlpr_123',
    userId: 'user_1',
    uploadState: status === 'already_uploaded' ? 'completed' : 'processing',
    status,
    fileType: 'image',
    mimeType: 'image/jpeg',
    fileSizeBytes: 1024,
    width: 1920,
    height: 1080,
    aspectRatio: 1.78,
    uploadedAt: new Date().toISOString(),
  };
}

describe('uploadWallpaperWithDetails', drivenAdapterUnitTests, () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns success result for 200 with status: processing', async () => {
    const responseData = createSuccessResponse('processing');
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve(responseData),
      headers: new Headers(),
    });

    const result = await uploadWallpaperWithDetails(createMockFile(), 'user_1');

    expect(result.success).toBe(true);
    expect(result.isDuplicate).toBe(false);
    expect(result.response).toBeDefined();
    expect(result.response?.wallpaperId).toBe('wlpr_123');
    expect(result.error).toBeUndefined();
  });

  it('returns duplicate result for 200 with status: already_uploaded', async () => {
    const responseData = createSuccessResponse('already_uploaded');
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve(responseData),
      headers: new Headers(),
    });

    const result = await uploadWallpaperWithDetails(createMockFile(), 'user_1');

    expect(result.success).toBe(true);
    expect(result.isDuplicate).toBe(true);
    expect(result.response).toBeDefined();
    expect(result.error).toBeUndefined();
  });

  it('returns rate_limit error for 429 with retryAfter from header', async () => {
    const headers = new Headers();
    headers.set('Retry-After', '60');

    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 429,
      json: () => Promise.resolve({ detail: 'Rate limit exceeded' }),
      headers,
    });

    const result = await uploadWallpaperWithDetails(createMockFile(), 'user_1');

    expect(result.success).toBe(false);
    expect(result.error?.type).toBe('rate_limit');
    expect(result.error?.retryAfter).toBe(60);
    expect(result.error?.message).toContain('Rate limit');
  });

  it('returns rate_limit error with default retryAfter when header missing', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 429,
      json: () => Promise.resolve({ detail: 'Too many requests' }),
      headers: new Headers(),
    });

    const result = await uploadWallpaperWithDetails(createMockFile(), 'user_1');

    expect(result.success).toBe(false);
    expect(result.error?.type).toBe('rate_limit');
    expect(result.error?.retryAfter).toBe(60); // default value
  });

  it('returns validation error for 400', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: () =>
        Promise.resolve({ detail: 'Image dimensions 10001x10000 exceed the 100MP limit.' }),
      headers: new Headers(),
    });

    const result = await uploadWallpaperWithDetails(createMockFile(), 'user_1');

    expect(result.success).toBe(false);
    expect(result.error?.type).toBe('validation');
    expect(result.error?.message).toBe('Image dimensions 10001x10000 exceed the 100MP limit.');
    expect(result.error?.retryAfter).toBeUndefined();
  });

  it('returns validation error for 413 (file too large)', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 413,
      json: () => Promise.resolve({ detail: 'File too large' }),
      headers: new Headers(),
    });

    const result = await uploadWallpaperWithDetails(createMockFile(), 'user_1');

    expect(result.success).toBe(false);
    expect(result.error?.type).toBe('validation');
    expect(result.error?.message).toContain('File too large');
  });

  it('returns server error for 500', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: () => Promise.resolve({ detail: 'Internal server error' }),
      headers: new Headers(),
    });

    const result = await uploadWallpaperWithDetails(createMockFile(), 'user_1');

    expect(result.success).toBe(false);
    expect(result.error?.type).toBe('server');
    expect(result.error?.message).toContain('Internal server error');
  });

  it('returns network error on fetch failure', async () => {
    mockFetch.mockRejectedValueOnce(new Error('Network error'));

    const result = await uploadWallpaperWithDetails(createMockFile(), 'user_1');

    expect(result.success).toBe(false);
    expect(result.error?.type).toBe('network');
    expect(result.error?.message).toContain('Network error');
  });

  it('handles JSON parse error gracefully', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: () => Promise.reject(new Error('Invalid JSON')),
      headers: new Headers(),
    });

    const result = await uploadWallpaperWithDetails(createMockFile(), 'user_1');

    expect(result.success).toBe(false);
    expect(result.error?.type).toBe('server');
  });

  it('sends userId in FormData', async () => {
    const responseData = createSuccessResponse('processing');
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve(responseData),
      headers: new Headers(),
    });

    await uploadWallpaperWithDetails(createMockFile(), 'demo_user_42');

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = init.body as FormData;
    expect(body.get('userId')).toBe('demo_user_42');
  });

  it('uses same-origin ingestor URL from generated web config', async () => {
    const responseData = createSuccessResponse('processing');
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve(responseData),
      headers: new Headers(),
    });

    await uploadWallpaperWithDetails(createMockFile(), 'user_1');

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/ingestor/upload');
  });

  describe('auth headers', () => {
    afterEach(() => {
      clearTokenProvider();
    });

    it('includes Authorization header when token is available', async () => {
      setTokenProvider(async () => 'test-jwt-token');

      const responseData = createSuccessResponse('processing');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve(responseData),
        headers: new Headers(),
      });

      await uploadWallpaperWithDetails(createMockFile(), 'user_1');

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const fetchOptions = mockFetch.mock.calls[0][1] as RequestInit;
      expect(fetchOptions.headers).toHaveProperty('Authorization', 'Bearer test-jwt-token');
    });

    it('does not include Authorization header when no token provider is set', async () => {
      clearTokenProvider();

      const responseData = createSuccessResponse('processing');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve(responseData),
        headers: new Headers(),
      });

      await uploadWallpaperWithDetails(createMockFile(), 'user_1');

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const fetchOptions = mockFetch.mock.calls[0][1] as RequestInit;
      expect(fetchOptions.headers).not.toHaveProperty('Authorization');
    });

    it('does not include Authorization header when token provider returns null', async () => {
      setTokenProvider(async () => null);

      const responseData = createSuccessResponse('processing');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve(responseData),
        headers: new Headers(),
      });

      await uploadWallpaperWithDetails(createMockFile(), 'user_1');

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const fetchOptions = mockFetch.mock.calls[0][1] as RequestInit;
      expect(fetchOptions.headers).not.toHaveProperty('Authorization');
    });

    it('uses refreshed token on subsequent requests', async () => {
      let callCount = 0;
      setTokenProvider(async () => {
        callCount++;
        return callCount === 1 ? 'first-token' : 'second-token';
      });

      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve(createSuccessResponse('processing')),
        headers: new Headers(),
      });
      await uploadWallpaperWithDetails(createMockFile(), 'user_1');
      const options1 = mockFetch.mock.calls[0][1] as RequestInit;
      expect(options1.headers).toHaveProperty('Authorization', 'Bearer first-token');

      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve(createSuccessResponse('processing')),
        headers: new Headers(),
      });
      await uploadWallpaperWithDetails(createMockFile(), 'user_1');
      const options2 = mockFetch.mock.calls[1][1] as RequestInit;
      expect(options2.headers).toHaveProperty('Authorization', 'Bearer second-token');
    });
  });
});

describe('uploadWallpaper', drivenAdapterUnitTests, () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns UploadResponse on success', async () => {
    const responseData = createSuccessResponse('processing');
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve(responseData),
      headers: new Headers(),
    });

    const result = await uploadWallpaper(createMockFile(), 'user_1');

    expect(result.wallpaperId).toBe('wlpr_123');
    expect(result.userId).toBe('user_1');
    expect(result.uploadState).toBe('processing');
  });

  it('throws on server error', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: () => Promise.resolve({ detail: 'Internal server error' }),
      headers: new Headers(),
    });

    await expect(uploadWallpaper(createMockFile(), 'user_1')).rejects.toThrow(
      'Internal server error'
    );
  });

  it('sends userId in FormData', async () => {
    const responseData = createSuccessResponse('processing');
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve(responseData),
      headers: new Headers(),
    });

    await uploadWallpaper(createMockFile(), 'demo_user_42');

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = init.body as FormData;
    expect(body.get('userId')).toBe('demo_user_42');
  });

  describe('auth headers', () => {
    afterEach(() => {
      clearTokenProvider();
    });

    it('includes Authorization header when token is available', async () => {
      setTokenProvider(async () => 'test-jwt-token');

      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve(createSuccessResponse('processing')),
        headers: new Headers(),
      });

      await uploadWallpaper(createMockFile(), 'user_1');

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const fetchOptions = mockFetch.mock.calls[0][1] as RequestInit;
      expect(fetchOptions.headers).toHaveProperty('Authorization', 'Bearer test-jwt-token');
    });

    it('does not include Authorization header when no token provider is set', async () => {
      clearTokenProvider();

      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve(createSuccessResponse('processing')),
        headers: new Headers(),
      });

      await uploadWallpaper(createMockFile(), 'user_1');

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const fetchOptions = mockFetch.mock.calls[0][1] as RequestInit;
      expect(fetchOptions.headers).not.toHaveProperty('Authorization');
    });

    it('does not include Authorization header when token provider returns null', async () => {
      setTokenProvider(async () => null);

      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve(createSuccessResponse('processing')),
        headers: new Headers(),
      });

      await uploadWallpaper(createMockFile(), 'user_1');

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const fetchOptions = mockFetch.mock.calls[0][1] as RequestInit;
      expect(fetchOptions.headers).not.toHaveProperty('Authorization');
    });

    it('uses refreshed token on subsequent requests', async () => {
      let callCount = 0;
      setTokenProvider(async () => {
        callCount++;
        return callCount === 1 ? 'first-token' : 'second-token';
      });

      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve(createSuccessResponse('processing')),
        headers: new Headers(),
      });
      await uploadWallpaper(createMockFile(), 'user_1');
      const options1 = mockFetch.mock.calls[0][1] as RequestInit;
      expect(options1.headers).toHaveProperty('Authorization', 'Bearer first-token');

      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve(createSuccessResponse('processing')),
        headers: new Headers(),
      });
      await uploadWallpaper(createMockFile(), 'user_1');
      const options2 = mockFetch.mock.calls[1][1] as RequestInit;
      expect(options2.headers).toHaveProperty('Authorization', 'Bearer second-token');
    });
  });
});
