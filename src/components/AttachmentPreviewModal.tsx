import React from 'react';
import { Attachment } from '../types';
import { attachmentKindLabel } from '../utils/taskHelpers';
import { Icon } from './Icon';

interface AttachmentPreviewModalProps {
  attachment: Attachment | null;
  onClose: () => void;
}

export const AttachmentPreviewModal: React.FC<AttachmentPreviewModalProps> = ({
  attachment,
  onClose,
}) => {
  React.useEffect(() => {
    if (!attachment) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [attachment, onClose]);

  if (!attachment) return null;

  const handleDownload = () => {
    const content =
      attachment.dataUrl ??
      `data:text/plain;charset=utf-8,${encodeURIComponent(
        attachment.previewText ?? `${attachment.name} (${attachment.sizeLabel})`
      )}`;
    const link = document.createElement('a');
    link.href = content;
    link.download = attachment.name;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-app-inverse-surface/40 flex items-center justify-center p-gutter-lg"
      onClick={onClose}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-label={`Anteprima ${attachment.name}`}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg rounded-lg bg-app-surface-container-lowest border border-app-outline-variant shadow-[0_12px_32px_rgba(13,14,18,0.16)] overflow-hidden flex flex-col"
      >
        <header className="px-gutter-xl py-gutter-lg border-b border-app-outline-variant flex items-center justify-between gap-gutter-md">
          <div className="min-w-0">
            <h3 className="font-headline text-title-lg text-app-on-surface truncate">
              {attachment.name}
            </h3>
            <p className="font-mono text-mono-sm text-app-on-surface-variant tabular-nums">
              {attachment.sizeLabel} • {attachmentKindLabel(attachment.kind)}
            </p>
          </div>
          <button
            type="button"
            aria-label="Chiudi anteprima"
            onClick={onClose}
            className="w-9 h-9 inline-flex items-center justify-center rounded text-app-on-surface-variant hover:bg-app-surface-container cursor-pointer"
          >
            <Icon name="close" size={20} />
          </button>
        </header>

        <div className="p-gutter-xl bg-app-surface-container-low min-h-[180px] flex items-center justify-center">
          {attachment.kind === 'image' && attachment.dataUrl ? (
            <img
              src={attachment.dataUrl}
              alt={attachment.name}
              referrerPolicy="no-referrer"
              className="max-h-72 rounded border border-app-outline-variant object-contain"
            />
          ) : (
            <div className="w-full p-gutter-lg rounded-md bg-app-surface-container-lowest border border-app-outline-variant flex flex-col gap-gutter-sm">
              <div className="flex items-center gap-gutter-sm text-app-primary">
                <Icon
                  name={
                    attachment.kind === 'pdf'
                      ? 'description'
                      : attachment.kind === 'sheet'
                      ? 'table_chart'
                      : attachment.kind === 'image'
                      ? 'image'
                      : 'article'
                  }
                  size={22}
                />
                <span className="font-title text-title-md text-app-on-surface">
                  Contenuto documento
                </span>
              </div>
              <p className="font-body text-body-md text-app-on-surface-variant leading-relaxed">
                {attachment.previewText ??
                  `File allegato (${attachment.sizeLabel}). Pronto per la consultazione o il download locale.`}
              </p>
            </div>
          )}
        </div>

        <footer className="px-gutter-xl py-gutter-md border-t border-app-outline-variant flex items-center justify-end gap-gutter-sm bg-app-surface-container-lowest">
          <button
            type="button"
            onClick={onClose}
            className="px-gutter-lg py-gutter-xs rounded border border-app-outline-variant bg-app-surface-container-lowest text-app-on-surface font-label text-label-lg hover:bg-app-surface-container cursor-pointer"
          >
            Chiudi
          </button>
          <button
            type="button"
            onClick={handleDownload}
            className="inline-flex items-center gap-gutter-xs px-gutter-lg py-gutter-xs rounded bg-app-primary text-app-on-primary font-label text-label-lg hover:opacity-90 cursor-pointer"
          >
            <Icon name="download" size={18} />
            Scarica
          </button>
        </footer>
      </section>
    </div>
  );
};
