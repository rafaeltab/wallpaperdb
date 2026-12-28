import { expect, it } from 'vitest';
import type { SharedAdmissionDriverOptions } from '../drivers/admission-drivers.js';
import type { AdmissionDriver } from '../drivers/types.js';

export function admissionContract(
  acquire: (options?: SharedAdmissionDriverOptions) => Promise<AdmissionDriver>
) {
  const withAdmission = async (
    options: SharedAdmissionDriverOptions,
    run: (admission: AdmissionDriver) => Promise<void>
  ) => {
    const admission = await acquire(options);
    try {
      await run(admission);
    } finally {
      await admission.close();
    }
  };

  it('allows valid requests within the visitor budget', async () => {
    await withAdmission({ limit: 200 }, async (admission) => {
      expect(await admission.admitValid('192.0.2.1')).toBe('Allowed');
    });
  });

  it('limits a visitor once valid requests exhaust a tight budget', async () => {
    await withAdmission({ limit: 10 }, async (admission) => {
      expect(await admission.admitValid('192.0.2.2')).toBe('Allowed');
      expect(await admission.admitValid('192.0.2.2')).toBe('Limited');
    });
  });

  it('limits a visitor after invalid requests exhaust the budget while isolating other visitors', async () => {
    await withAdmission({ limit: 100 }, async (admission) => {
      expect(await admission.admitInvalid('192.0.2.10')).toBe('Allowed');
      expect(await admission.admitInvalid('192.0.2.10')).toBe('Limited');
      expect(await admission.admitInvalid('192.0.2.11')).toBe('Allowed');
    });
  });
}
