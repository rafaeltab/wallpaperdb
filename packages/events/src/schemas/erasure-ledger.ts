import { z } from "zod";
import { OwnerValueSchema } from "./asset-commands.js";

/** The one stream that a restore depends on. It lives in a NATS account of its own. */
export const ERASURE_LEDGER_STREAM = "ERASURE_LEDGER" as const;
export const ERASURE_LEDGER_SUBJECT = "erasure.ledger.entry" as const;
/** The only inbox prefix User may subscribe to in that account. */
export const ERASURE_LEDGER_USER_INBOX = "_ERASURE_LEDGER_INBOX.user" as const;
/** A backup lives for 14 days. The rest is time to finish the replay after a restore. */
export const ERASURE_LEDGER_RETENTION_MS = 21 * 86_400_000;

/** The whole message. NATS adds the time of writing. */
export const ErasureLedgerEntrySchema = z
  .object({ profileId: OwnerValueSchema, startedAt: z.string().datetime() })
  .strict();
export type ErasureLedgerEntry = z.infer<typeof ErasureLedgerEntrySchema>;
