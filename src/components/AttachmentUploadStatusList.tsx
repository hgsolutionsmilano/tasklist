import React from 'react';
import {
  formatUploadPhaseText,
  isActiveUploadPhase,
  UploadJob,
} from '../services/attachmentUploadManager';
import { Icon } from './Icon';

interface AttachmentUploadStatusListProps {
  jobs: UploadJob[];
  onCancel: (jobId: string) => void;
  onRetry: (jobId: string) => void;
  onDismiss: (jobId: string) => void;
  compact?: boolean;
}

export const AttachmentUploadStatusList: React.FC<
  AttachmentUploadStatusListProps
> = ({ jobs, onCancel, onRetry, onDismiss, compact = false }) => {
  if (jobs.length === 0) return null;

  return (
    <div
      className="flex flex-col gap-gutter-xs"
      aria-live="polite"
      aria-label="Stato caricamento allegati"
    >
      {jobs.map((job) => {
        const active = isActiveUploadPhase(job.phase);
        const isError = job.phase === 'error';
        const isCanceled = job.phase === 'canceled';
        const isCompleted = job.phase === 'completed';

        const containerClasses = isError
          ? 'border-app-error/40 bg-app-error-container/15'
          : isCompleted
          ? 'border-app-success/40 bg-app-success-container/20'
          : isCanceled
          ? 'border-app-outline-variant bg-app-surface-container-low'
          : 'border-app-primary/30 bg-app-surface-container-low';

        const statusTextClasses = isError
          ? 'text-app-error'
          : isCompleted
          ? 'text-app-success'
          : isCanceled
          ? 'text-app-on-surface-variant'
          : 'text-app-primary';

        const iconName = isError
          ? 'error'
          : isCompleted
          ? 'check_circle'
          : isCanceled
          ? 'cancel'
          : 'sync';

        const pct =
          job.phase === 'saving_metadata' || job.phase === 'completed'
            ? 100
            : job.progressPct;

        return (
          <div
            key={job.jobId}
            role={isError ? 'alert' : 'status'}
            className={`${
              compact ? 'p-gutter-sm' : 'p-gutter-md'
            } rounded border flex flex-col gap-1.5 ${containerClasses}`}
          >
            <div className="flex items-start justify-between gap-gutter-sm">
              <div className="flex items-start gap-gutter-sm min-w-0 flex-1">
                <Icon
                  name={iconName}
                  size={17}
                  filled={isCompleted || isError}
                  className={`mt-0.5 shrink-0 ${statusTextClasses} ${
                    active ? 'animate-spin' : ''
                  }`}
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="font-title text-label-lg text-app-on-surface truncate">
                      {job.filename}
                    </span>
                    <span className="font-mono text-mono-sm text-app-on-surface-variant shrink-0 tabular-nums">
                      ({job.sizeLabel})
                    </span>
                  </div>
                  <p className={`font-body text-label-md ${statusTextClasses}`}>
                    {formatUploadPhaseText(job)}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                {active && (
                  <button
                    type="button"
                    onClick={() => onCancel(job.jobId)}
                    className="px-2 py-0.5 rounded border border-app-outline-variant bg-app-surface-container-lowest font-label text-label-md text-app-on-surface hover:bg-app-surface-container cursor-pointer"
                  >
                    Annulla
                  </button>
                )}
                {(isError || isCanceled) && job.canRetry && (
                  <button
                    type="button"
                    onClick={() => onRetry(job.jobId)}
                    className="px-2 py-0.5 rounded bg-app-primary text-app-on-primary font-label text-label-md hover:opacity-90 cursor-pointer"
                  >
                    Riprova
                  </button>
                )}
                {!active && (
                  <button
                    type="button"
                    aria-label={`Chiudi notifica ${job.filename}`}
                    onClick={() => onDismiss(job.jobId)}
                    className="w-6 h-6 inline-flex items-center justify-center rounded text-app-on-surface-variant hover:bg-app-surface-container cursor-pointer"
                  >
                    <Icon name="close" size={14} />
                  </button>
                )}
              </div>
            </div>

            {active && (
              <div
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={pct ?? undefined}
                aria-label={`Avanzamento caricamento ${job.filename}`}
                className="w-full h-1.5 rounded-full bg-app-surface-container overflow-hidden"
              >
                {pct !== null ? (
                  <svg
                    className="w-full h-full block"
                    viewBox="0 0 100 6"
                    preserveAspectRatio="none"
                  >
                    <rect
                      x="0"
                      y="0"
                      width={Math.max(0, Math.min(100, pct))}
                      height="6"
                      className="fill-app-primary transition-all duration-150"
                    />
                  </svg>
                ) : (
                  <div className="w-full h-full bg-app-primary/60 animate-pulse" />
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};
