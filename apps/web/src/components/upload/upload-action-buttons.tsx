import { Check, Play, RefreshCw, Square, Trash2 } from 'lucide-react';
import { Button } from '#src/components/ui/button.js';

interface UploadActionButtonsProps {
  hasConfirming?: boolean;
  onResumeConfirming?: () => void;
  isRunning: boolean;
  isPaused: boolean;
  isStopped: boolean;
  hasFailures: boolean;
  isComplete: boolean;
  onStopQueue: () => void;
  onResumeQueue: () => void;
  onClearAll: () => void;
  onRetryFailed: () => void;
  onClearCompleted: () => void;
}

export function UploadActionButtons({
  hasConfirming,
  onResumeConfirming,
  isRunning,
  isPaused,
  isStopped,
  hasFailures,
  isComplete,
  onStopQueue,
  onResumeQueue,
  onClearAll,
  onRetryFailed,
  onClearCompleted,
}: UploadActionButtonsProps) {
  const showStopButton = isRunning || isPaused;
  const showResumeButton = isStopped;
  const showClearAllButton = isStopped || (!isRunning && !isPaused);

  return (
    <div className="flex gap-2">
      {hasConfirming && onResumeConfirming && (
        <Button variant="outline" onClick={onResumeConfirming} disabled={isRunning}>
          Resume pending uploads
        </Button>
      )}
      {hasFailures && (
        <Button
          data-testid="retry-failed-button"
          variant="outline"
          onClick={onRetryFailed}
          disabled={isRunning}
          className="flex-1"
        >
          <RefreshCw className="mr-2 h-4 w-4" />
          Retry failed
        </Button>
      )}
      {showStopButton && (
        <Button
          data-testid="stop-uploading-button"
          variant="ghost"
          onClick={onStopQueue}
          className="flex-1"
        >
          <Square className="mr-2 h-4 w-4" />
          Stop uploading
        </Button>
      )}
      {showResumeButton && (
        <Button
          data-testid="resume-uploading-button"
          variant="outline"
          onClick={onResumeQueue}
          className="flex-1"
        >
          <Play className="mr-2 h-4 w-4" />
          Resume uploading
        </Button>
      )}
      {showClearAllButton && !showStopButton && (
        <Button data-testid="clear-all-button" variant="ghost" onClick={onClearAll}>
          <Trash2 className="mr-2 h-4 w-4" />
          Clear all
        </Button>
      )}
      {isComplete && !isStopped && (
        <Button
          data-testid="clear-completed-button"
          variant="outline"
          onClick={onClearCompleted}
          className="flex-1"
        >
          <Check className="mr-2 h-4 w-4" />
          Clear completed
        </Button>
      )}
    </div>
  );
}
