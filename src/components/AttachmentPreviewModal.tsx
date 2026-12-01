import React from 'react';
import {
  AttachmentPreviewData,
  downloadAttachment,
  downloadDemoPreviewAsText,
  loadAttachmentPreview,
} from '../services/attachmentService';
import { Attachment } from '../types';
import { attachmentHasBinarySource } from '../utils/attachmentUtils';
import { attachmentKindLabel } from '../utils/taskHelpers';
import { Icon } from './Icon';

interface AttachmentPreviewModalProps {
  attachment: Attachment | null;
  uid: string | null;
  onClose: () => void;
  onToast?: (message: string) => void;
}

export const AttachmentPreviewModal: React.FC<AttachmentPreviewModalProps> = ({
  attachment,
  uid,
  onClose,
  onToast,
}) => {
  const [loading, setLoading] = React.useState(false);
  const [downloading, setDownloading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [preview, setPreview] = React.useState<AttachmentPreviewData | null>(null);

  React.useEffect(() => {
    if (!attachment) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [attachment, onClose]);

  React.useEffect(() => {
    if (!attachment || !uid) {
      setPreview(null);
      setError(null);
      setLoading(false);
      return;
    }

    let cancelled = false;
    let cleanupFn: (() => void) | null = null;

    setLoading(true);
    setError(null);
    setPreview(null);

    loadAttachmentPreview(attachment, uid)
      .then((data) => {
        if (cancelled) {
          data.cleanup();
          return;
        }
        cleanupFn = data.cleanup;
        setPreview(data);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(
          err instanceof Error
            ? err.message
            : 'Impossibile caricare l’anteprima dell’allegato.'
        );
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
      if (cleanupFn) cleanupFn();
    };
  }, [attachment, uid]);

  if (!attachment) return null;

  const displayName = preview?.originalName ?? attachment.originalName ?? attachment.name;
  const displayMime = preview?.mimeType ?? attachment.mimeType;

  const handleDownload = async () => {
    if (preview?.isDemoPreviewOnly && !attachmentHasBinarySource(attachment)) {
      downloadDemoPreviewAsText(attachment);
      onToast?.('Nota dimostrativa esportata (.txt)');
      return;
    }

    if (!uid) {
      setError('Sessione non valida. Effettua di nuovo l’accesso per scaricare.');
      return;
    }

    setDownloading(true);
    setError(null);
    try {
      const retrieved = await downloadAttachment(attachment, uid);
      onToast?.(`Download avviato: ${retrieved.originalName}`);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Errore durante il download del file.'
      );
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-app-inverse-surface/40 flex items-center justify-center p-gutter-lg"
      onClick={onClose}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-label={`Anteprima ${displayName}`}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl rounded-lg bg-app-surface-container-lowest border border-app-outline-variant shadow-[0_12px_32px_rgba(13,14,18,0.16)] overflow-hidden flex flex-col"
      >
        <header className="px-gutter-xl py-gutter-lg border-b border-app-outline-variant flex items-center justify-between gap-gutter-md">
          <div className="min-w-0">
            <h3 className="font-headline text-title-lg text-app-on-surface truncate">
              {displayName}
            </h3>
            <p className="font-mono text-mono-sm text-app-on-surface-variant tabular-nums">
              {attachment.sizeLabel} • {attachmentKindLabel(attachment.kind)}
              {displayMime ? ` • ${displayMime}` : ''}
            </p>
          </div>
          <button
            type="button"
            aria-label="Chiudi anteprima"
            onClick={onClose}
            className="w-9 h-9 inline-flex items-center justify-center rounded text-app-on-surface-variant hover:bg-app-surface-container cursor-pointer shrink-0"
          >
            <Icon name="close" size={20} />
          </button>
        </header>

        <div className="p-gutter-xl bg-app-surface-container-low min-h-[220px] flex items-center justify-center">
          {loading ? (
            <div className="flex items-center gap-gutter-sm text-app-on-surface-variant font-label text-label-lg">
              <Icon name="sync" size={20} className="animate-spin text-app-primary" />
              <span>Recupero file originale...</span>
            </div>
          ) : error ? (
            <div className="w-full p-gutter-lg rounded-md bg-app-surface-container-lowest border border-app-error/40 flex flex-col gap-gutter-xs">
              <div className="flex items-center gap-gutter-sm text-app-error">
                <Icon name="error" size={20} />
                <span className="font-title text-title-md">Impossibile aprire il file</span>
              </div>
              <p className="font-body text-body-md text-app-on-surface-variant">
                {error}
              </p>
            </div>
          ) : preview?.strategy === 'image' && preview.objectUrl ? (
            <img
              src={preview.objectUrl}
              alt={displayName}
              className="max-h-80 rounded border border-app-outline-variant object-contain"
            />
          ) : preview?.strategy === 'new-tab' && preview.objectUrl ? (
            <div className="w-full flex flex-col gap-gutter-md">
              <iframe
                src={preview.objectUrl}
                title={displayName}
                className="w-full h-80 rounded border border-app-outline-variant bg-white"
              />
              <div className="flex items-center justify-between gap-gutter-sm text-label-md text-app-on-surface-variant">
                <span>Documento PDF verificato</span>
                <a
                  href={preview.objectUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-app-primary font-label hover:underline"
                >
                  <Icon name="open_in_new" size={16} />
                  <span>Apri in nuova scheda</span>
                </a>
              </div>
            </div>
          ) : preview?.strategy === 'text' ? (
            <div className="w-full p-gutter-lg rounded-md bg-app-surface-container-lowest border border-app-outline-variant flex flex-col gap-gutter-sm">
              <div className="flex items-center justify-between gap-gutter-sm">
                <div className="flex items-center gap-gutter-sm text-app-primary">
                  <Icon name="article" size={20} />
                  <span className="font-title text-title-md text-app-on-surface">
                    {preview.isDemoPreviewOnly
                      ? 'Anteprima dimostrativa (nessun file binario allegato)'
                      : 'Contenuto testuale'}
                  </span>
                </div>
              </div>
              <pre className="w-full max-h-72 overflow-auto p-gutter-md rounded bg-app-surface-container-low border border-app-outline-variant font-mono text-mono-sm text-app-on-surface whitespace-pre-wrap break-words leading-relaxed">
                {preview.textContent ?? ''}
              </pre>
            </div>
          ) : (
            <div className="w-full p-gutter-lg rounded-md bg-app-surface-container-lowest border border-app-outline-variant flex flex-col gap-gutter-sm">
              <div className="flex items-center gap-gutter-sm text-app-primary">
                <Icon
                  name={
                    attachment.kind === 'pdf'
                      ? 'description'
                      : attachment.kind === 'sheet'
                      ? 'table_chart'
                      : 'article'
                  }
                  size={22}
                />
                <span className="font-title text-title-md text-app-on-surface">
                  File binario pronto per il download
                </span>
              </div>
              <p className="font-body text-body-md text-app-on-surface-variant leading-relaxed">
                Questo formato non viene visualizzato direttamente nel browser per evitare alterazioni. Scarica il file originale per aprirlo con l’applicazione dedicata.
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

          {preview?.strategy === 'new-tab' && preview.objectUrl && (
            <a
              href={preview.objectUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-gutter-xs px-gutter-lg py-gutter-xs rounded border border-app-primary text-app-primary font-label text-label-lg hover:bg-app-primary-container/30 cursor-pointer"
            >
              <Icon name="open_in_new" size={18} />
              <span>Apri in nuova scheda</span>
            </a>
          )}

          <button
            type="button"
            disabled={loading || downloading}
            onClick={handleDownload}
            className="inline-flex items-center gap-gutter-xs px-gutter-lg py-gutter-xs rounded bg-app-primary text-app-on-primary font-label text-label-lg hover:opacity-90 cursor-pointer disabled:opacity-50"
          >
            <Icon name={downloading ? 'sync' : 'download'} size={18} className={downloading ? 'animate-spin' : undefined} />
            <span>
              {preview?.isDemoPreviewOnly
                ? 'Esporta nota (.txt)'
                : downloading
                ? 'Download...'
                : 'Scarica'}
            </span>
          </button>
        </footer>
      </section>
    </div>
  );
};
