import React from 'react';
import { prepareAttachmentFile } from '../services/attachmentService';
import {
  attachmentUploadManager,
  useUploadJobs,
} from '../services/attachmentUploadManager';
import { CreateTaskUploadOptions } from '../services/firestoreService';
import { Attachment, Priority, RecurrenceRule, Task, TaskList } from '../types';
import {
  addDaysIso,
  buildRecurrenceLabel,
  cyclePriority,
  formatTaskScheduleLine,
  getListColorClasses,
  getLocalTodayIso,
  getPriorityMeta,
} from '../utils/taskHelpers';
import { refreshRecurrencePreview } from '../utils/recurrenceEngine';
import { AttachmentError } from '../utils/attachmentUtils';
import { AttachmentUploadStatusList } from './AttachmentUploadStatusList';
import { Icon } from './Icon';
import { RecurrenceEditor } from './RecurrenceEditor';

interface QuickAddDesktopModalProps {
  open: boolean;
  lists: TaskList[];
  defaultListId: string | null;
  defaultDueDate: string | null;
  defaultReminder?: string;
  onClose: () => void;
  onCreateTask: (
    task: Omit<Task, 'id' | 'createdAtLabel'>,
    options?: CreateTaskUploadOptions
  ) => Promise<void>;
}

export const QuickAddDesktopModal: React.FC<QuickAddDesktopModalProps> = ({
  open,
  lists,
  defaultListId,
  defaultDueDate,
  defaultReminder = 'Promemoria 15 min prima',
  onClose,
  onCreateTask,
}) => {
  const [title, setTitle] = React.useState('');
  const [notes, setNotes] = React.useState('');
  const [dueDate, setDueDate] = React.useState<string | null>(
    defaultDueDate === null ? null : defaultDueDate ?? getLocalTodayIso()
  );
  const [dueTime, setDueTime] = React.useState<string>('09:30');
  const [listId, setListId] = React.useState<string | null>(defaultListId);
  const [priority, setPriority] = React.useState<Priority>('medium');
  const [recurrence, setRecurrence] = React.useState<RecurrenceRule>(
    buildRecurrenceLabel('none')
  );
  const [attachments, setAttachments] = React.useState<Attachment[]>([]);
  const [showDatePicker, setShowDatePicker] = React.useState(false);
  const [showListPicker, setShowListPicker] = React.useState(false);
  const [isDragging, setIsDragging] = React.useState(false);
  const [submitting, setSubmitting] = React.useState(false);
  const [attachmentError, setAttachmentError] = React.useState<string | null>(null);

  const fileInputRef = React.useRef<HTMLInputElement>(null);
  const titleInputRef = React.useRef<HTMLInputElement>(null);
  const submitAbortRef = React.useRef<AbortController | null>(null);
  const uploadJobs = useUploadJobs(open ? 'quick-add-desktop' : null);

  const handleRequestClose = React.useCallback(() => {
    if (submitAbortRef.current) {
      submitAbortRef.current.abort();
      submitAbortRef.current = null;
    }
    attachmentUploadManager.clearScope('quick-add-desktop', true);
    onClose();
  }, [onClose]);

  React.useEffect(() => {
    if (open) {
      setTitle('');
      setNotes('');
      setDueDate(
        defaultDueDate === null ? null : defaultDueDate ?? getLocalTodayIso()
      );
      setDueTime('09:30');
      setListId(defaultListId);
      setPriority('medium');
      setRecurrence(buildRecurrenceLabel('none'));
      setAttachments([]);
      setShowDatePicker(false);
      setShowListPicker(false);
      setSubmitting(false);
      setAttachmentError(null);
      attachmentUploadManager.clearScope('quick-add-desktop', true);
      setTimeout(() => titleInputRef.current?.focus(), 40);
    } else if (submitAbortRef.current) {
      submitAbortRef.current.abort();
      submitAbortRef.current = null;
      attachmentUploadManager.clearScope('quick-add-desktop', true);
    }
  }, [open, defaultListId, defaultDueDate]);

  React.useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        handleRequestClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, handleRequestClose]);

  if (!open) return null;

  const selectedList = lists.find((l) => l.id === listId) ?? null;
  const priorityMeta = getPriorityMeta(priority);

  const updateDueDate = (nextDue: string | null) => {
    setDueDate(nextDue);
    setRecurrence((prev) =>
      prev.type === 'none' ? prev : refreshRecurrencePreview(prev, nextDue)
    );
  };

  const handleFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setAttachmentError(null);
    const preparedList: Attachment[] = [];
    for (const file of Array.from(fileList)) {
      try {
        const prepared = await prepareAttachmentFile(file);
        preparedList.push({
          id: prepared.id,
          name: prepared.originalName,
          originalName: prepared.originalName,
          storageName: prepared.storageName,
          mimeType: prepared.mimeType,
          sizeBytes: prepared.sizeBytes,
          sizeLabel: prepared.sizeLabel,
          kind: prepared.kind,
          sha256: prepared.sha256,
          pendingUpload: prepared,
        });
      } catch (err) {
        setAttachmentError(
          err instanceof Error
            ? err.message
            : `Impossibile allegare "${file.name}".`
        );
      }
    }
    if (preparedList.length > 0) {
      setAttachments((prev) => [...prev, ...preparedList]);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const trimmed = title.trim();
    if (!trimmed) {
      titleInputRef.current?.focus();
      return;
    }
    setSubmitting(true);
    setAttachmentError(null);

    const controller = new AbortController();
    submitAbortRef.current = controller;
    const batch = attachmentUploadManager.beginExternalUploadBatch(
      'quick-add-desktop',
      attachments,
      () => controller.abort()
    );

    try {
      await onCreateTask(
        {
          title: trimmed,
          notes: notes.trim(),
          completed: false,
          dueDate,
          dueTime: dueDate ? dueTime || undefined : undefined,
          reminder: dueDate && dueTime ? defaultReminder : undefined,
          listId,
          priority,
          recurrence,
          subtasks: [],
          attachments,
        },
        {
          signal: controller.signal,
          onAttachmentProgress: (attId, progress) =>
            batch.setProgress(attId, progress),
          onAttachmentPhase: (attId, phase, err) =>
            batch.setPhase(attId, phase, err),
        }
      );
      batch.clearBatchJobs();
      onClose();
    } catch (err) {
      batch.finalizeUnsettledAsError(err);
      if (err instanceof AttachmentError && err.code === 'CANCELED') {
        setAttachmentError(
          'Caricamento allegati annullato. Puoi riprovare o rimuovere gli allegati.'
        );
      } else {
        setAttachmentError(
          err instanceof Error
            ? err.message
            : 'Errore durante il salvataggio dell’attività o degli allegati.'
        );
      }
    } finally {
      if (submitAbortRef.current === controller) {
        submitAbortRef.current = null;
      }
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-40 bg-app-inverse-surface/30 flex items-center justify-center p-gutter-lg"
      onClick={handleRequestClose}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="quick-add-title"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl rounded-lg bg-app-surface-container-lowest border border-app-outline-variant shadow-[0_12px_32px_rgba(13,14,18,0.12)] flex flex-col overflow-hidden max-h-[92vh]"
      >
        <header className="px-gutter-xl py-gutter-lg border-b border-app-outline-variant flex items-center justify-between">
          <div className="flex items-center gap-gutter-sm">
            <Icon name="add_task" size={20} className="text-app-primary" />
            <h2
              id="quick-add-title"
              className="font-headline text-headline-md text-app-on-surface"
            >
              Nuova attività
            </h2>
          </div>
          <button
            type="button"
            aria-label="Chiudi finestra"
            onClick={handleRequestClose}
            className="inline-flex items-center justify-center w-9 h-9 rounded text-app-on-surface-variant hover:bg-app-surface-container transition-colors cursor-pointer"
          >
            <Icon name="close" size={20} />
          </button>
        </header>

        <form onSubmit={handleSubmit} className="flex flex-col flex-1 overflow-hidden">
          <div className="p-gutter-xl flex flex-col gap-gutter-xl overflow-y-auto">
            {/* Title & Notes */}
            <div className="flex flex-col gap-gutter-sm">
              <input
                ref={titleInputRef}
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Cosa devi fare?"
                className="w-full border-none p-0 bg-transparent font-headline text-title-lg text-app-on-surface placeholder:text-app-outline focus:ring-0 focus:outline-none"
              />
              <textarea
                rows={2}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Aggiungi note o dettagli..."
                className="w-full border-none p-0 bg-transparent resize-none font-body text-body-md text-app-on-surface-variant placeholder:text-app-outline focus:ring-0 focus:outline-none"
              />
            </div>

            {/* Date, List & Priority Row */}
            <div className="flex flex-wrap items-center gap-gutter-sm relative">
              <div className="relative">
                <button
                  type="button"
                  onClick={() => {
                    setShowDatePicker((p) => !p);
                    setShowListPicker(false);
                  }}
                  className="inline-flex items-center gap-gutter-xs px-gutter-md py-gutter-xs rounded bg-app-primary-container text-app-on-primary-container font-label text-label-md whitespace-nowrap cursor-pointer"
                >
                  <Icon name="today" size={16} />
                  <span>{formatTaskScheduleLine(dueDate, dueTime)}</span>
                </button>
                {showDatePicker && (
                  <div className="absolute left-0 top-full mt-2 z-20 w-64 p-gutter-md rounded-md bg-app-surface-container-lowest border border-app-outline-variant shadow-lg flex flex-col gap-gutter-sm">
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          updateDueDate(getLocalTodayIso());
                          setShowDatePicker(false);
                        }}
                        className="px-2.5 py-1 rounded text-label-md bg-app-surface-container text-app-on-surface hover:bg-app-primary-container cursor-pointer"
                      >
                        Oggi
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          updateDueDate(addDaysIso(getLocalTodayIso(), 1));
                          setShowDatePicker(false);
                        }}
                        className="px-2.5 py-1 rounded text-label-md bg-app-surface-container text-app-on-surface hover:bg-app-primary-container cursor-pointer"
                      >
                        Domani
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          updateDueDate(null);
                          setShowDatePicker(false);
                        }}
                        className="px-2.5 py-1 rounded text-label-md bg-app-surface-container text-app-on-surface-variant hover:bg-app-surface-container-high cursor-pointer"
                      >
                        Senza data
                      </button>
                    </div>
                    <div className="grid grid-cols-2 gap-2 pt-1 border-t border-app-outline-variant">
                      <input
                        type="date"
                        value={dueDate ?? ''}
                        onChange={(e) => updateDueDate(e.target.value || null)}
                        className="px-2 py-1 rounded border border-app-outline-variant bg-app-surface-container-low text-label-md text-app-on-surface"
                      />
                      <input
                        type="time"
                        value={dueTime}
                        onChange={(e) => setDueTime(e.target.value)}
                        className="px-2 py-1 rounded border border-app-outline-variant bg-app-surface-container-low text-label-md text-app-on-surface tabular-nums"
                      />
                    </div>
                  </div>
                )}
              </div>

              <div className="relative">
                <button
                  type="button"
                  onClick={() => {
                    setShowListPicker((p) => !p);
                    setShowDatePicker(false);
                  }}
                  className="inline-flex items-center gap-gutter-xs px-gutter-md py-gutter-xs rounded border border-app-outline-variant bg-app-surface-container-lowest text-app-on-surface font-label text-label-md hover:bg-app-surface-container whitespace-nowrap cursor-pointer"
                >
                  <span
                    className={`w-2 h-2 rounded-full ${
                      selectedList
                        ? getListColorClasses(selectedList.color).dot
                        : 'bg-app-outline'
                    }`}
                  />
                  <span>{selectedList ? selectedList.name : 'Posta in arrivo'}</span>
                </button>
                {showListPicker && (
                  <div className="absolute left-0 top-full mt-2 z-20 w-48 py-1 rounded-md bg-app-surface-container-lowest border border-app-outline-variant shadow-lg flex flex-col">
                    <button
                      type="button"
                      onClick={() => {
                        setListId(null);
                        setShowListPicker(false);
                      }}
                      className="px-3 py-2 text-left text-body-md text-app-on-surface hover:bg-app-surface-container flex items-center gap-2 cursor-pointer"
                    >
                      <Icon name="inbox" size={16} className="text-app-on-surface-variant" />
                      <span>Posta in arrivo</span>
                    </button>
                    {lists.map((lst) => (
                      <button
                        key={lst.id}
                        type="button"
                        onClick={() => {
                          setListId(lst.id);
                          setShowListPicker(false);
                        }}
                        className="px-3 py-2 text-left text-body-md text-app-on-surface hover:bg-app-surface-container flex items-center gap-2 cursor-pointer"
                      >
                        <span
                          className={`w-2.5 h-2.5 rounded-full ${
                            getListColorClasses(lst.color).dot
                          }`}
                        />
                        <span>{lst.name}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={() => setPriority((p) => cyclePriority(p))}
                className={`inline-flex items-center gap-gutter-xs px-gutter-md py-gutter-xs rounded border border-app-outline-variant bg-app-surface-container-lowest font-label text-label-md hover:bg-app-surface-container whitespace-nowrap cursor-pointer ${priorityMeta.textClass}`}
              >
                <Icon name="flag" size={16} filled={priority !== 'none'} />
                <span>{priorityMeta.label}</span>
              </button>
            </div>

            {/* Recurrence Rule Builder */}
            <RecurrenceEditor
              value={recurrence}
              onChange={setRecurrence}
              variant="desktop"
              referenceDate={dueDate}
            />

            {/* Attachments Dropzone & Queued Files */}
            <div className="flex flex-col gap-gutter-md">
              <div className="flex items-center justify-between">
                <span className="font-title text-title-md text-app-on-surface">
                  Allegati
                </span>
                <span className="font-label text-label-md text-app-on-surface-variant">
                  Max 25 MB per file
                </span>
              </div>

              <div
                onClick={() => fileInputRef.current?.click()}
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDragging(true);
                }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDragging(false);
                  handleFiles(e.dataTransfer.files);
                }}
                className={`p-gutter-lg rounded-md border border-dashed flex flex-wrap items-center justify-between gap-gutter-md transition-colors duration-100 cursor-pointer ${
                  isDragging
                    ? 'border-app-primary bg-app-primary-container/25'
                    : 'border-app-outline-variant bg-app-surface-container-low/60 hover:border-app-primary'
                }`}
              >
                <div className="flex items-center gap-gutter-md">
                  <div className="w-10 h-10 rounded bg-app-primary-container text-app-on-primary-container flex items-center justify-center shrink-0">
                    <Icon name="upload_file" size={20} />
                  </div>
                  <div>
                    <p className="font-label text-label-lg text-app-on-surface">
                      Trascina qui i file
                    </p>
                    <p className="font-label text-label-md text-app-on-surface-variant">
                      PDF, immagini o documenti
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    fileInputRef.current?.click();
                  }}
                  className="px-gutter-md py-gutter-xs rounded border border-app-outline-variant bg-app-surface-container-lowest font-label text-label-md text-app-on-surface whitespace-nowrap hover:bg-app-surface-container cursor-pointer"
                >
                  Sfoglia
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    void handleFiles(e.target.files);
                    e.target.value = '';
                  }}
                />
              </div>

              {attachmentError && (
                <p
                  role="alert"
                  className="px-gutter-md py-gutter-xs rounded border border-app-error/40 bg-app-error-container/20 font-body text-label-md text-app-error"
                >
                  {attachmentError}
                </p>
              )}

              {uploadJobs.length > 0 && (
                <AttachmentUploadStatusList
                  jobs={uploadJobs}
                  compact
                  onCancel={(jobId) => attachmentUploadManager.cancelJob(jobId)}
                  onRetry={() => undefined}
                  onDismiss={(jobId) => attachmentUploadManager.dismissJob(jobId)}
                />
              )}

              {attachments.length > 0 && (
                <div className="flex flex-wrap items-center gap-gutter-sm">
                  {attachments.map((att) => (
                    <span
                      key={att.id}
                      className="inline-flex items-center gap-gutter-sm pl-gutter-md pr-gutter-sm py-gutter-xs rounded-full bg-app-secondary-container text-app-on-secondary-container font-label text-label-md"
                    >
                      <Icon
                        name={
                          att.kind === 'image'
                            ? 'image'
                            : att.kind === 'sheet'
                            ? 'table_chart'
                            : 'description'
                        }
                        size={15}
                      />
                      <span className="truncate max-w-[200px]">
                        {att.name} ({att.sizeLabel})
                      </span>
                      <button
                        type="button"
                        aria-label={`Rimuovi ${att.name}`}
                        disabled={submitting}
                        onClick={() =>
                          setAttachments((prev) => prev.filter((a) => a.id !== att.id))
                        }
                        className="inline-flex items-center justify-center w-4 h-4 rounded-full hover:bg-app-surface-container-highest cursor-pointer disabled:opacity-40"
                      >
                        <Icon name="close" size={14} />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>

          <footer className="px-gutter-xl py-gutter-lg bg-app-surface-container-low border-t border-app-outline-variant flex items-center justify-end gap-gutter-md shrink-0">
            <button
              type="button"
              onClick={() => {
                if (submitting) {
                  submitAbortRef.current?.abort();
                } else {
                  handleRequestClose();
                }
              }}
              className="inline-flex items-center justify-center px-gutter-lg py-gutter-sm rounded bg-app-surface-container-lowest border border-app-outline-variant text-app-on-surface font-label text-label-lg hover:bg-app-surface-container transition-colors cursor-pointer"
            >
              {submitting ? 'Annulla caricamento' : 'Annulla'}
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="inline-flex items-center justify-center gap-gutter-xs px-gutter-lg py-gutter-sm rounded bg-app-primary text-app-on-primary font-label text-label-lg hover:opacity-90 transition-colors cursor-pointer disabled:opacity-60"
            >
              {submitting && <Icon name="sync" size={16} className="animate-spin" />}
              <span>
                {submitting
                  ? attachments.some((a) => Boolean(a.pendingUpload))
                    ? 'Caricamento e salvataggio...'
                    : 'Salvataggio...'
                  : 'Aggiungi attività'}
              </span>
            </button>
          </footer>
        </form>
      </section>
    </div>
  );
};
