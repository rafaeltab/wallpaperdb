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
      durable: versioned('gateway-wallpaper-colors-extracted', projectionVersion),
    },
    {
      stream: 'WALLPAPER',
      subject: 'wallpaper.deleted',
      durable: versioned('gateway-wallpaper-deleted', projectionVersion),
    },
    {
      stream: 'WALLPAPER',
      subject: 'wallpaper.published',
      durable: versioned('gateway-wallpaper-published', projectionVersion),
    },
    {
      stream: 'ASSET',
      subject: 'asset.capabilities',
      durable: versioned('gateway-asset-capabilities', projectionVersion),
    },
    {
      stream: 'PROFILE',
      subject: 'profile.>',
      durable: versioned('gateway-profiles', projectionVersion),
    },
  ];
}
