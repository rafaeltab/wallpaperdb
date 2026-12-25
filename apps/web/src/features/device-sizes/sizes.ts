export interface DeviceSize {
  readonly width: number;
  readonly height: number;
}

export interface DeviceSizeGroup {
  readonly device: 'Desktop' | 'Ultrawide' | 'Phone';
  readonly sizes: readonly DeviceSize[];
  /** Additional presets shown when the download panel expands. */
  readonly more: readonly DeviceSize[];
}

/** Common screen sizes in pixels, smallest first. Browsing and downloading offer the same ones. */
export const deviceSizes: readonly DeviceSizeGroup[] = [
  {
    device: 'Desktop',
    sizes: [
      { width: 1920, height: 1080 },
      { width: 2560, height: 1440 },
      { width: 3840, height: 2160 },
    ],
    more: [
      { width: 1920, height: 1200 },
      { width: 2560, height: 1600 },
      { width: 3840, height: 2400 },
      { width: 5120, height: 2880 },
    ],
  },
  {
    device: 'Ultrawide',
    sizes: [
      { width: 2560, height: 1080 },
      { width: 3440, height: 1440 },
      { width: 5120, height: 1440 },
    ],
    more: [
      { width: 3840, height: 1600 },
      { width: 5120, height: 2160 },
    ],
  },
  {
    device: 'Phone',
    sizes: [
      { width: 1080, height: 1920 },
      { width: 1080, height: 2400 },
      { width: 1440, height: 3200 },
    ],
    more: [
      { width: 1170, height: 2532 },
      { width: 1290, height: 2796 },
    ],
  },
];
