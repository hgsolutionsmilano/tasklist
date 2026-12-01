import React from 'react';
import { Task, TaskList } from '../types';
import {
  formatTaskDueDateTime,
  getListColorClasses,
  getPriorityMeta,
  isOverdue,
} from '../utils/taskHelpers';
import { Icon } from './Icon';

interface MobileTaskRowProps {
  task: Task;
  list: TaskList | null;
  onOpen: () => void;
  onToggleComplete: () => void;
  isFirstHighlight?: boolean;
  now?: Date;
}

export const MobileTaskRow: React.FC<MobileTaskRowProps> = ({
  task,
  list,
  onOpen,
  onToggleComplete,
  isFirstHighlight = false,
  now,
}) => {
  const overdue = isOverdue(task, now);
  const priorityMeta = getPriorityMeta(task.priority);
  const listColor = list ? getListColorClasses(list.color) : null;
  const attCount = Math.max(task.attachments.length, task.attachmentCount ?? 0);
  const dueDateTimeLabel = formatTaskDueDateTime(task.dueDate, task.dueTime);

  return (
    <div
      onClick={onOpen}
      className="p-gutter-md flex items-start gap-gutter-sm cursor-pointer active:bg-app-surface-container-low transition-colors"
    >
      <button
        type="button"
        aria-label={`Completa ${task.title}`}
        onClick={(e) => {
          e.stopPropagation();
          onToggleComplete();
        }}
        className={`min-w-[44px] min-h-[44px] -m-2.5 flex items-center justify-center shrink-0 ${
          overdue ? 'text-app-error' : priorityMeta.checkClass
        }`}
      >
        <Icon name="radio_button_unchecked" size={20} />
      </button>

      <div className="min-w-0 flex-1 flex flex-col gap-gutter-xs">
        <p
          className={`${
            isFirstHighlight ? 'font-title text-title-md' : 'font-body text-body-md'
          } text-app-on-surface`}
        >
          {task.title}
        </p>

        <div className="flex flex-wrap items-center gap-gutter-sm">
          {dueDateTimeLabel && (
            <span
              className={`font-label text-label-md tabular-nums whitespace-nowrap ${
                overdue
                  ? 'text-app-error'
                  : isFirstHighlight
                  ? 'text-app-primary'
                  : 'text-app-on-surface-variant'
              }`}
            >
              {dueDateTimeLabel}
            </span>
          )}

          {task.recurrence.type !== 'none' && (
            <span
              className={`inline-flex items-center gap-1 px-gutter-sm py-0.5 rounded-full font-label text-label-md whitespace-nowrap ${
                isFirstHighlight
                  ? 'bg-app-primary-container text-app-on-primary-container'
                  : 'bg-app-surface-container text-app-primary'
              }`}
            >
              <Icon name="repeat" size={13} />
              {task.recurrence.label}
            </span>
          )}

          {attCount > 0 && (
            <span className="inline-flex items-center gap-1 font-label text-label-md text-app-on-surface-variant tabular-nums">
              <Icon name="attach_file" size={14} />
              {task.recurrence.type === 'none' && !overdue
                ? `${attCount} ${attCount === 1 ? 'allegato' : 'allegati'}`
                : attCount}
            </span>
          )}

          {(overdue || (task.recurrence.type === 'none' && !task.dueTime)) && (
            <span
              className={`ml-auto font-label text-label-md ${
                overdue
                  ? 'text-app-on-surface-variant'
                  : listColor
                  ? listColor.text
                  : 'text-app-on-surface-variant'
              }`}
            >
              {list ? list.name : 'Inbox'}
            </span>
          )}
        </div>
      </div>
    </div>
  );
};
