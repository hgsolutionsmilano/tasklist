import React from 'react';
import { Attachment } from '../types';
import { attachmentKindLabel } from '../utils/taskHelpers';
import { Icon } from './Icon';

interface AttachmentCardProps {
  attachment: Attachment;
  onPreview: (attachment: Attachment) => void;
  onRemove: (attachmentId: string) => void;
  size?: 'compact' | 'regular';
  busy?: boolean;
}

export const AttachmentCard: React.FC<AttachmentCardProps> = ({
  attachment,
  onPreview,
  onRemove,
  size = 'regular',
  busy = false,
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

  return (
    <article
      onClick={() => {
        if (!busy) onPreview(attachment);
      }}
      className={`p-gutter-md rounded bg-app-surface-container-lowest border border-app-outline-variant hover:border-app-primary transition-colors duration-100 flex items-center gap-gutter-md group ${
        busy ? 'opacity-70 cursor-wait' : 'cursor-pointer'
      }`}
    >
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
          {attachment.sizeLabel} • {attachmentKindLabel(attachment.kind)}
        </p>
      </div>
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
    </article>
  );
};
