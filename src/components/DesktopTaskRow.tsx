import React from 'react';
import { Task, TaskList } from '../types';
import {
  formatTaskDueDateTime,
  getListColorClasses,
  getPriorityMeta,
  isOverdue,
} from '../utils/taskHelpers';
import { Icon } from './Icon';

interface DesktopTaskRowProps {
  task: Task;
  list: TaskList | null;
  selected: boolean;
  onSelect: () => void;
  onToggleComplete: () => void;
  variant?: 'default' | 'overdue';
  now?: Date;
}

export const DesktopTaskRow: React.FC<DesktopTaskRowProps> = ({
  task,
  list,
  selected,
  onSelect,
  onToggleComplete,
  variant = 'default',
  now,
}) => {
  const overdue = variant === 'overdue' || isOverdue(task, now);
  const priorityMeta = getPriorityMeta(task.priority);
  const listColor = list ? getListColorClasses(list.color) : null;
  const attCount = Math.max(task.attachments.length, task.attachmentCount ?? 0);
  const dueDateTimeLabel = formatTaskDueDateTime(task.dueDate, task.dueTime);

  if (task.completed) {
    return (
      <div
        onClick={onSelect}
        className={`flex items-center gap-gutter-md py-gutter-sm px-gutter-md rounded-md cursor-pointer transition-colors duration-100 ${
          selected
            ? 'bg-app-primary-container/25 border border-app-primary/30'
            : 'hover:bg-app-surface-container-low border border-transparent'
        }`}
      >
        <button
          type="button"
          aria-label={`Segna come non completata: ${task.title}`}
          onClick={(e) => {
            e.stopPropagation();
            onToggleComplete();
          }}
          className="text-app-success shrink-0 cursor-pointer"
        >
          <Icon name="check_circle" size={20} filled />
        </button>
        <span className="font-body text-body-md text-app-on-surface-variant line-through truncate">
          {task.title}
        </span>
        {(dueDateTimeLabel || task.recurrence.type !== 'none') && (
          <div className="ml-auto flex items-center gap-gutter-sm shrink-0 whitespace-nowrap">
            {dueDateTimeLabel && (
              <span className="font-label text-label-md text-app-outline tabular-nums">
                {dueDateTimeLabel}
              </span>
            )}
            {task.recurrence.type !== 'none' && (
              <span className="font-label text-label-md text-app-on-surface-variant">
                {task.recurrence.label}
              </span>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      onClick={onSelect}
      className={`flex items-start gap-gutter-md py-gutter-md px-gutter-md rounded-md cursor-pointer transition-colors duration-100 ${
        selected
          ? 'bg-app-primary-container/35 border border-app-primary/30'
          : 'border border-transparent hover:bg-app-surface-container-low'
      }`}
    >
      <button
        type="button"
        aria-label={`Completa ${task.title}`}
        onClick={(e) => {
          e.stopPropagation();
          onToggleComplete();
        }}
        className={`mt-0.5 shrink-0 hover:opacity-80 cursor-pointer ${
          overdue ? 'text-app-error' : priorityMeta.checkClass
        }`}
      >
        <Icon name="radio_button_unchecked" size={20} />
      </button>

      <div className="min-w-0 flex-1 flex flex-col gap-gutter-xs">
        <div className="flex items-center justify-between gap-gutter-sm">
          <span
            className={`${
              selected ? 'font-title text-title-md' : 'font-body text-body-md'
            } text-app-on-surface truncate`}
          >
            {task.title}
          </span>
          <span
            className={`font-label text-label-md shrink-0 whitespace-nowrap ${
              overdue
                ? 'text-app-on-surface-variant'
                : listColor
                ? listColor.text
                : 'text-app-on-surface-variant'
            }`}
          >
            {list ? list.name : 'Inbox'}
          </span>
        </div>

        {(dueDateTimeLabel ||
          task.recurrence.type !== 'none' ||
          attCount > 0 ||
          task.subtasks.length > 0) && (
          <div className="flex flex-wrap items-center gap-gutter-sm">
            {dueDateTimeLabel && (
              <span
                className={`inline-flex items-center gap-1 font-label text-label-md tabular-nums whitespace-nowrap ${
                  overdue
                    ? 'text-app-error'
                    : selected
                    ? 'text-app-primary'
                    : 'text-app-on-surface-variant'
                }`}
              >
                <Icon
                  name={overdue ? 'event' : task.dueTime ? 'schedule' : 'event'}
                  size={14}
                />
                {dueDateTimeLabel}
              </span>
            )}

            {task.recurrence.type !== 'none' && (
              <span
                className={`inline-flex items-center gap-1 px-gutter-sm py-0.5 rounded-full font-label text-label-md whitespace-nowrap ${
                  selected
                    ? 'bg-app-primary-container text-app-on-primary-container'
                    : 'bg-app-surface-container text-app-primary'
                }`}
              >
                <Icon name="repeat" size={13} />
                {task.recurrence.label}
              </span>
            )}

            {attCount > 0 && (
              <span
                className={`inline-flex items-center gap-1 px-gutter-sm py-0.5 rounded-full font-label text-label-md whitespace-nowrap ${
                  selected
                    ? 'bg-app-surface-container-lowest border border-app-outline-variant text-app-on-surface'
                    : 'bg-app-surface-container text-app-on-surface-variant'
                }`}
              >
                <Icon name="attach_file" size={13} />
                {attCount} {attCount === 1 ? 'allegato' : 'allegati'}
              </span>
            )}

            {task.subtasks.length > 0 && (
              <span className="inline-flex items-center gap-1 font-label text-label-md text-app-on-surface-variant tabular-nums">
                <Icon name="checklist" size={14} />
                {task.subtasks.filter((s) => s.completed).length}/{task.subtasks.length}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
