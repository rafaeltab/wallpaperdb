import { createFileRoute } from '@tanstack/react-router';
import { queryDependencies } from '#src/dependencies/query.js';
import { notificationsDependencies } from '#src/dependencies/notifications.js';
import { uploadAuthGateDependencies } from '#src/components/upload-auth-gate.js';
import { uploadAdmissionDependencies } from '#src/components/upload/upload-admission.js';
import { uploadQueueContextDependencies } from '#src/contexts/upload-queue-context.js';
import { useCountdownDependencies } from '#src/hooks/useCountdown.js';

import { AlertCircle, Check, Copy, FileImage, Loader2 } from 'lucide-react';

import { UploadActionButtons } from '#src/components/upload/upload-action-buttons.js';

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '#src/components/ui/card.js';
import { Progress } from '#src/components/ui/progress.js';

import { queuePresentation } from '#src/features/upload-queue/index.js';
import { getQueueStatusText } from '#src/features/upload-queue/index.js';
import { cn } from '#src/lib/utils.js';

export const Route = createFileRoute('/upload')({
  component: UploadPage,
});

function formatFileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function getStatusIcon(status: string) {
  switch (status) {
    case 'pending':
      return <div className="h-4 w-4 rounded-full border-2 border-muted-foreground" />;
    case 'uploading':
      return <Loader2 className="h-4 w-4 animate-spin text-primary" />;
    case 'confirming':
      return <Loader2 aria-label="Awaiting confirmation" className="h-4 w-4 text-primary" />;
    case 'success':
      return <Check className="h-4 w-4 text-green-500" />;
    case 'failed':
      return <AlertCircle className="h-4 w-4 text-destructive" />;
    case 'duplicate':
      return <Copy className="h-4 w-4 text-yellow-500" />;
    default:
      return null;
  }
}

export function UploadPage() {
  const {
    state,
    counts,
    progress,
    addFiles,
    clearCompleted,
    retryFailed,
    resumeConfirming,
    cancelAll,
    stopQueue,
    resumeQueue,
  } = uploadQueueContextDependencies.useUploadQueue();
  const queryClient = queryDependencies.useQueryClient();

  const { hasFiles, isUploading, isRunning, isComplete, hasFailures } = queuePresentation(state);
  const timeRemaining = useCountdownDependencies.useCountdown(state.pausedUntil);

  const statusText = getQueueStatusText({
    isStopped: state.isStopped,
    isPaused: state.isPaused,
    isUploading,
    isComplete,
    hasFiles,
    completedCount: counts.success + counts.failed + counts.duplicate,
    totalCount: counts.total,
    timeRemaining,
  });

  const handleFilesSelected = (files: File[]) => {
    const remainingCapacity = uploadQueueContextDependencies.MAX_FILES_PER_BATCH - state.files.length;
    if (files.length > remainingCapacity && remainingCapacity > 0) {
      notificationsDependencies.toast.warning(
        `Only ${remainingCapacity} more files can be added (max ${uploadQueueContextDependencies.MAX_FILES_PER_BATCH})`
      );
    } else if (remainingCapacity === 0) {
      notificationsDependencies.toast.error(`Maximum of ${uploadQueueContextDependencies.MAX_FILES_PER_BATCH} files reached`);
      return;
    }
    addFiles(files);
  };

  const handleClearAll = () => {
    cancelAll();
    queryClient.invalidateQueries({ queryKey: ['wallpapers'] });
  };

  return (
    <uploadAuthGateDependencies.UploadAuthGate>
      <div data-testid="upload-page" className="max-w-2xl mx-auto px-4 py-8">
        <Card>
          <CardHeader>
            <CardTitle className="text-2xl">Upload wallpapers</CardTitle>
            <CardDescription>
              Each image creates a separate wallpaper. Upload up to {uploadQueueContextDependencies.MAX_FILES_PER_BATCH} JPEG, PNG,
              or WebP images at a time.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            {/* Drop Zone */}
            <uploadAdmissionDependencies.WallpaperUploadSelection
              onFilesSelected={handleFilesSelected}
              maxFiles={uploadQueueContextDependencies.MAX_FILES_PER_BATCH - state.files.length}
              disabled={isUploading}
            />

            {/* Progress Summary */}
            {hasFiles && (
              <div className="space-y-4">
                {/* Overall Progress */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-sm">
                    <span data-testid="upload-progress-status" className="text-muted-foreground">
                      {statusText}
                    </span>
                    <span data-testid="upload-progress-percent" className="font-medium">
                      {progress}%
                    </span>
                  </div>
                  <Progress
                    data-testid="upload-progress-bar"
                    value={progress}
                    variant={state.isStopped ? 'stopped' : 'default'}
                  />
                </div>

                {/* Status Summary */}
                <div data-testid="upload-status-summary" className="flex flex-wrap gap-2">
                  {counts.confirming > 0 && (
                    <span className="text-sm">
                      {counts.confirming} awaiting confirmation.
                    </span>
                  )}
                  {counts.success > 0 && (
                    <span
                      data-testid="upload-success-count"
                      className="inline-flex items-center gap-1 text-xs bg-green-500/10 text-green-600 dark:text-green-400 px-2 py-1 rounded-full"
                    >
                      <Check className="h-3 w-3" />
                      {counts.success} uploaded
                    </span>
                  )}
                  {counts.duplicate > 0 && (
                    <span
                      data-testid="upload-duplicate-count"
                      className="inline-flex items-center gap-1 text-xs bg-yellow-500/10 text-yellow-600 dark:text-yellow-400 px-2 py-1 rounded-full"
                    >
                      <Copy className="h-3 w-3" />
                      {counts.duplicate} duplicate{counts.duplicate !== 1 ? 's' : ''}
                    </span>
                  )}
                  {counts.failed > 0 && (
                    <span
                      data-testid="upload-failed-count"
                      className="inline-flex items-center gap-1 text-xs bg-destructive/10 text-destructive px-2 py-1 rounded-full"
                    >
                      <AlertCircle className="h-3 w-3" />
                      {counts.failed} failed
                    </span>
                  )}
                  {counts.pending > 0 && (
                    <span
                      data-testid="upload-pending-count"
                      className="inline-flex items-center gap-1 text-xs bg-muted px-2 py-1 rounded-full"
                    >
                      {counts.pending} pending
                    </span>
                  )}
                </div>

                {/* File List */}
                <div
                  data-testid="upload-file-list"
                  className="border rounded-lg divide-y max-h-64 overflow-y-auto"
                >
                  {state.files.map((queuedFile) => (
                    <div
                      data-testid="upload-file-item"
                      key={queuedFile.id}
                      className={cn(
                        'flex items-center gap-3 p-3',
                        queuedFile.status === 'failed' && 'bg-destructive/5'
                      )}
                    >
                      <div className="flex-shrink-0">
                        <FileImage className="h-6 w-6 text-muted-foreground" />
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-medium truncate">{queuedFile.file.name}</p>
                        <p className="text-xs text-muted-foreground">
                          {formatFileSize(queuedFile.file.size)}
                          {queuedFile.error && (
                            <span className="text-destructive ml-2">
                              {queuedFile.error.message}
                            </span>
                          )}
                        </p>
                      </div>
                      <div className="flex-shrink-0">{getStatusIcon(queuedFile.status)}</div>
                    </div>
                  ))}
                </div>

                {/* Action Buttons */}
                <UploadActionButtons
                  hasConfirming={counts.confirming > 0}
                  onResumeConfirming={resumeConfirming}
                  isRunning={isRunning}
                  isPaused={state.isPaused}
                  isStopped={state.isStopped}
                  hasFailures={hasFailures}
                  isComplete={isComplete}
                  onStopQueue={stopQueue}
                  onResumeQueue={resumeQueue}
                  onClearAll={handleClearAll}
                  onRetryFailed={retryFailed}
                  onClearCompleted={() => clearCompleted()}
                />
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </uploadAuthGateDependencies.UploadAuthGate>
  );
}
