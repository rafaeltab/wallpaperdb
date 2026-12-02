import {
  requiredPermissions,
  type PermissionObservations,
  type PermissionReport,
} from './contract.js';

export function assessPermissions(observations: PermissionObservations): PermissionReport {
  const checks = requiredPermissions.map((permission) => ({
    permission,
    state: observations[permission] ?? 'unverified',
  }));
  return { automationBlocked: checks.some((check) => check.state === 'missing'), checks };
}

export const permissionBlockedMessage = 'Automation blocked by missing permissions. See Settings.';
