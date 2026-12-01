import React from 'react';
import { Attachment, Priority, RecurrenceRule, Task, TaskList } from '../types';
import {
  addDaysIso,
  buildRecurrenceLabel,
  cyclePriority,
  formatFileSize,
  formatTaskScheduleLine,
  getListColorClasses,
  getPriorityMeta,
  inferAttachmentKind,
  TODAY_ISO,
} from '../utils/taskHelpers';
import { Icon } from './Icon';
import { RecurrenceEditor } from './RecurrenceEditor';

interface QuickAddMobileSheetProps {
  open: boolean;
  lists: TaskList[];
  defaultListId: string | null;
  defaultDueDate: string | null;
  onClose: () => void;
  onCreateTask: (task: Omit<Task, 'id' | 'createdAtLabel'>) => void;
}

export const QuickAddMobileSheet: React.FC<QuickAddMobileSheetProps> = ({
  open,
  lists,
  defaultListId,
  defaultDueDate,
  onClose,
  onCreateTask,
}) => {
  const [title, setTitle] = React.useState('');
  const [notes, setNotes] = React.useState('');
  const [dueDate, setDueDate] = React.useState<string | null>(defaultDueDate ?? TODAY_ISO);
  const [dueTime, setDueTime] = React.useState<string>('17:00');
  const [listId, setListId] = React.useState<string | null>(defaultListId ?? 'lavoro');
  const [priority, setPriority] = React.useState<Priority>('medium');
  const [recurrence, setRecurrence] = React.useState<RecurrenceRule>(
    buildRecurrenceLabel('none')
  );
  const [attachments, setAttachments] = React.useState<Attachment[]>([]);
  const [showDateEditor, setShowDateEditor] = React.useState(false);

  const fileInputRef = React.useRef<HTMLInputElement>(null);
  const titleInputRef = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    if (open) {
      setTitle('');
      setNotes('');
      setDueDate(defaultDueDate ?? TODAY_ISO);
      setDueTime('17:00');
      setListId(defaultListId ?? 'lavoro');
      setPriority('medium');
      setRecurrence(buildRecurrenceLabel('none'));
      setAttachments([]);
      setShowDateEditor(false);
      setTimeout(() => titleInputRef.current?.focus(), 60);
    }
  }, [open, defaultListId, defaultDueDate]);

  if (!open) return null;

  const currentList = lists.find((l) => l.id === listId) ?? null;
  const priorityMeta = getPriorityMeta(priority);

  const cycleList = () => {
    const ids: Array<string | null> = [...lists.map((l) => l.id), null];
    const idx = ids.indexOf(listId);
    setListId(ids[(idx + 1) % ids.length]);
  };

  const handleFiles = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    Array.from(fileList).forEach((file) => {
      const kind = inferAttachmentKind(file.name);
      const baseAtt: Attachment = {
        id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: file.name,
        sizeBytes: file.size,
        sizeLabel: formatFileSize(file.size),
        kind,
        previewText: `File locale allegato: ${file.name} (${formatFileSize(file.size)})`,
      };
      if (kind === 'image') {
        const reader = new FileReader();
        reader.onload = () => {
          setAttachments((prev) => [
            ...prev,
            { ...baseAtt, dataUrl: typeof reader.result === 'string' ? reader.result : undefined },
          ]);
        };
        reader.readAsDataURL(file);
      } else {
        setAttachments((prev) => [...prev, baseAtt]);
      }
    });
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = title.trim();
    if (!trimmed) {
      titleInputRef.current?.focus();
      return;
    }
    onCreateTask({
      title: trimmed,
      notes: notes.trim(),
      completed: false,
      dueDate,
      dueTime: dueDate ? dueTime || undefined : undefined,
      reminder: dueDate && dueTime ? 'Promemoria 15 min prima' : undefined,
      listId,
      priority,
      recurrence,
      subtasks: [],
      attachments,
    });
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-app-inverse-surface/35 flex flex-col justify-end lg:hidden"
      onClick={onClose}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="mobile-quick-add-title"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md mx-auto rounded-t-xl bg-app-surface-container-lowest border-t border-app-outline-variant shadow-[0_-8px_32px_rgba(13,14,18,0.12)] px-page-margin pt-gutter-md pb-gutter-xl flex flex-col gap-gutter-lg max-h-[90vh] overflow-y-auto"
      >
        {/* Sheet Handle */}
        <div className="w-10 h-1 rounded-full bg-app-outline-variant mx-auto shrink-0" />

        {/* Header */}
        <div className="flex items-center justify-between">
          <h2
            id="mobile-quick-add-title"
            className="font-headline text-headline-md text-app-on-surface"
          >
            Nuova attività
          </h2>
          <button
            type="button"
            aria-label="Chiudi"
            onClick={onClose}
            className="w-9 h-9 inline-flex items-center justify-center rounded text-app-on-surface-variant"
          >
            <Icon name="close" size={20} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-col gap-gutter-lg">
          {/* Input Title & Notes */}
          <div className="flex flex-col gap-gutter-xs">
            <input
              ref={titleInputRef}
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Cosa devi fare?"
              className="w-full border-none p-0 bg-transparent font-title text-title-lg text-app-on-surface placeholder:text-app-outline focus:ring-0 focus:outline-none"
            />
            <input
              type="text"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Aggiungi note..."
              className="w-full border-none p-0 bg-transparent font-body text-body-md text-app-on-surface-variant placeholder:text-app-outline focus:ring-0 focus:outline-none"
            />
          </div>

          {/* Quick Metadata Pills */}
          <div className="flex flex-col gap-gutter-sm">
            <div className="flex flex-wrap items-center gap-gutter-sm">
              <button
                type="button"
                onClick={() => setShowDateEditor((p) => !p)}
                className="inline-flex items-center gap-gutter-xs px-gutter-md py-gutter-xs rounded-full bg-app-primary-container text-app-on-primary-container font-label text-label-md whitespace-nowrap"
              >
                <Icon name="today" size={15} />
                <span>{formatTaskScheduleLine(dueDate, dueTime)}</span>
              </button>
              <button
                type="button"
                onClick={cycleList}
                className="inline-flex items-center gap-gutter-xs px-gutter-md py-gutter-xs rounded-full border border-app-outline-variant bg-app-surface-container-lowest text-app-on-surface font-label text-label-md whitespace-nowrap"
              >
                <span
                  className={`w-2 h-2 rounded-full ${
                    currentList ? getListColorClasses(currentList.color).dot : 'bg-app-outline'
                  }`}
                />
                <span>{currentList ? currentList.name : 'Inbox'}</span>
              </button>
              <button
                type="button"
                onClick={() => setPriority((p) => cyclePriority(p))}
                className={`inline-flex items-center gap-gutter-xs px-gutter-md py-gutter-xs rounded-full border border-app-outline-variant bg-app-surface-container-lowest font-label text-label-md whitespace-nowrap ${priorityMeta.textClass}`}
              >
                <Icon name="flag" size={15} filled={priority !== 'none'} />
                <span>{priorityMeta.shortLabel}</span>
              </button>
            </div>

            {showDateEditor && (
              <div className="p-gutter-sm rounded-md bg-app-surface-container-low border border-app-outline-variant flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setDueDate(TODAY_ISO)}
                  className="px-2.5 py-1 rounded text-label-md bg-app-surface-container-lowest border border-app-outline-variant text-app-on-surface"
                >
                  Oggi
                </button>
                <button
                  type="button"
                  onClick={() => setDueDate(addDaysIso(TODAY_ISO, 1))}
                  className="px-2.5 py-1 rounded text-label-md bg-app-surface-container-lowest border border-app-outline-variant text-app-on-surface"
                >
                  Domani
                </button>
                <input
                  type="date"
                  value={dueDate ?? ''}
                  onChange={(e) => setDueDate(e.target.value || null)}
                  className="px-2 py-1 rounded border border-app-outline-variant bg-app-surface-container-lowest text-label-md text-app-on-surface"
                />
                <input
                  type="time"
                  value={dueTime}
                  onChange={(e) => setDueTime(e.target.value)}
                  className="px-2 py-1 rounded border border-app-outline-variant bg-app-surface-container-lowest text-label-md text-app-on-surface tabular-nums"
                />
              </div>
            )}
          </div>

          {/* Recurrence Selector */}
          <RecurrenceEditor value={recurrence} onChange={setRecurrence} variant="mobile" />

          {/* Attachments Strip */}
          <div className="flex flex-col gap-gutter-sm">
            <div className="flex items-center justify-between">
              <span className="font-title text-title-md text-app-on-surface">
                Allegati
              </span>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-gutter-xs font-label text-label-md text-app-primary"
              >
                <Icon name="attach_file" size={16} />
                Aggiungi file
              </button>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => {
                  handleFiles(e.target.files);
                  e.target.value = '';
                }}
              />
            </div>
            {attachments.length > 0 && (
              <div className="flex flex-wrap gap-gutter-xs">
                {attachments.map((att) => (
                  <span
                    key={att.id}
                    className="inline-flex items-center gap-gutter-xs pl-gutter-md pr-gutter-sm py-gutter-xs rounded-full bg-app-secondary-container text-app-on-secondary-container font-label text-label-md"
                  >
                    <Icon
                      name={att.kind === 'image' ? 'image' : 'description'}
                      size={14}
                    />
                    <span className="truncate max-w-[160px]">{att.name}</span>
                    <button
                      type="button"
                      aria-label={`Rimuovi ${att.name}`}
                      onClick={() =>
                        setAttachments((prev) => prev.filter((a) => a.id !== att.id))
                      }
                      className="inline-flex items-center justify-center w-4 h-4 rounded-full"
                    >
                      <Icon name="close" size={14} />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* Primary Submit */}
          <button
            type="submit"
            className="w-full inline-flex items-center justify-center gap-gutter-sm px-gutter-lg py-gutter-md rounded bg-app-primary text-app-on-primary font-label text-label-lg"
          >
            <span>Salva attività</span>
          </button>
        </form>
      </section>
    </div>
  );
};
