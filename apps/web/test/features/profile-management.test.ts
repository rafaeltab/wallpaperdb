import { expect, it } from 'vitest';
import {
  classifyAliases,
  aliasChangeDialog,
  pictureSelection,
  historicalHandleAvailability,
  pictureImportPollInterval,
  shouldClearOwnerProfile,
} from '@/features/profile-management';
import { capabilityTests } from '../helpers/tags';
it('classifies aliases without showing active aliases again in history', capabilityTests, () => {
  const profile = {
    aliases: [{ handle: 'old' }, { handle: 'expiring', expiresAt: 'soon' }],
    historicalHandles: [{ handle: 'old' }, { handle: 'recent' }],
  };
  const result = classifyAliases(profile);
  expect(result.retained.map((a) => a.handle)).toEqual(['old']);
  expect(result.expiring.map((a) => a.handle)).toEqual(['expiring']);
  expect(result.historical.map((a) => a.handle)).toEqual(['recent']);
  expect(result.summary).toBe('1 retained · 1 expiring');
  expect(classifyAliases({}).summary).toBe('No previous handles');
});
it('describes each selected alias action', capabilityTests, () => {
  const command = { action: 'expire' as const, handle: 'old', expectedVersion: 3 };
  expect(aliasChangeDialog(command, 'current')).toMatchObject({
    title: 'Expire alias now?',
    button: 'Expire now',
  });
  for (const action of ['schedule', 'keep', 'reactivate'] as const)
    expect(aliasChangeDialog({ ...command, action }, 'current').description).toContain('@old');
});
it(
  'rejects unsupported pictures, permits large local sources, and handles deselection',
  capabilityTests,
  () => {
    expect(
      pictureSelection({ type: 'image/gif', size: 1 }, ['image/jpeg', 'image/png', 'image/webp'])
        .error
    ).toContain('JPEG');
    expect(
      pictureSelection({ type: 'image/png', size: 6000000 }, [
        'image/jpeg',
        'image/png',
        'image/webp',
      ]).selected
    ).not.toBeNull();
    const file = { type: 'image/webp', size: 10 };
    expect(pictureSelection(file, ['image/jpeg', 'image/png', 'image/webp'])).toEqual({
      selected: file,
      error: null,
    });
    expect(pictureSelection(undefined, ['image/jpeg', 'image/png', 'image/webp'])).toEqual({
      selected: null,
      error: null,
    });
  }
);
it('prioritizes expired history and maps unavailable reasons', capabilityTests, () => {
  expect(historicalHandleAvailability(5, 'claimed', 5)).toContain('recent history');
  expect(historicalHandleAvailability(10, 'claimed', 5)).toContain('claimed');
  expect(historicalHandleAvailability(10, 'alias-limit', 5)).toContain('limit');
  expect(historicalHandleAvailability(10, null, 5)).toBeNull();
});
it(
  'pauses import polling during writes and purges only resolved session transitions',
  capabilityTests,
  () => {
    expect(pictureImportPollInterval('pending', false)).toBe(5000);
    expect(pictureImportPollInterval('retrying', true)).toBe(false);
    expect(pictureImportPollInterval('complete', false)).toBe(false);
    expect(shouldClearOwnerProfile('a', null, false)).toBe(false);
    expect(shouldClearOwnerProfile('a', 'b', true)).toBe(true);
    expect(shouldClearOwnerProfile(null, 'a', true)).toBe(false);
    expect(shouldClearOwnerProfile('a', null, true)).toBe(true);
  }
);
