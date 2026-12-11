import type {
  MaterializedRendition,
  QualifiedPathKind,
  RenditionAlpha,
  RenditionAlphaOperation,
  RenditionFormat,
  RenditionFraming,
  RenditionGamut,
  RenditionGamutOperation,
  RenditionMotion,
  RenditionRange,
  RenditionRequest,
  SourceDepth,
  SourceFacts,
} from './contract.js';

export interface ProcessingPlan {
  readonly deliveryRevision: string;
  readonly sourceId: string;
  readonly sourceFacts: SourceFacts;
  readonly path: QualifiedPathKind;
  readonly format: RenditionFormat;
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
  readonly framing: RenditionFraming;
  readonly contentWidth: number;
  readonly contentHeight: number;
  readonly padding?: RenditionRequest['padding'];
  readonly motion: RenditionMotion;
  readonly range: RenditionRange;
  readonly gamut: RenditionGamut;
  readonly depth: SourceDepth;
  readonly alpha: RenditionAlpha;
  readonly gamutOperation: RenditionGamutOperation;
  readonly alphaOperation: RenditionAlphaOperation;
  /** A stored input processed in place of the Source bytes. */
  readonly input?: MaterializedRendition;
}
