import { queryDependencies } from '#src/dependencies/query.js';
import { notificationsDependencies } from '#src/dependencies/notifications.js';
import { uploadAdmissionDependencies } from '#src/components/upload/upload-admission.js';
import { uploadAuthGateDependencies } from '#src/components/upload-auth-gate.js';
import { useCountdownDependencies } from '#src/hooks/useCountdown.js';
import { uploadQueueContextDependencies } from '#src/contexts/upload-queue-context.js';
import { replaceDependencies } from '../replace-dependencies.js';
import { UploadDropZone } from '#src/components/upload/upload-drop-zone.js';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

replaceDependencies(queryDependencies, {
  useQueryClient: vi.fn(),
});

replaceDependencies(notificationsDependencies, {
  toast: {
    warning: vi.fn(),
    error: vi.fn(),
  },
});

replaceDependencies(uploadAdmissionDependencies, {
  WallpaperUploadSelection: (props: React.ComponentProps<typeof UploadDropZone>) => (
    <UploadDropZone {...props} />
  ),
});

replaceDependencies(uploadAuthGateDependencies, {
  UploadAuthGate: ({ children }: { children: React.ReactNode }) => <>{children}</>,
});

replaceDependencies(useCountdownDependencies, {
  useCountdown: vi.fn(() => null),
});

replaceDependencies(uploadQueueContextDependencies, {
  MAX_FILES_PER_BATCH: 200,
  useUploadQueue: vi.fn(),
});

import { UploadPage } from '#src/routes/upload.js';

describe('UploadPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (queryDependencies.useQueryClient as Mock).mockReturnValue({
      invalidateQueries: vi.fn(),
    });
  });

  it('exposes stable E2E selectors for the initial authenticated upload flow', () => {
    (uploadQueueContextDependencies.useUploadQueue as Mock).mockReturnValue({
      state: {
        files: [
          {
            id: 'file-1',
            file: new File(['a'], 'fixture-a.png', { type: 'image/png' }),
            status: 'success',
          },
        ],
        isPaused: false,
        isStopped: false,
        pausedUntil: null,
      },
      counts: {
        total: 1,
        pending: 0,
        uploading: 0,
        success: 1,
        failed: 0,
        duplicate: 0,
      },
      progress: 100,
      addFiles: vi.fn(),
      clearCompleted: vi.fn(),
      retryFailed: vi.fn(),
      cancelAll: vi.fn(),
      stopQueue: vi.fn(),
      resumeQueue: vi.fn(),
    });

    render(<UploadPage />);

    expect(screen.getByTestId('upload-page')).toBeInTheDocument();
    expect(screen.getByText(/Each image creates a separate wallpaper/)).toBeInTheDocument();
    expect(screen.getByTestId('upload-page')).not.toHaveTextContent(/MP4|WebM|videos|200 MB/i);
    expect(screen.getByTestId('drop-zone')).toBeInTheDocument();
    expect(screen.getByTestId('upload-progress-status')).toHaveTextContent('Upload complete');
    expect(screen.getByTestId('upload-progress-percent')).toHaveTextContent('100%');
    expect(screen.getByTestId('upload-progress-bar')).toBeInTheDocument();
    expect(screen.getByTestId('upload-status-summary')).toBeInTheDocument();
    expect(screen.getByTestId('upload-success-count')).toHaveTextContent('1 uploaded');
    expect(screen.getByTestId('upload-file-list')).toBeInTheDocument();
    expect(screen.getAllByTestId('upload-file-item')).toHaveLength(1);
    expect(screen.getByTestId('clear-completed-button')).toBeInTheDocument();

  });

  it('exposes the failed-status selector when upload failures are present', () => {
    (uploadQueueContextDependencies.useUploadQueue as Mock).mockReturnValue({
      state: {
        files: [
          {
            id: 'file-1',
            file: new File(['a'], 'fixture-b.jpg', { type: 'image/jpeg' }),
            status: 'failed',
            error: {
              type: 'validation',
              message: 'Image dimensions 10001x10000 exceed the 100MP limit.',
            },
          },
        ],
        isPaused: false,
        isStopped: true,
        pausedUntil: null,
      },
      counts: {
        total: 1,
        pending: 0,
        uploading: 0,
        success: 0,
        failed: 1,
        duplicate: 0,
      },
      progress: 100,
      addFiles: vi.fn(),
      clearCompleted: vi.fn(),
      retryFailed: vi.fn(),
      cancelAll: vi.fn(),
      stopQueue: vi.fn(),
      resumeQueue: vi.fn(),
    });

    render(<UploadPage />);

    expect(screen.getByTestId('upload-failed-count')).toHaveTextContent('1 failed');
    const failedFile = screen.getByTestId('upload-file-item');
    expect(failedFile).toHaveTextContent('fixture-b.jpg');
    expect(failedFile).toHaveTextContent(
      'Image dimensions 10001x10000 exceed the 100MP limit.'
    );
    expect(screen.queryByText('Recover a previous upload')).not.toBeInTheDocument();
    expect(screen.getByTestId('retry-failed-button')).toBeInTheDocument();
  });
});
