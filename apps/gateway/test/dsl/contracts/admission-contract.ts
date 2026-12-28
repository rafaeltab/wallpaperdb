import { it } from 'vitest';
import { AdmissionDriverDsl } from '../capability-dsls.js';
import type { SharedAdmissionDriverOptions } from '../drivers/admission-drivers.js';
import type { AdmissionDriver } from '../drivers/types.js';

export function admissionContract(
  acquire: (options?: SharedAdmissionDriverOptions) => Promise<AdmissionDriver>
) {
  const withAdmission = async (
    options: SharedAdmissionDriverOptions,
    run: (admission: AdmissionDriverDsl) => Promise<void>
  ) => {
    const admission = new AdmissionDriverDsl(await acquire(options));
    try {
      await run(admission);
    } finally {
      await admission.close();
    }
  };

  it('allows valid requests within the visitor budget', async () => {
    await withAdmission({ limit: 200 }, async (admission) => {
      await admission.expectValidAllowed('192.0.2.1');
    });
  });

  it('limits a visitor once valid requests exhaust a tight budget', async () => {
    await withAdmission({ limit: 10 }, async (admission) => {
      await admission.expectValidAllowed('192.0.2.2');
      await admission.expectValidRateLimited('192.0.2.2');
    });
  });

  it('limits a visitor after invalid requests exhaust the budget while isolating other visitors', async () => {
    await withAdmission({ limit: 100 }, async (admission) => {
      await admission.expectInvalidAllowed('192.0.2.10');
      await admission.expectInvalidRateLimited('192.0.2.10');
      await admission.expectInvalidAllowed('192.0.2.11');
    });
  });
}
