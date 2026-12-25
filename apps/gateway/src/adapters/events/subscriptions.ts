export interface Subscription {
  readonly stream: 'WALLPAPER' | 'ASSET' | 'PROFILE';
  readonly subject: string;
  readonly durable: string;
  /** Deliveries that one instance handles at the same time. */
  readonly concurrency: number;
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
      // Color banks are written one at a time; the second delivery only avoids fetch gaps.
      concurrency: 2,
    },
    {
      stream: 'WALLPAPER',
      subject: 'wallpaper.deleted',
      durable: versioned('gateway-wallpaper-deleted', projectionVersion),
      concurrency: 1,
    },
    {
      stream: 'WALLPAPER',
      subject: 'wallpaper.published',
      durable: versioned('gateway-wallpaper-published', projectionVersion),
      // A publication can wait for a color bank after its Wallpaper became visible.
      concurrency: 64,
    },
    {
      stream: 'ASSET',
      subject: 'asset.capabilities',
      durable: versioned('gateway-asset-capabilities', projectionVersion),
      concurrency: 64,
    },
    {
      stream: 'PROFILE',
      subject: 'profile.>',
      durable: versioned('gateway-profiles', projectionVersion),
      concurrency: 1,
    },
  ];
}
