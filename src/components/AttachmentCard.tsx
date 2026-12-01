import React from 'react';
import { Attachment } from '../types';
import { attachmentKindLabel } from '../utils/taskHelpers';
import { Icon } from './Icon';

interface AttachmentCardProps {
  attachment: Attachment;
  onDownload: (attachment: Attachment) => void;
  onRemove: (attachmentId: string) => void;
  size?: 'compact' | 'regular';
  busy?: boolean;
  errorMessage?: string | null;
}

export const AttachmentCard: React.FC<AttachmentCardProps> = ({
  attachment,
  onDownload,
  onRemove,
  size = 'regular',
  busy = false,
  errorMessage = null,
}) => {
  const iconBoxClasses =
    attachment.kind === 'pdf'
      ? 'bg-app-error-container/25 text-app-error'
      : attachment.kind === 'sheet'
      ? 'bg-app-success-container/40 text-app-success'
      : attachment.kind === 'image'
      ? 'bg-app-primary-container text-app-on-primary-container'
      : 'bg-app-secondary-container text-app-on-secondary-container';

  const iconName =
    attachment.kind === 'pdf'
      ? 'description'
      : attachment.kind === 'sheet'
      ? 'table_chart'
      : attachment.kind === 'image'
      ? 'image'
      : 'article';

  const displayName = attachment.originalName ?? attachment.name;

  const triggerDownload = () => {
    if (!busy) {
      onDownload(attachment);
    }
  };

  return (
    <article
      role="button"
      tabIndex={busy ? -1 : 0}
      aria-busy={busy}
      aria-label={`Scarica ${displayName}`}
      title={`Scarica ${displayName}`}
      onClick={triggerDownload}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          triggerDownload();
        }
      }}
      className={`p-gutter-md rounded bg-app-surface-container-lowest border transition-colors duration-100 flex flex-col gap-gutter-xs group focus:outline-none focus-visible:ring-1 focus-visible:ring-app-primary ${
        errorMessage
          ? 'border-app-error/50 hover:border-app-error'
          : 'border-app-outline-variant hover:border-app-primary'
      } ${busy ? 'opacity-75 cursor-wait' : 'cursor-pointer'}`}
    >
      <div className="flex items-center gap-gutter-md">
        <div
          className={`${
            size === 'compact' ? 'w-9 h-9' : 'w-10 h-10'
          } rounded flex items-center justify-center shrink-0 ${iconBoxClasses}`}
        >
          <Icon
            name={busy ? 'sync' : iconName}
            size={20}
            className={busy ? 'animate-spin' : undefined}
          />
        </div>
        <div className="min-w-0 flex-1">
          <h4 className="font-title text-title-md text-app-on-surface truncate group-hover:text-app-primary transition-colors">
            {displayName}
          </h4>
          <p className="font-mono text-mono-sm text-app-on-surface-variant tabular-nums">
            {busy
              ? 'Download in corso...'
              : `${attachment.sizeLabel} • ${attachmentKindLabel(attachment.kind)}`}
          </p>
        </div>
        <div className="flex items-center gap-0.5 shrink-0">
          {!busy && (
            <span
              aria-hidden="true"
              className="w-7 h-7 inline-flex items-center justify-center rounded text-app-outline group-hover:text-app-primary transition-colors"
            >
              <Icon name="download" size={17} />
            </span>
          )}
          <button
            type="button"
            aria-label={`Rimuovi ${displayName}`}
            disabled={busy}
            onClick={(e) => {
              e.stopPropagation();
              onRemove(attachment.id);
            }}
            className="w-8 h-8 inline-flex items-center justify-center rounded text-app-outline hover:text-app-error hover:bg-app-surface-container transition-colors cursor-pointer disabled:opacity-40"
          >
            <Icon name="delete" size={18} />
          </button>
        </div>
      </div>

      {errorMessage && (
        <div
          role="alert"
          className="flex items-center justify-between gap-gutter-sm pt-1 border-t border-app-error/20 text-app-error"
        >
          <span className="font-label text-label-md leading-snug">
            {errorMessage}
          </span>
          <span className="font-label text-label-md underline shrink-0 whitespace-nowrap">
            Riprova
          </span>
        </div>
      )}
    </article>
  );
};
