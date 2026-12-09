import { queuePresentation } from '@/features/upload-queue';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Loader2,
  Play,
  RefreshCw,
  Square,
  X,
} from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import type { QueuedFile } from '@/contexts/upload-queue-context';
import { useCountdown } from '@/hooks/useCountdown';
import { cn } from '@/lib/utils';

export interface UploadQueueToastProps {
  files: QueuedFile[];
  counts: {
    total: number;
    pending: number;
    uploading: number;
    success: number;
    failed: number;
    duplicate: number;
  };
  progress: number;
  isPaused: boolean;
  isStopped?: boolean;
  pausedUntil: number | null;
  isExpanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  onStopQueue?: () => void;
  onResumeQueue?: () => void;
  onRetryFailed: () => void;
  onClearCompleted: () => void;
  onNavigateToUpload: () => void;
}

function getStatusIcon(status: QueuedFile['status']) {
  switch (status) {
    case 'pending':
      return <div className="h-4 w-4 rounded-full border-2 border-muted-foreground" />;
    case 'uploading':
      return <Loader2 className="h-4 w-4 animate-spin text-primary" />;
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

export function UploadQueueToast({
  files,
  counts,
  progress,
  isPaused,
  isStopped = false,
  pausedUntil,
  isExpanded: controlledExpanded,
  onExpandedChange,
  onStopQueue,
  onResumeQueue,
  onRetryFailed,
  onClearCompleted,
  onNavigateToUpload,
}: UploadQueueToastProps) {
  const [localExpanded, setLocalExpanded] = useState(false);
  const isExpanded = controlledExpanded ?? localExpanded;
  const setIsExpanded = onExpandedChange ?? setLocalExpanded;
  const timeRemaining = useCountdown(pausedUntil);

  const { isUploading, isComplete, hasFailures } = queuePresentation({
    files,
    isPaused,
    isStopped,
  });
  const headerText = uploadToastHeading(counts, isStopped, isPaused, isComplete, timeRemaining);

  const handleToastClick = (e: React.MouseEvent) => {
    // Don't navigate if clicking on buttons
    if (e.target instanceof Element && e.target.closest('button')) {
      return;
    }
    onNavigateToUpload();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onNavigateToUpload();
    }
  };

  return (
    // biome-ignore lint/a11y/useSemanticElements: Interactive card containing buttons - can't use <button> as it would create invalid nested buttons
    <div
      data-testid="upload-queue-toast"
      role="button"
      tabIndex={0}
      onClick={handleToastClick}
      onKeyDown={handleKeyDown}
      className={cn(
        'w-full rounded-lg border bg-popover text-popover-foreground p-4 shadow-lg cursor-pointer',
        'hover:border-primary/50 transition-colors',
        'focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2'
      )}
    >
      {/* Header */}
      <div className="flex items-center justify-between mb-2">
        <span className="font-medium text-sm">{headerText}</span>
        <button
          type="button"
          data-testid="expand-button"
          aria-label={isExpanded ? 'Hide upload details' : 'Show upload details'}
          aria-expanded={isExpanded}
          onClick={(e) => {
            e.stopPropagation();
            setIsExpanded(!isExpanded);
          }}
          className="p-1 hover:bg-muted rounded"
        >
          {isExpanded ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
        </button>
      </div>

      {/* Progress bar */}
      <Progress
        value={progress}
        variant={isStopped ? 'stopped' : 'default'}
        className="h-2 mb-3"
        aria-valuenow={progress}
        aria-valuemin={0}
        aria-valuemax={100}
      />

      {/* Summary badges */}
      <div className="flex flex-wrap gap-2 mb-3">
        {counts.success > 0 && (
          <span className="inline-flex items-center gap-1 text-xs bg-green-500/10 text-green-600 dark:text-green-400 px-2 py-1 rounded-full">
            <Check className="h-3 w-3" />
            {counts.success} uploaded
          </span>
        )}
        {counts.duplicate > 0 && (
          <span className="inline-flex items-center gap-1 text-xs bg-yellow-500/10 text-yellow-600 dark:text-yellow-400 px-2 py-1 rounded-full">
            <Copy className="h-3 w-3" />
            {counts.duplicate} duplicate{counts.duplicate !== 1 ? 's' : ''}
          </span>
        )}
        {counts.failed > 0 && (
          <span className="inline-flex items-center gap-1 text-xs bg-destructive/10 text-destructive px-2 py-1 rounded-full">
            <AlertCircle className="h-3 w-3" />
            {counts.failed} failed
          </span>
        )}
      </div>

      {/* Expanded file list */}
      {isExpanded && (
        <div className="max-h-48 overflow-y-auto border-t pt-2 mb-3">
          <ul className="space-y-1">
            {files.map((file) => (
              <li key={file.id} className="flex items-center gap-2 text-sm">
                {getStatusIcon(file.status)}
                <span className="truncate flex-1">{file.file.name}</span>
                {file.error && (
                  <span className="text-xs text-destructive truncate max-w-[100px]">
                    {file.error.message}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      <UploadToastActions
        isStopped={isStopped}
        isUploading={isUploading}
        isPaused={isPaused}
        isComplete={isComplete}
        hasFailures={hasFailures}
        onStopQueue={onStopQueue}
        onResumeQueue={onResumeQueue}
        onRetryFailed={onRetryFailed}
        onClearCompleted={onClearCompleted}
      />
    </div>
  );
}

function uploadToastHeading(
  counts: UploadQueueToastProps['counts'],
  isStopped: boolean,
  isPaused: boolean,
  isComplete: boolean,
  timeRemaining: ReturnType<typeof useCountdown>
) {
  if (isStopped) return 'Stopped';
  if (isPaused && timeRemaining) return `Paused (resuming in ${timeRemaining})`;
  if (isPaused) return 'Paused';
  if (isComplete) return 'Upload complete';
  const completedCount = counts.success + counts.failed + counts.duplicate;
  return `Uploading ${completedCount}/${counts.total} files`;
}

function UploadToastActions({
  isStopped,
  isUploading,
  isPaused,
  isComplete,
  hasFailures,
  onStopQueue,
  onResumeQueue,
  onRetryFailed,
  onClearCompleted,
}: Pick<
  UploadQueueToastProps,
  'onStopQueue' | 'onResumeQueue' | 'onRetryFailed' | 'onClearCompleted'
> & {
  isStopped: boolean;
  isUploading: boolean;
  isPaused: boolean;
  isComplete: boolean;
  hasFailures: boolean;
}) {
  const showStopButton = !isStopped && (isUploading || isPaused);
  return (
    <div className="flex gap-2">
      {showStopButton && (
        <Button
          variant="ghost"
          size="sm"
          data-testid="stop-queue-button"
          onClick={(e) => {
            e.stopPropagation();
            onStopQueue?.();
          }}
          className="flex-1"
        >
          <Square className="h-3 w-3 mr-1" />
          Stop
        </Button>
      )}
      {isStopped && (
        <Button
          variant="outline"
          size="sm"
          data-testid="resume-queue-button"
          onClick={(e) => {
            e.stopPropagation();
            onResumeQueue?.();
          }}
          className="flex-1"
        >
          <Play className="h-3 w-3 mr-1" />
          Resume
        </Button>
      )}
      {hasFailures && (
        <Button
          variant="outline"
          size="sm"
          onClick={(e) => {
            e.stopPropagation();
            onRetryFailed();
          }}
          className="flex-1"
        >
          <RefreshCw className="h-3 w-3 mr-1" />
          Retry failed
        </Button>
      )}
      {isComplete && (
        <Button
          variant="ghost"
          size="sm"
          onClick={(e) => {
            e.stopPropagation();
            onClearCompleted();
          }}
          className="flex-1"
        >
          <X className="h-3 w-3 mr-1" />
          Dismiss
        </Button>
      )}
    </div>
  );
}
