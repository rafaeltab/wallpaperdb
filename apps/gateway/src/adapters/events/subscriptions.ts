export interface Subscription {
  readonly stream: 'WALLPAPER' | 'ASSET' | 'PROFILE';
  readonly subject: string;
  readonly durable: string;
}

/** Deployments running side by side each need their own consumers to receive every event. */
function versioned(name: string, projectionVersion: number): string {
  return `${name}-v${projectionVersion}`;
}

export function subscriptions(projectionVersion: number): readonly Subscription[] {
  return [
    {
      stream: 'WALLPAPER',
      subject: 'wallpaper.colors.extracted',
      durable: 'gateway-wallpaper-colors-extracted',
    },
    {
      stream: 'WALLPAPER',
      subject: 'wallpaper.published',
      durable: 'gateway-wallpaper-published',
    },
    {
      stream: 'ASSET',
      subject: 'asset.capabilities',
      durable: 'gateway-asset-capabilities',
    },
    {
      stream: 'PROFILE',
      subject: 'profile.>',
      durable: versioned('gateway-profiles', projectionVersion),
    },
  ];
}
