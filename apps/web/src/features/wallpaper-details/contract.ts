export type DetailCommand = { kind: 'toggle-panel' | 'close-panel' | 'download' | 'share' };
export interface SharePort {
  share?: (url: string) => Promise<void>;
  copy: (url: string) => Promise<void>;
}
