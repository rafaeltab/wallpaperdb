let tokenProvider: (() => Promise<string | null>) | null = null;

export function setTokenProvider(provider: () => Promise<string | null>) {
  tokenProvider = provider;
}

export function clearTokenProvider() {
  tokenProvider = null;
}

export async function getAuthToken(): Promise<string | null> {
  if (!tokenProvider) return null;
  return tokenProvider();
}

export const authTokenDependencies = { getAuthToken };
