import type { AttachmentDelivery } from '../../capabilities/picture-attachments/index.js';
import { decodeConfirmation } from './translation.js';

export type ConfirmationTarget = NonNullable<Parameters<AttachmentDelivery['quarantine']>[3]>;
export function confirmationTarget(payload: string): ConfirmationTarget | undefined {
  const decoded = decodeConfirmation(new TextEncoder().encode(payload));
  if (decoded.kind === 'result') return { kind: 'intent', id: decoded.result.attachmentId };
  if (decoded.kind === 'source') return { kind: 'asset', id: decoded.confirmation.assetId };
  return undefined;
}
