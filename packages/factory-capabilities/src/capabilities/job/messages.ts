// User-facing text of the Job capability.
export const dependencyCycleRecovery = 'Dependency cycle requires maintainer recovery.';
export const dependenciesRecorded =
  'Dependencies recorded; attempt abandoned for ordinary scheduling.';
export const publicationVerifiedDeliveryUnavailable =
  'Publication verified. Delivery observation unavailable.';
export const attemptCancelled = 'Attempt cancelled.';
export const handbackVerificationSuperseded =
  'Handback verification superseded; retaining admission.';
export const attemptReleased = 'Attempt released; retained for history only.';
export const providerLimitResetAt = (timestamp: string) => ` Resets at ${timestamp}.`;
export const providerLimitReached = (reset: string) =>
  `Provider usage limit reached.${reset} Held until T3 or a maintainer resumes the owning thread.`;
export const requiredChecksIncomplete = (checks: string) =>
  ` Required checks incomplete: ${checks}.`;
export const verificationRejection = (reason: string) => ` Verification: ${reason}.`;
export const responseMigrationFailed =
  'Agent response migration failed. Maintainer intervention required.';
export const reconciliationAttemptLimitReached =
  'Agent reconciliation attempt limit reached. Maintainer intervention and explicit reset required.';
export const migratingAgentResponse = 'Migrating agent response to version 1.';
export const reconciliationAttempt = (attempt: number, limit: number, detail: string) =>
  `Agent reconciliation attempt ${attempt} of ${limit}.${detail}`;
export const landingVerifiedWorkActive = 'Landing verified; managed work is active or unverified.';
export const unexpectedComparisonBase = 'Unexpected comparison base; manual recovery required.';
export const implementationFinishedWithoutReceipt =
  'Implementation finished without a validated success receipt.';
export const issueIsClosed = 'Issue is closed.';
export const issueAuthorNotTrusted = 'Issue author is not a trusted maintainer.';
export const issueMissingReadyForAgentLabel = 'Issue is not labelled ready-for-agent.';
export const issueHasExcludedLabel = (label: string) => `Issue is labelled ${label}.`;
export const projectStatusRequiredForAdmission = (status: string) =>
  `Project status must be ${status} for admission.`;
export const issueNotAuthorizedForAdmission = 'Issue is not authorized for admission.';
