import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { uiCompositionTests } from '../helpers/tags';
import { renderBrowse } from '../helpers/browse';

const everything =
  '/?profileId=user_Ada&format=avif&range=hdr&motion=animated&transparency=transparent' +
  '&aspectRatio=16-9&color=%23FF0000&after=old_cursor';
const everyFilter = {
  profileId: 'user_Ada',
  format: 'avif',
  range: 'hdr',
  motion: 'animated',
  transparency: 'transparent',
  aspectRatio: '16-9',
  color: '#FF0000',
};

/** Answers every search with no Wallpapers and records its variables. */
function emptyCatalogue() {
  const searches: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body));
      if (request.operationName === 'SearchWallpapers') searches.push(request.variables);
      const pageInfo = { hasNextPage: false, hasPreviousPage: false, endCursor: null };
      return new Response(
        JSON.stringify({ data: { profile: null, searchWallpapers: { edges: [], pageInfo } } }),
        { headers: { 'content-type': 'application/json' } }
      );
    })
  );
  return searches;
}
const group = (name: string) => within(screen.getByRole('group', { name }));

describe('Rendition filters', uiCompositionTests, () => {
  afterEach(() => vi.unstubAllGlobals());

  it('combines one choice of each kind into one search and one address', async () => {
    const searches = emptyCatalogue();
    const user = userEvent.setup();
    const { router, close } = renderBrowse('/?after=old_cursor');
    try {
      await user.click(await screen.findByRole('button', { name: 'Toggle filters' }));
      for (const [kind, choice] of [
        ['Format', 'AVIF'],
        ['Dynamic range', 'HDR'],
        ['Motion', 'Animated'],
        ['Transparency', 'Transparent'],
      ]) {
        expect(group(kind).getByRole('button', { name: 'Any', pressed: true })).toBeVisible();
        await user.click(group(kind).getByRole('button', { name: choice }));
        await waitFor(() =>
          expect(group(kind).getByRole('button', { name: choice, pressed: true })).toBeVisible()
        );
      }
      expect(router.state.location.search).toEqual({
        format: 'avif',
        range: 'hdr',
        motion: 'animated',
        transparency: 'transparent',
      });
      await waitFor(() =>
        expect(searches.at(-1)).toEqual({
          first: 20,
          after: null,
          filter: {
            rendition: {
              format: 'AVIF',
              range: 'HDR',
              motion: 'ANIMATED',
              transparency: 'TRANSPARENT',
            },
          },
        })
      );
    } finally {
      close();
    }
  });

  it.each([
    ['Format', 'format'],
    ['Dynamic range', 'range'],
    ['Motion', 'motion'],
    ['Transparency', 'transparency'],
    ['Aspect ratio', 'aspectRatio'],
  ] as const)('clears only %s', async (name, key) => {
    emptyCatalogue();
    const user = userEvent.setup();
    const { router, close } = renderBrowse(everything);
    try {
      await user.click(await screen.findByRole('button', { name: 'Toggle filters' }));
      await user.click(group(name).getByRole('button', { name: 'Any' }));
      const { [key]: _cleared, ...others } = everyFilter;
      await waitFor(() => expect(router.state.location.search).toEqual(others));
    } finally {
      close();
    }
  });

  it('keeps the selection of an empty result until everything is cleared', async () => {
    const searches = emptyCatalogue();
    const user = userEvent.setup();
    const { router, close } = renderBrowse(everything);
    try {
      expect(await screen.findByText('Dynamic range: HDR')).toBeVisible();
      for (const label of [
        'Format: AVIF',
        'Motion: Animated',
        'Transparency: Transparent',
        'Aspect ratio: 16:9',
        'Color: #FF0000',
      ])
        expect(screen.getByText(label)).toBeVisible();
      expect(router.state.location.search).toMatchObject(everyFilter);
      await user.click(screen.getByRole('button', { name: 'Clear all filters' }));
      await waitFor(() => expect(router.state.location.search).toEqual({}));
      await waitFor(() => expect(searches.at(-1)).toEqual({ first: 20, after: null }));
      expect(screen.queryByRole('button', { name: 'Clear all filters' })).not.toBeInTheDocument();
      expect(screen.queryByText('Format: AVIF')).not.toBeInTheDocument();
      await act(async () => router.history.back());
      expect(await screen.findByText('Format: AVIF')).toBeVisible();
    } finally {
      close();
    }
  });

  it('takes an unrelated address parameter for no filter', async () => {
    emptyCatalogue();
    const user = userEvent.setup();
    const { close } = renderBrowse('/?utm_source=newsletter');
    try {
      await user.click(await screen.findByRole('button', { name: 'Toggle filters' }));
      expect(group('Format').getByRole('button', { name: 'Any', pressed: true })).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Clear all filters' })).not.toBeInTheDocument();
      expect(screen.queryByText('No wallpapers match these filters.')).not.toBeInTheDocument();
    } finally {
      close();
    }
  });
});
