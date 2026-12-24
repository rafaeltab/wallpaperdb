import type { CommandContext } from '../../lifecycle/index.js';
export type AnalysisPurpose = 'wallpaper-colors';
/** The immutable Source an Asset accepted first, offered to one analysis. Its identity is the
 * stable deduplication key of that acceptance; no later Source change produces another. */
export interface AcceptedAnalysisInput {
  readonly analysisInputId: string;
  readonly sourceId: string;
  readonly purpose: AnalysisPurpose;
  readonly context: CommandContext;
}
