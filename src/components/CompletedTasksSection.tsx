import React from 'react';
import { Task, TaskList } from '../types';
import { formatShortDate, TODAY_ISO } from '../utils/taskHelpers';
import { DesktopTaskRow } from './DesktopTaskRow';
import { Icon } from './Icon';

interface CompletedTasksSectionProps {
  tasks: Task[];
  collapsed: boolean;
  onToggleCollapse: () => void;
  variant: 'desktop' | 'mobile';
  listLookup: (id: string | null) => TaskList | null;
  selectedTaskId?: string | null;
  onSelectTask?: (taskId: string) => void;
  onOpenMobileDetail?: (taskId: string) => void;
  onToggleComplete: (taskId: string) => void;
  sectionId?: string;
}

export const CompletedTasksSection: React.FC<CompletedTasksSectionProps> = ({
  tasks,
  collapsed,
  onToggleCollapse,
  variant,
  listLookup,
  selectedTaskId = null,
  onSelectTask,
  onOpenMobileDetail,
  onToggleComplete,
  sectionId,
}) => {
  const reactId = React.useId();
  const panelId = sectionId ? `completed-panel-${sectionId}` : `completed-panel-${reactId}`;

  if (tasks.length === 0) {
    return null;
  }

  const isDesktop = variant === 'desktop';

  return (
    <section
      aria-label={`Attività completate (${tasks.length})`}
      className={
        isDesktop
          ? 'flex flex-col gap-gutter-sm pt-gutter-sm border-t border-app-outline-variant/60'
          : 'flex flex-col gap-gutter-sm pt-gutter-xs'
      }
    >
      <button
        type="button"
        aria-expanded={!collapsed}
        aria-controls={panelId}
        onClick={onToggleCollapse}
        className="group inline-flex items-center justify-between w-full py-1 px-1 -mx-1 rounded text-left hover:bg-app-surface-container-low/70 focus:outline-none focus-visible:ring-1 focus-visible:ring-app-primary transition-colors cursor-pointer"
      >
        <span className="font-title text-label-md text-app-on-surface-variant uppercase tracking-wide tabular-nums">
          Attività completate ({tasks.length})
        </span>
        <Icon
          name="expand_more"
          size={18}
          className={`text-app-on-surface-variant transition-transform duration-200 ease-out ${
            collapsed ? '-rotate-90' : 'rotate-0'
          }`}
        />
      </button>

      <div
        id={panelId}
        aria-hidden={collapsed}
        inert={collapsed || undefined}
        className={`grid transition-[grid-template-rows,opacity] duration-200 ease-out ${
          collapsed
            ? 'grid-rows-[0fr] opacity-0 pointer-events-none invisible'
            : 'grid-rows-[1fr] opacity-100 visible'
        }`}
      >
        <div className="overflow-hidden min-h-0">
          {isDesktop ? (
            <div className="flex flex-col gap-gutter-xs">
              {tasks.map((t) => (
                <DesktopTaskRow
                  key={t.id}
                  task={t}
                  list={listLookup(t.listId)}
                  selected={selectedTaskId === t.id}
                  onSelect={() => onSelectTask?.(t.id)}
                  onToggleComplete={() => onToggleComplete(t.id)}
                />
              ))}
            </div>
          ) : (
            <div className="rounded-md bg-app-surface-container-low border border-app-outline-variant/60 divide-y divide-app-outline-variant/40">
              {tasks.map((t) => {
                const list = listLookup(t.listId);
                return (
                  <div
                    key={t.id}
                    onClick={() => onOpenMobileDetail?.(t.id)}
                    className="p-gutter-md flex items-center gap-gutter-md cursor-pointer"
                  >
                    <button
                      type="button"
                      aria-label={`Riapri ${t.title}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleComplete(t.id);
                      }}
                      className="text-app-success shrink-0 min-w-[24px] min-h-[24px] inline-flex items-center justify-center"
                    >
                      <Icon name="check_circle" size={20} filled />
                    </button>
                    <div className="min-w-0 flex-1">
                      <p className="font-body text-body-md text-app-on-surface-variant line-through truncate">
                        {t.title}
                      </p>
                      {(list || t.dueDate) && (
                        <p className="font-label text-label-md text-app-outline truncate">
                          {[
                            list?.name,
                            t.dueDate && t.dueDate !== TODAY_ISO
                              ? formatShortDate(t.dueDate)
                              : null,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </p>
                      )}
                    </div>
                    {t.recurrence.type !== 'none' && (
                      <span className="ml-auto font-label text-label-md text-app-on-surface-variant shrink-0 max-w-[120px] truncate">
                        {t.recurrence.label}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </section>
  );
};
