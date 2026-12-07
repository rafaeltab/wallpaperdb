import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { ProfileInlineField } from '../../src/components/profile/profile-inline-field';
import { SearchBar } from '../../src/components/search-bar';
import type { Profile } from '../../src/lib/api/user';
import { componentTests } from '../helpers/tags';

afterEach(cleanup);

it('focuses search for Ctrl+K and Meta+K while leaving plain K alone', componentTests, async () => {
  render(
    <>
      <button type="button">Outside search</button>
      <SearchBar />
    </>
  );
  const outside = page.getByRole('button', { name: 'Outside search' });
  const search = page.getByRole('searchbox');
  await outside.click();
  await userEvent.keyboard('k');
  await expect.element(outside).toHaveFocus();
  await userEvent.keyboard('{Control>}k{/Control}');
  await expect.element(search).toHaveFocus();
  await outside.click();
  await userEvent.keyboard('{Meta>}k{/Meta}');
  await expect.element(search).toHaveFocus();
});

it(
  'discards an unsaved display name with Escape and returns focus to Edit',
  componentTests,
  async () => {
    const profile: Profile = {
      id: 'keyboard-profile',
      handle: 'ada',
      displayName: 'Ada Lovelace',
      biographyMarkdown: '',
      pictureAssetId: null,
      pictureUploadLimits: { maxBytes: 5242880, maxPixels: 20000000, maxDecodedBytes: 80000000 },
      version: 1,
      createdAt: '2026-07-12T12:00:00.000Z',
      updatedAt: '2026-07-12T12:00:00.000Z',
    };
    const client = new QueryClient();
    const tokenProvider = vi.fn().mockResolvedValue('token');
    render(
      <QueryClientProvider client={client}>
        <ProfileInlineField field="displayName" profile={profile} tokenProvider={tokenProvider} />
      </QueryClientProvider>
    );

    const edit = page.getByRole('button', { name: 'Edit display name' });
    await edit.click();
    const input = page.getByRole('textbox', { name: 'Display name' });
    await expect.element(input).toHaveFocus();
    await input.fill('Unsaved name');
    await userEvent.keyboard('{Escape}');

    await expect.element(edit).toHaveFocus();
    await expect.element(page.getByRole('heading', { name: 'Ada Lovelace' })).toBeVisible();
    expect(tokenProvider).not.toHaveBeenCalled();
    await edit.click();
    await expect.element(input).toHaveValue('Ada Lovelace');
  }
);
