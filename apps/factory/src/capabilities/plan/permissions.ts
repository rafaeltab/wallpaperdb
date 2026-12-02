import { Context } from 'effect';

const requiredPermissions = [
  'issues-read',
  'issues-write',
  'pull-requests-read',
  'pull-requests-write',
  'project-read',
  'project-write',
  'git-fetch',
  'git-push',
] as const;

export type RequiredPermission = (typeof requiredPermissions)[number];
export type PermissionState = 'granted' | 'missing' | 'unverified';
export type PermissionObservations = Readonly<Partial<Record<RequiredPermission, PermissionState>>>;

export interface PermissionReport {
  readonly automationBlocked: boolean;
  readonly checks: readonly {
    readonly permission: RequiredPermission;
    readonly state: PermissionState;
  }[];
}

export const StartupPermissions = Context.Service<PermissionReport>(
  'wallpaperdb.factory.StartupPermissions'
);

export function assessPermissions(observations: PermissionObservations): PermissionReport {
  const checks = requiredPermissions.map((permission) => ({
    permission,
    state: observations[permission] ?? 'unverified',
  }));
  return { automationBlocked: checks.some((check) => check.state === 'missing'), checks };
}

export const permissionBlockedMessage = 'Automation blocked by missing permissions. See Settings.';
