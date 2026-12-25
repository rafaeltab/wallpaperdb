import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routeTree } from '@/routeTree.gen';
import { uiCompositionTests } from '../helpers/tags';

vi.mock('@clerk/react', () => ({ useAuth: () => ({ isSignedIn: false, userId: undefined }) }));
vi.mock('@/components/user-menu', () => ({ UserMenu: () => null }));
vi.mock('@/components/theme-toggle', () => ({ ThemeToggle: () => null }));
vi.mock('@/components/upload/upload-queue-toast-manager', () => ({
  UploadQueueToastManager: () => null,
}));
vi.mock('@tanstack/router-devtools', () => ({ TanStackRouterDevtools: () => null }));

const ada = {
  id: 'user_ada',
  version: 1,
  handle: 'ada',
  displayName: 'Ada Lovelace',
  biographyMarkdown: '',
  picture: null,
  canonicalPath: '/profiles/@ada',
};

let answers: ((response: Response) => void)[];
let dispose: () => void;

function json(body: unknown, init?: ResponseInit) {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: { 'content-type': 'application/json', ...init?.headers },
  });
}

function open(path: string) {
  const queryClient = new QueryClient();
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    context: { queryClient },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
  dispose = () => {
    view.unmount();
    queryClient.clear();
  };
}

async function elapse(ms: number) {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}

async function answerProfileQuery(response: Response) {
  const answer = answers.shift();
  if (!answer) throw new Error('No Profile query is waiting for an answer');
  answer(response);
  await elapse(0);
}

function profileResponse() {
  return json({
    data: {
      profile: ada,
      profileByHandle: {
        profile: ada,
        requestedHandle: 'ada',
        canonicalHandle: 'ada',
        isAlias: false,
      },
    },
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  answers = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((_url: string, init: RequestInit) =>
      String(init.body).includes('searchWallpapers')
        ? Promise.resolve(
            json({ data: { searchWallpapers: { edges: [], pageInfo: { hasNextPage: false } } } })
          )
        : new Promise<Response>((resolve) => answers.push(resolve))
    )
  );
});

afterEach(() => {
  dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Opening a Profile', uiCompositionTests, () => {
  it.each([
    ['canonical', '/profiles/@ada', 1],
    ['bare Handle', '/profiles/ada', 2],
    ['Profile ID', '/profiles/id/user_ada', 2],
  ] as const)(
    'shows a promptly answered %s link without a loading screen',
    async (_link, path, queries) => {
      open(path);
      for (let query = 0; query < queries; query++) {
        await elapse(50);
        expect(screen.queryByText('Loading Profile…')).not.toBeInTheDocument();
        await answerProfileQuery(profileResponse());
      }

      expect(screen.getByText('Ada Lovelace')).toBeInTheDocument();
    }
  );

  it('adds no minimum loading time to a Profile that takes over half a second', async () => {
    open('/profiles/@ada');
    await elapse(550);
    expect(screen.getByText('Loading Profile…')).toBeInTheDocument();

    await answerProfileQuery(profileResponse());

    expect(screen.getByText('Ada Lovelace')).toBeInTheDocument();
    expect(screen.queryByText('Loading Profile…')).not.toBeInTheDocument();
  });

  it('explains a usage limit while its automatic retry waits', async () => {
    open('/profiles/@ada');
    await elapse(50);
    await answerProfileQuery(json({}, { status: 429, headers: { 'retry-after': '60' } }));
    await elapse(250);

    expect(screen.getByRole('alert')).toHaveTextContent('We will try again automatically');
  });
});
