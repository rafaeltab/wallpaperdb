import {
  requiredPermissions,
  type PermissionObservations,
  type PermissionReport,
} from './contract.js';
import * as messages from './messages.js';

export function assessPermissions(observations: PermissionObservations): PermissionReport {
  const checks = requiredPermissions.map((permission) => ({
    permission,
    state: observations[permission] ?? 'unverified',
  }));
  return { automationBlocked: checks.some((check) => check.state === 'missing'), checks };
}

export const permissionBlockedMessage = messages.permissionBlocked;
