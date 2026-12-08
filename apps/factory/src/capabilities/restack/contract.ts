export interface Resolution {
  readonly phase?: 'resolving' | 'reviewing' | 'manual-recovery' | 'awaiting-answer';
  readonly classification?: 'SIMPLE' | 'COMPLEX';
  readonly commit?: string;
  readonly progress: string;
  /** Observation of the expected recovery worker; omitted when none is required. */
  readonly bindingAvailable?: boolean;
  readonly active?: boolean;
  readonly threadId?: string;
  readonly question?: string;
  readonly questionStartedAt?: number;
  readonly questionId?: string;
}
