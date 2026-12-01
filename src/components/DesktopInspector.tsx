import React from 'react';
import {
  attachmentUploadManager,
  isActiveUploadPhase,
  useUploadJobs,
} from '../services/attachmentUploadManager';
import { AddAttachmentWorkflowOptions } from '../services/firestoreService';
import { Attachment, Task, TaskList } from '../types';
import {
  cyclePriority,
  formatTaskScheduleLine,
  getListColorClasses,
  getLocalTodayIso,
  getPriorityMeta,
} from '../utils/taskHelpers';
import { LEAD_TIME_OPTIONS } from '../utils/overdueUtils';
import { refreshRecurrencePreview } from '../utils/recurrenceEngine';
import { AttachmentCard } from './AttachmentCard';
import { AttachmentUploadStatusList } from './AttachmentUploadStatusList';
import { Icon } from './Icon';
import { RecurrenceEditor } from './RecurrenceEditor';

interface DesktopInspectorProps {
  task: Task | null;
  lists: TaskList[];
  onUpdateTask: (taskId: string, patch: Partial<Task>) => void;
  onToggleComplete: (taskId: string) => void;
  onDeleteTask: (taskId: string) => void;
  onDeleteSeries?: (task: Task) => void;
  onDuplicateTask: (task: Task) => void;
  onDownloadAttachment: (att: Attachment) => void;
  onAddAttachment: (
    task: Task,
    att: Attachment,
    options?: AddAttachmentWorkflowOptions
  ) => Promise<void>;
  onRemoveAttachment: (task: Task, attId: string) => Promise<void>;
  downloadingAttachmentIds?: Record<string, boolean>;
  removingAttachmentIds?: Record<string, boolean>;
  attachmentDownloadErrors?: Record<string, string>;
}

export const DesktopInspector: React.FC<DesktopInspectorProps> = ({
  task,
  lists,
  onUpdateTask,
  onToggleComplete,
  onDeleteTask,
  onDeleteSeries,
  onDuplicateTask,
  onDownloadAttachment,
  onAddAttachment,
  onRemoveAttachment,
  downloadingAttachmentIds = {},
  removingAttachmentIds = {},
  attachmentDownloadErrors = {},
}) => {
  const [editingTitle, setEditingTitle] = React.useState(false);
  const [titleDraft, setTitleDraft] = React.useState('');
  const [notesDraft, setNotesDraft] = React.useState('');
  const [editingSchedule, setEditingSchedule] = React.useState(false);
  const [editingRecurrence, setEditingRecurrence] = React.useState(false);
  const [showListMenu, setShowListMenu] = React.useState(false);
  const [showMoreMenu, setShowMoreMenu] = React.useState(false);
  const [addingSubtask, setAddingSubtask] = React.useState(false);
  const [subtaskDraft, setSubtaskDraft] = React.useState('');
  const [isDraggingFile, setIsDraggingFile] = React.useState(false);

  const fileInputRef = React.useRef<HTMLInputElement>(null);
  const uploadScopeKey = task ? `task:${task.id}` : null;
  const uploadJobs = useUploadJobs(uploadScopeKey);
  const activeUploadCount = uploadJobs.filter((j) =>
    isActiveUploadPhase(j.phase)
  ).length;

  React.useEffect(() => {
    if (task) {
      setTitleDraft(task.title);
      setNotesDraft(task.notes);
      setEditingTitle(false);
      setEditingSchedule(false);
      setEditingRecurrence(false);
      setShowListMenu(false);
      setShowMoreMenu(false);
      setAddingSubtask(false);
      setSubtaskDraft('');
      setIsDraggingFile(false);
    }
  }, [task?.id]);

  React.useEffect(() => {
    if (task && !editingTitle) {
      setTitleDraft(task.title);
      setNotesDraft(task.notes);
    }
  }, [task?.title, task?.notes, editingTitle]);

  if (!task) {
    return (
      <aside
        aria-label="Dettaglio attività selezionata"
        className="hidden lg:flex bg-app-surface-container-lowest p-gutter-xl flex-col items-center justify-center text-center gap-gutter-md min-h-screen"
      >
        <div className="w-12 h-12 rounded-full bg-app-surface-container flex items-center justify-center text-app-outline">
          <Icon name="checklist" size={24} />
        </div>
        <div className="max-w-[240px] flex flex-col gap-gutter-xs">
          <h2 className="font-headline text-title-lg text-app-on-surface">
            Nessuna attività selezionata
          </h2>
          <p className="font-body text-body-md text-app-on-surface-variant">
            Seleziona un’attività dalla lista centrale per gestire scadenze, ricorrenze e allegati.
          </p>
        </div>
      </aside>
    );
  }

  const currentList = lists.find((l) => l.id === task.listId) ?? null;
  const listColor = currentList ? getListColorClasses(currentList.color) : null;
  const priorityMeta = getPriorityMeta(task.priority);

  const commitTitle = () => {
    const trimmed = titleDraft.trim();
    if (trimmed && trimmed !== task.title) {
      onUpdateTask(task.id, { title: trimmed });
    } else {
      setTitleDraft(task.title);
    }
    setEditingTitle(false);
  };

  const commitNotes = () => {
    if (notesDraft !== task.notes) {
      onUpdateTask(task.id, { notes: notesDraft });
    }
  };

  const handleFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList);
    const targetTask = task;
    await attachmentUploadManager.enqueueTaskFiles(
      `task:${targetTask.id}`,
      targetTask.id,
      files,
      async (prepared, controls) => {
        const att: Attachment = {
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
        };
        await onAddAttachment(targetTask, att, controls);
      }
    );
  };

  const handleAddSubtask = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = subtaskDraft.trim();
    if (!trimmed) return;
    onUpdateTask(task.id, {
      subtasks: [
        ...task.subtasks,
        { id: `sub-${Date.now()}`, title: trimmed, completed: false },
      ],
    });
    setSubtaskDraft('');
    setAddingSubtask(false);
  };

  const toggleSubtask = (subId: string) => {
    onUpdateTask(task.id, {
      subtasks: task.subtasks.map((s) =>
        s.id === subId ? { ...s, completed: !s.completed } : s
      ),
    });
  };

  const removeSubtask = (subId: string) => {
    onUpdateTask(task.id, {
      subtasks: task.subtasks.filter((s) => s.id !== subId),
    });
  };

  const completedSubtasks = task.subtasks.filter((s) => s.completed).length;

  return (
    <aside
      aria-label="Dettaglio attività selezionata"
      className="hidden lg:flex bg-app-surface-container-lowest p-gutter-xl flex-col justify-between gap-gutter-xl min-h-screen"
    >
      <div className="flex flex-col gap-gutter-xl">
        {/* Inspector Top Bar */}
        <div className="flex items-center justify-between gap-gutter-sm pb-gutter-md border-b border-app-outline-variant relative">
          <div className="relative">
            <button
              type="button"
              onClick={() => {
                setShowListMenu((p) => !p);
                setShowMoreMenu(false);
              }}
              className="flex items-center gap-gutter-sm px-2 py-1 -ml-2 rounded hover:bg-app-surface-container transition-colors cursor-pointer"
            >
              <span
                className={`w-2.5 h-2.5 rounded-full ${
                  listColor ? listColor.dot : 'bg-app-outline'
                }`}
              />
              <span className="font-label text-label-lg text-app-on-surface">
                {currentList ? currentList.name : 'Posta in arrivo'}
              </span>
              <Icon name="expand_more" size={16} className="text-app-on-surface-variant" />
            </button>

            {showListMenu && (
              <div className="absolute left-0 top-full mt-1 z-20 w-48 py-1 rounded-md bg-app-surface-container-lowest border border-app-outline-variant shadow-lg flex flex-col">
                <button
                  type="button"
                  onClick={() => {
                    onUpdateTask(task.id, { listId: null });
                    setShowListMenu(false);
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
                      onUpdateTask(task.id, { listId: lst.id });
                      setShowListMenu(false);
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

          <div className="flex items-center gap-gutter-xs relative">
            <button
              type="button"
              aria-label={priorityMeta.label}
              title={priorityMeta.label}
              onClick={() =>
                onUpdateTask(task.id, { priority: cyclePriority(task.priority) })
              }
              className={`p-1.5 rounded hover:bg-app-surface-container cursor-pointer ${priorityMeta.textClass}`}
            >
              <Icon name="flag" size={18} filled={task.priority !== 'none'} />
            </button>
            <button
              type="button"
              aria-label="Altre opzioni"
              onClick={() => {
                setShowMoreMenu((p) => !p);
                setShowListMenu(false);
              }}
              className="p-1.5 rounded text-app-on-surface-variant hover:bg-app-surface-container cursor-pointer"
            >
              <Icon name="more_horiz" size={18} />
            </button>

            {showMoreMenu && (
              <div className="absolute right-0 top-full mt-1 z-20 w-56 py-1 rounded-md bg-app-surface-container-lowest border border-app-outline-variant shadow-lg flex flex-col">
                <button
                  type="button"
                  onClick={() => {
                    onDuplicateTask(task);
                    setShowMoreMenu(false);
                  }}
                  className="px-3 py-2 text-left text-body-md text-app-on-surface hover:bg-app-surface-container flex items-center gap-2 cursor-pointer"
                >
                  <Icon name="content_copy" size={16} />
                  <span>Duplica attività</span>
                </button>
                {(task.recurrence.type !== 'none' || Boolean(task.recurrenceSeriesId)) &&
                  onDeleteSeries && (
                    <button
                      type="button"
                      onClick={() => {
                        setShowMoreMenu(false);
                        onDeleteSeries(task);
                      }}
                      className="px-3 py-2 text-left text-body-md text-app-error hover:bg-app-surface-container flex items-center gap-2 cursor-pointer"
                    >
                      <Icon name="delete_sweep" size={16} />
                      <span>Elimina serie ricorrente</span>
                    </button>
                  )}
                <button
                  type="button"
                  onClick={() => {
                    setShowMoreMenu(false);
                    onDeleteTask(task.id);
                  }}
                  className="px-3 py-2 text-left text-body-md text-app-error hover:bg-app-surface-container flex items-center gap-2 cursor-pointer"
                >
                  <Icon name="delete" size={16} />
                  <span>Elimina attività</span>
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Title & Notes */}
        <div className="flex flex-col gap-gutter-sm">
          <div className="flex items-start gap-gutter-md">
            <button
              type="button"
              aria-label={
                task.completed ? 'Segna come da completare' : 'Segna come completata'
              }
              onClick={() => onToggleComplete(task.id)}
              className={`mt-0.5 shrink-0 cursor-pointer ${
                task.completed ? 'text-app-success' : 'text-app-primary'
              }`}
            >
              <Icon
                name={task.completed ? 'check_circle' : 'radio_button_unchecked'}
                size={22}
                filled={task.completed}
              />
            </button>
            {editingTitle ? (
              <input
                type="text"
                autoFocus
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={commitTitle}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitTitle();
                  if (e.key === 'Escape') {
                    setTitleDraft(task.title);
                    setEditingTitle(false);
                  }
                }}
                className="w-full font-headline text-headline-md text-app-on-surface bg-app-surface-container-low rounded px-2 py-0.5 focus:outline-none focus:ring-1 focus:ring-app-primary"
              />
            ) : (
              <h2
                onClick={() => setEditingTitle(true)}
                title="Clicca per modificare il titolo"
                className={`font-headline text-headline-md cursor-text ${
                  task.completed
                    ? 'line-through text-app-on-surface-variant'
                    : 'text-app-on-surface'
                }`}
              >
                {task.title}
              </h2>
            )}
          </div>
          <div className="pl-8">
            <textarea
              rows={2}
              value={notesDraft}
              placeholder="Aggiungi note o dettagli..."
              onChange={(e) => setNotesDraft(e.target.value)}
              onBlur={commitNotes}
              className="w-full bg-transparent border-none p-0 resize-none font-body text-body-md text-app-on-surface-variant placeholder:text-app-outline focus:ring-0 focus:outline-none text-pretty"
            />
          </div>
        </div>

        {/* Schedule & Recurrence Box */}
        <div className="p-gutter-md rounded-md bg-app-surface-container-low border border-app-outline-variant flex flex-col gap-gutter-md">
          <div className="flex items-center justify-between gap-gutter-sm">
            <button
              type="button"
              onClick={() => setEditingSchedule((p) => !p)}
              className="flex items-center gap-gutter-sm font-label text-label-lg text-app-on-surface hover:text-app-primary transition-colors cursor-pointer"
            >
              <Icon name="event" size={18} className="text-app-primary" />
              <span className="tabular-nums">
                {formatTaskScheduleLine(task.dueDate, task.dueTime)}
              </span>
            </button>
            <span className="font-label text-label-md text-app-on-surface-variant truncate">
              {task.reminder ?? 'Nessun promemoria'}
            </span>
          </div>

          {editingSchedule && (
            <div className="pt-gutter-sm border-t border-app-outline-variant flex flex-col gap-2">
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="date"
                  value={task.dueDate ?? ''}
                  onChange={(e) => {
                    const nextDue = e.target.value || null;
                    onUpdateTask(task.id, {
                      dueDate: nextDue,
                      ...(task.recurrence.type !== 'none'
                        ? { recurrence: refreshRecurrencePreview(task.recurrence, nextDue) }
                        : {}),
                    });
                  }}
                  className="px-2 py-1 rounded border border-app-outline-variant bg-app-surface-container-lowest text-label-md text-app-on-surface"
                />
                <input
                  type="time"
                  value={task.dueTime ?? ''}
                  onChange={(e) =>
                    onUpdateTask(task.id, {
                      dueTime: e.target.value || undefined,
                      dueDate: task.dueDate ?? getLocalTodayIso(),
                    })
                  }
                  className="px-2 py-1 rounded border border-app-outline-variant bg-app-surface-container-lowest text-label-md text-app-on-surface tabular-nums"
                />
              </div>
              <select
                aria-label="Promemoria attività"
                value={task.reminder ?? ''}
                onChange={(e) =>
                  onUpdateTask(task.id, {
                    reminder: e.target.value || undefined,
                  })
                }
                className="px-2 py-1.5 rounded border border-app-outline-variant bg-app-surface-container-lowest text-label-md text-app-on-surface"
              >
                <option value="">Nessun promemoria</option>
                {LEAD_TIME_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.taskReminderLabel}>
                    {opt.taskReminderLabel}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="pt-gutter-sm border-t border-app-outline-variant flex items-center justify-between gap-gutter-sm">
            <div className="flex items-center gap-gutter-sm min-w-0">
              <Icon name="repeat" size={18} className="text-app-primary" />
              <div className="flex flex-col min-w-0">
                <span className="font-label text-label-lg text-app-on-surface truncate">
                  {task.recurrence.type === 'none'
                    ? 'Nessuna ricorrenza'
                    : task.recurrence.label}
                </span>
                {task.recurrence.type !== 'none' && (
                  <span className="font-label text-label-md text-app-on-surface-variant truncate">
                    Prossima: {task.recurrence.nextOccurrence ?? '—'} •{' '}
                    {task.recurrence.endCondition ?? 'Nessuna scadenza'}
                  </span>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setEditingRecurrence((p) => !p)}
              className="inline-flex items-center gap-gutter-xs px-gutter-md py-gutter-xs rounded-full bg-app-surface-container-lowest border border-app-outline-variant text-app-primary font-label text-label-md hover:bg-app-surface-container transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <span>{editingRecurrence ? 'Fine' : 'Modifica'}</span>
            </button>
          </div>

          {editingRecurrence && (
            <div className="pt-gutter-xs">
              <RecurrenceEditor
                value={task.recurrence}
                onChange={(nextRule) =>
                  onUpdateTask(task.id, { recurrence: nextRule })
                }
                variant="compact"
                referenceDate={task.dueDate}
              />
            </div>
          )}
        </div>

        {/* Subtasks Checklist */}
        <div className="flex flex-col gap-gutter-sm">
          <div className="flex items-center justify-between">
            <h3 className="font-title text-title-md text-app-on-surface">
              Sotto-attività ({completedSubtasks}/{task.subtasks.length})
            </h3>
            <button
              type="button"
              onClick={() => setAddingSubtask(true)}
              className="font-label text-label-md text-app-primary hover:underline cursor-pointer"
            >
              + Aggiungi
            </button>
          </div>

          {task.subtasks.length > 0 && (
            <div className="flex flex-col gap-gutter-xs">
              {task.subtasks.map((sub) => (
                <div
                  key={sub.id}
                  className="flex items-center gap-gutter-sm py-1 group"
                >
                  <button
                    type="button"
                    onClick={() => toggleSubtask(sub.id)}
                    className="flex items-center gap-gutter-md flex-1 text-left cursor-pointer"
                  >
                    <Icon
                      name={sub.completed ? 'check_circle' : 'radio_button_unchecked'}
                      size={18}
                      filled={sub.completed}
                      className={
                        sub.completed ? 'text-app-success' : 'text-app-outline'
                      }
                    />
                    <span
                      className={`font-body text-body-md ${
                        sub.completed
                          ? 'text-app-on-surface-variant line-through'
                          : 'text-app-on-surface'
                      }`}
                    >
                      {sub.title}
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-label={`Rimuovi ${sub.title}`}
                    onClick={() => removeSubtask(sub.id)}
                    className="opacity-0 group-hover:opacity-100 text-app-outline hover:text-app-error p-1 cursor-pointer transition-opacity"
                  >
                    <Icon name="close" size={14} />
                  </button>
                </div>
              ))}
            </div>
          )}

          {addingSubtask && (
            <form onSubmit={handleAddSubtask} className="flex items-center gap-2 pt-1">
              <input
                type="text"
                autoFocus
                value={subtaskDraft}
                onChange={(e) => setSubtaskDraft(e.target.value)}
                placeholder="Nuova sotto-attività..."
                className="flex-1 px-2.5 py-1.5 rounded border border-app-outline-variant bg-app-surface-container-low text-body-md text-app-on-surface placeholder:text-app-outline focus:border-app-primary focus:outline-none"
              />
              <button
                type="submit"
                className="px-3 py-1.5 rounded bg-app-primary text-app-on-primary font-label text-label-md cursor-pointer"
              >
                Salva
              </button>
              <button
                type="button"
                onClick={() => {
                  setAddingSubtask(false);
                  setSubtaskDraft('');
                }}
                className="px-2 py-1.5 rounded text-label-md text-app-on-surface-variant hover:bg-app-surface-container cursor-pointer"
              >
                Annulla
              </button>
            </form>
          )}
        </div>

        {/* Attachments Section */}
        <div
          className="flex flex-col gap-gutter-md"
          onDragOver={(e) => {
            e.preventDefault();
            setIsDraggingFile(true);
          }}
          onDragLeave={() => setIsDraggingFile(false)}
          onDrop={(e) => {
            e.preventDefault();
            setIsDraggingFile(false);
            void handleFiles(e.dataTransfer.files);
          }}
        >
          <div className="flex items-center justify-between">
            <h3 className="font-title text-title-md text-app-on-surface">
              Allegati ({task.attachments.length})
            </h3>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-gutter-xs font-label text-label-lg text-app-primary hover:underline cursor-pointer"
            >
              <Icon
                name={activeUploadCount > 0 ? 'sync' : 'upload_file'}
                size={16}
                className={activeUploadCount > 0 ? 'animate-spin' : undefined}
              />
              {activeUploadCount > 0
                ? `Allega (${activeUploadCount} in corso)`
                : 'Allega file'}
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

          <AttachmentUploadStatusList
            jobs={uploadJobs}
            compact
            onCancel={(jobId) => attachmentUploadManager.cancelJob(jobId)}
            onRetry={(jobId) => attachmentUploadManager.retryJob(jobId)}
            onDismiss={(jobId) => attachmentUploadManager.dismissJob(jobId)}
          />

          {task.attachments.length === 0 ? (
            <div
              onClick={() => fileInputRef.current?.click()}
              className={`p-gutter-md rounded border border-dashed text-center cursor-pointer transition-colors ${
                isDraggingFile
                  ? 'border-app-primary bg-app-primary-container/20'
                  : 'border-app-outline-variant bg-app-surface-container-low/50 hover:border-app-primary'
              }`}
            >
              <p className="font-label text-label-md text-app-on-surface-variant">
                Nessun allegato. Clicca o trascina qui un file.
              </p>
            </div>
          ) : (
            <div className="flex flex-col gap-gutter-sm">
              {task.attachments.map((att) => (
                <AttachmentCard
                  key={att.id}
                  attachment={att}
                  size="compact"
                  busy={Boolean(
                    downloadingAttachmentIds[att.id] ||
                      removingAttachmentIds[att.id]
                  )}
                  errorMessage={attachmentDownloadErrors[att.id] ?? null}
                  onDownload={onDownloadAttachment}
                  onRemove={(attId) => {
                    void onRemoveAttachment(task, attId);
                  }}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Bottom Metadata */}
      <div className="pt-gutter-md border-t border-app-outline-variant flex items-center justify-between text-app-on-surface-variant">
        <span className="font-label text-label-md">
          Creata {task.createdAtLabel}
        </span>
        <span className="font-label text-label-md tabular-nums">
          {task.subtasks.length} sotto-attività
        </span>
      </div>
    </aside>
  );
};
