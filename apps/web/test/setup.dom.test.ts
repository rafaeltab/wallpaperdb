import { expect, it } from 'vitest';
import { functionalDetailTests } from './helpers/tags';

it('matches rejected error messages', functionalDetailTests, async () => {
  await expect(Promise.reject(new Error('Network error'))).rejects.toThrow('Network error');
});

it('accepts asymmetric matchers for accessible names', functionalDetailTests, () => {
  const button = document.createElement('button');
  button.setAttribute('aria-label', 'Upload wallpaper');
  expect(button).toHaveAccessibleName({
    asymmetricMatch: (value: unknown) => typeof value === 'string' && value.includes('wallpaper'),
  });
});
