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

interface MobileTaskDetailProps {
  task: Task;
  backLabel: string;
  lists: TaskList[];
  onBack: () => void;
  onUpdateTask: (taskId: string, patch: Partial<Task>) => void;
  onToggleComplete: (taskId: string) => void;
  onDeleteTask: (taskId: string) => void;
  onDeleteSeries?: (task: Task) => void;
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

export const MobileTaskDetail: React.FC<MobileTaskDetailProps> = ({
  task,
  backLabel,
  lists,
  onBack,
  onUpdateTask,
  onToggleComplete,
  onDeleteTask,
  onDeleteSeries,
  onDownloadAttachment,
  onAddAttachment,
  onRemoveAttachment,
  downloadingAttachmentIds = {},
  removingAttachmentIds = {},
  attachmentDownloadErrors = {},
}) => {
  const [editingSchedule, setEditingSchedule] = React.useState(false);
  const [editingRecurrence, setEditingRecurrence] = React.useState(false);
  const [addingSubtask, setAddingSubtask] = React.useState(false);
  const [subtaskDraft, setSubtaskDraft] = React.useState('');
  const [showMoreMenu, setShowMoreMenu] = React.useState(false);
  const [notesDraft, setNotesDraft] = React.useState(task.notes);

  const fileInputRef = React.useRef<HTMLInputElement>(null);
  const uploadJobs = useUploadJobs(`task:${task.id}`);
  const activeUploadCount = uploadJobs.filter((j) =>
    isActiveUploadPhase(j.phase)
  ).length;

  React.useEffect(() => {
    setNotesDraft(task.notes);
  }, [task.id, task.notes]);

  const currentList = lists.find((l) => l.id === task.listId) ?? null;
  const listColor = currentList ? getListColorClasses(currentList.color) : null;
  const priorityMeta = getPriorityMeta(task.priority);
  const completedSubtasks = task.subtasks.filter((s) => s.completed).length;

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

  return (
    <div className="min-h-screen flex flex-col bg-app-surface-container-lowest max-w-md mx-auto lg:hidden">
      {/* Contextual Detail Header */}
      <header className="sticky top-0 z-20 bg-app-surface-container-lowest border-b border-app-outline-variant px-page-margin py-gutter-md flex items-center justify-between gap-gutter-sm">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-gutter-xs text-app-on-surface font-label text-label-lg min-h-[44px]"
        >
          <Icon name="arrow_back" size={20} />
          <span>{backLabel}</span>
        </button>

        <div className="flex items-center gap-gutter-sm relative">
          <span className="inline-flex items-center gap-1.5 px-gutter-md py-1 rounded-full bg-app-surface-container-low border border-app-outline-variant font-label text-label-md text-app-on-surface">
            <span
              className={`w-2 h-2 rounded-full ${
                listColor ? listColor.dot : 'bg-app-outline'
              }`}
            />
            {currentList ? currentList.name : 'Inbox'}
          </span>

          <button
            type="button"
            aria-label="Altre azioni"
            onClick={() => setShowMoreMenu((p) => !p)}
            className="inline-flex items-center justify-center w-10 h-10 rounded text-app-on-surface-variant hover:bg-app-surface-container"
          >
            <Icon name="more_horiz" size={20} />
          </button>

          {showMoreMenu && (
            <div className="absolute right-0 top-full mt-1 z-30 w-56 py-1 rounded-md bg-app-surface-container-lowest border border-app-outline-variant shadow-lg flex flex-col">
              <button
                type="button"
                onClick={() => {
                  onUpdateTask(task.id, { priority: cyclePriority(task.priority) });
                  setShowMoreMenu(false);
                }}
                className="px-3 py-2.5 text-left text-body-md text-app-on-surface hover:bg-app-surface-container flex items-center gap-2"
              >
                <Icon name="flag" size={16} className={priorityMeta.textClass} />
                <span>Cambia priorità ({priorityMeta.shortLabel})</span>
              </button>
              {(task.recurrence.type !== 'none' || Boolean(task.recurrenceSeriesId)) &&
                onDeleteSeries && (
                  <button
                    type="button"
                    onClick={() => {
                      setShowMoreMenu(false);
                      onDeleteSeries(task);
                      onBack();
                    }}
                    className="px-3 py-2.5 text-left text-body-md text-app-error hover:bg-app-surface-container flex items-center gap-2"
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
                  onBack();
                }}
                className="px-3 py-2.5 text-left text-body-md text-app-error hover:bg-app-surface-container flex items-center gap-2"
              >
                <Icon name="delete" size={16} />
                <span>Elimina attività</span>
              </button>
            </div>
          )}
        </div>
      </header>

      {/* Main Detail Content */}
      <main className="flex-1 px-page-margin py-gutter-lg flex flex-col gap-gutter-xl pb-24">
        {/* Task Title & Notes */}
        <section className="flex flex-col gap-gutter-md">
          <div className="flex items-start gap-gutter-md">
            <button
              type="button"
              aria-label="Completa attività"
              onClick={() => onToggleComplete(task.id)}
              className={`mt-0.5 shrink-0 ${
                task.completed ? 'text-app-success' : 'text-app-primary'
              }`}
            >
              <Icon
                name={task.completed ? 'check_circle' : 'radio_button_unchecked'}
                size={24}
                filled={task.completed}
              />
            </button>
            <h1
              className={`font-headline text-headline-lg ${
                task.completed
                  ? 'line-through text-app-on-surface-variant'
                  : 'text-app-on-surface'
              }`}
            >
              {task.title}
            </h1>
          </div>
          <div className="pl-9">
            <textarea
              rows={2}
              value={notesDraft}
              placeholder="Aggiungi note..."
              onChange={(e) => setNotesDraft(e.target.value)}
              onBlur={() => {
                if (notesDraft !== task.notes) {
                  onUpdateTask(task.id, { notes: notesDraft });
                }
              }}
              className="w-full bg-transparent border-none p-0 resize-none font-body text-body-md text-app-on-surface-variant placeholder:text-app-outline focus:ring-0 focus:outline-none text-pretty"
            />
          </div>
        </section>

        {/* Schedule & Recurrence Card */}
        <section className="p-gutter-lg rounded-md bg-app-surface-container-low border border-app-outline-variant flex flex-col gap-gutter-md">
          <div className="flex items-center justify-between gap-gutter-sm">
            <button
              type="button"
              onClick={() => setEditingSchedule((p) => !p)}
              className="flex items-center gap-gutter-md text-left min-w-0"
            >
              <Icon name="event" size={20} className="text-app-primary" />
              <div className="min-w-0">
                <p className="font-title text-title-md text-app-on-surface tabular-nums">
                  {formatTaskScheduleLine(task.dueDate, task.dueTime)}
                </p>
                <p className="font-label text-label-md text-app-on-surface-variant">
                  {task.reminder ?? 'Nessun promemoria'} · Tocca per modificare
                </p>
              </div>
            </button>
            <button
              type="button"
              aria-label={priorityMeta.label}
              onClick={() =>
                onUpdateTask(task.id, { priority: cyclePriority(task.priority) })
              }
              className={priorityMeta.textClass}
            >
              <Icon name="flag" size={18} filled={task.priority !== 'none'} />
            </button>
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
                  className="px-2.5 py-1.5 rounded border border-app-outline-variant bg-app-surface-container-lowest text-label-md text-app-on-surface"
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
                  className="px-2.5 py-1.5 rounded border border-app-outline-variant bg-app-surface-container-lowest text-label-md text-app-on-surface tabular-nums"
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
                className="px-2.5 py-2 rounded border border-app-outline-variant bg-app-surface-container-lowest text-label-md text-app-on-surface"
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

          <div className="pt-gutter-md border-t border-app-outline-variant flex items-center justify-between gap-gutter-sm">
            <div className="flex items-center gap-gutter-md min-w-0">
              <Icon name="repeat" size={20} className="text-app-primary" />
              <div className="min-w-0">
                <p className="font-title text-title-md text-app-on-surface truncate">
                  {task.recurrence.type === 'none'
                    ? 'Nessuna ricorrenza'
                    : task.recurrence.label}
                </p>
                {task.recurrence.type !== 'none' && (
                  <p className="font-label text-label-md text-app-on-surface-variant truncate">
                    Prossima occorrenza: {task.recurrence.nextOccurrence ?? '—'}
                  </p>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setEditingRecurrence((p) => !p)}
              className="px-gutter-md py-gutter-xs rounded-full bg-app-surface-container-lowest border border-app-outline-variant text-app-primary font-label text-label-md shrink-0"
            >
              {editingRecurrence ? 'Fine' : 'Modifica'}
            </button>
          </div>

          {editingRecurrence && (
            <RecurrenceEditor
              value={task.recurrence}
              onChange={(nextRule) =>
                onUpdateTask(task.id, { recurrence: nextRule })
              }
              variant="mobile"
              referenceDate={task.dueDate}
            />
          )}
        </section>

        {/* Subtasks Checklist */}
        <section className="flex flex-col gap-gutter-sm">
          <div className="flex items-center justify-between">
            <h2 className="font-title text-title-md text-app-on-surface">
              Sotto-attività ({completedSubtasks}/{task.subtasks.length})
            </h2>
            <button
              type="button"
              onClick={() => setAddingSubtask(true)}
              className="font-label text-label-md text-app-primary"
            >
              + Aggiungi
            </button>
          </div>

          <div className="flex flex-col gap-gutter-xs">
            {task.subtasks.map((sub) => (
              <button
                key={sub.id}
                type="button"
                onClick={() =>
                  onUpdateTask(task.id, {
                    subtasks: task.subtasks.map((s) =>
                      s.id === sub.id ? { ...s, completed: !s.completed } : s
                    ),
                  })
                }
                className="flex items-center gap-gutter-md py-gutter-xs text-left min-h-[40px]"
              >
                <Icon
                  name={sub.completed ? 'check_circle' : 'radio_button_unchecked'}
                  size={20}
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
            ))}
          </div>

          {addingSubtask && (
            <form onSubmit={handleAddSubtask} className="flex items-center gap-2 pt-1">
              <input
                type="text"
                autoFocus
                value={subtaskDraft}
                onChange={(e) => setSubtaskDraft(e.target.value)}
                placeholder="Nuova sotto-attività..."
                className="flex-1 px-3 py-2 rounded border border-app-outline-variant bg-app-surface-container-low text-body-md text-app-on-surface"
              />
              <button
                type="submit"
                className="px-3 py-2 rounded bg-app-primary text-app-on-primary font-label text-label-md"
              >
                Salva
              </button>
            </form>
          )}
        </section>

        {/* Attachments Section */}
        <section className="flex flex-col gap-gutter-md">
          <div className="flex items-center justify-between">
            <h2 className="font-title text-title-md text-app-on-surface">
              Allegati ({task.attachments.length})
            </h2>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-gutter-xs font-label text-label-lg text-app-primary"
            >
              <Icon
                name={activeUploadCount > 0 ? 'sync' : 'upload_file'}
                size={18}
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

          <div className="flex flex-col gap-gutter-sm">
            {task.attachments.map((att) => (
              <AttachmentCard
                key={att.id}
                attachment={att}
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
        </section>
      </main>

      {/* Sticky Bottom Action Bar */}
      <footer className="sticky bottom-0 z-10 bg-app-surface-container-lowest border-t border-app-outline-variant px-page-margin py-gutter-md flex items-center justify-between gap-gutter-md">
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          className="inline-flex items-center gap-gutter-xs font-label text-label-lg text-app-on-surface-variant min-h-[44px]"
        >
          <Icon name="attach_file" size={18} />
          Allega
        </button>

        <button
          type="button"
          onClick={() => {
            onToggleComplete(task.id);
            onBack();
          }}
          className="inline-flex items-center justify-center gap-gutter-sm px-gutter-lg py-gutter-sm rounded bg-app-primary text-app-on-primary font-label text-label-lg min-h-[44px]"
        >
          <Icon name={task.completed ? 'undo' : 'check'} size={18} />
          <span>{task.completed ? 'Riapri attività' : 'Completa attività'}</span>
        </button>
      </footer>
    </div>
  );
};
