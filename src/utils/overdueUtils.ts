import { NotificationLeadTime, Task } from '../types';
import {
  formatIsoDateParts,
  isValidIsoDateString,
  parseIsoDateParts,
} from './recurrenceEngine';

const ITALIAN_DAYS_SHORT = ['Dom', 'Lun', 'Mar', 'Mer', 'Gio', 'Ven', 'Sab'];
const ITALIAN_MONTHS_SHORT = [
  'Gen',
  'Feb',
  'Mar',
  'Apr',
  'Mag',
  'Giu',
  'Lug',
  'Ago',
  'Set',
  'Ott',
  'Nov',
  'Dic',
];

export function normalizeDueTimeStrict(dueTime: string | null | undefined): string {
  if (typeof dueTime !== 'string') return '';
  const trimmed = dueTime.trim();
  if (!trimmed) return '';
  const match = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(trimmed);
  if (!match) return '';
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return '';
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return '';
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

export function getLocalTodayIso(now: Date = new Date()): string {
  return formatIsoDateParts(
    now.getFullYear(),
    now.getMonth() + 1,
    now.getDate()
  );
}

export function getLocalTimeHHmm(now: Date = new Date()): string {
  return `${String(now.getHours()).padStart(2, '0')}:${String(
    now.getMinutes()
  ).padStart(2, '0')}`;
}

export function formatLocalHeaderDate(now: Date = new Date()): string {
  return `${ITALIAN_DAYS_SHORT[now.getDay()]} ${now.getDate()} ${
    ITALIAN_MONTHS_SHORT[now.getMonth()]
  }`;
}

/**
 * Evaluates whether an activity is currently overdue based on local calendar/time:
 * - Completed, deleted, or undated tasks (`dueDate === null`) are NEVER overdue.
 * - With `dueTime`: overdue strictly after local `YYYY-MM-DD HH:mm:00.000`.
 * - Date-only (no `dueTime`): overdue ONLY AFTER the end of that local calendar day (`todayLocalIso > dueDate`).
 */
export function isTaskOverdue(
  task: Pick<Task, 'completed' | 'dueDate' | 'dueTime'> & { deleted?: boolean },
  now: Date = new Date()
): boolean {
  if (task.completed || task.deleted) return false;
  if (!isValidIsoDateString(task.dueDate)) return false;

  const { year, month, day } = parseIsoDateParts(task.dueDate);
  const timePart = normalizeDueTimeStrict(task.dueTime);

  if (timePart) {
    const [hours, minutes] = timePart.split(':').map(Number);
    const dueLocalInstant = new Date(year, month - 1, day, hours, minutes, 0, 0);
    return now.getTime() > dueLocalInstant.getTime();
  }

  const localTodayIso = getLocalTodayIso(now);
  return localTodayIso > task.dueDate;
}

/**
 * Counts real overdue tasks from Firestore state.
 * Subtasks are never counted separately; completed historical recurring occurrences are excluded.
 */
export function countOverdueTasks(
  tasks: Array<
    Pick<Task, 'id' | 'completed' | 'dueDate' | 'dueTime'> & { deleted?: boolean }
  >,
  now: Date = new Date()
): number {
  const seen = new Set<string>();
  let count = 0;
  for (const task of tasks) {
    if (seen.has(task.id)) continue;
    seen.add(task.id);
    if (isTaskOverdue(task, now)) {
      count++;
    }
  }
  return count;
}

/**
 * Computes delay in milliseconds until the next overdue state boundary (midnight or next minute),
 * capped to 60_000ms so clock skew or device sleep resumes promptly.
 */
export function computeNextOverdueTickDelayMs(now: Date = new Date()): number {
  const nextMinute = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    now.getHours(),
    now.getMinutes() + 1,
    0,
    50
  );
  const diff = nextMinute.getTime() - now.getTime();
  return Math.max(1000, Math.min(60_000, diff));
}

export const LEAD_TIME_OPTIONS: Array<{
  value: NotificationLeadTime;
  label: string;
  taskReminderLabel: string;
  minutes: number;
}> = [
  {
    value: 'at_due',
    label: 'Alla scadenza',
    taskReminderLabel: 'Alla scadenza',
    minutes: 0,
  },
  {
    value: '5m',
    label: '5 minuti prima',
    taskReminderLabel: 'Promemoria 5 min prima',
    minutes: 5,
  },
  {
    value: '15m',
    label: '15 minuti prima',
    taskReminderLabel: 'Promemoria 15 min prima',
    minutes: 15,
  },
  {
    value: '30m',
    label: '30 minuti prima',
    taskReminderLabel: 'Promemoria 30 min prima',
    minutes: 30,
  },
  {
    value: '1h',
    label: '1 ora prima',
    taskReminderLabel: 'Promemoria 1 ora prima',
    minutes: 60,
  },
  {
    value: '1d',
    label: '1 giorno prima',
    taskReminderLabel: 'Promemoria 1 giorno prima',
    minutes: 1440,
  },
];

export function leadTimeToMinutes(leadTime: NotificationLeadTime): number {
  return LEAD_TIME_OPTIONS.find((o) => o.value === leadTime)?.minutes ?? 15;
}

export function leadTimeToTaskReminderLabel(leadTime: NotificationLeadTime): string {
  return (
    LEAD_TIME_OPTIONS.find((o) => o.value === leadTime)?.taskReminderLabel ??
    'Promemoria 15 min prima'
  );
}

export function parseTaskReminderMinutes(
  reminder: string | null | undefined,
  fallbackLeadTime: NotificationLeadTime = '15m'
): number | null {
  if (!reminder || !reminder.trim()) {
    return leadTimeToMinutes(fallbackLeadTime);
  }
  const lower = reminder.trim().toLowerCase();
  if (lower.includes('nessun') || lower === 'none' || lower === 'disattivato') {
    return null;
  }
  if (lower.includes('alla scadenza') || lower === 'at_due') {
    return 0;
  }
  const minMatch = /(\d{1,4})\s*min/.exec(lower);
  if (minMatch) return Number(minMatch[1]);
  const hourMatch = /(\d{1,3})\s*(?:ora|ore|h\b)/.exec(lower);
  if (hourMatch) return Number(hourMatch[1]) * 60;
  const dayMatch = /(\d{1,2})\s*(?:giorno|giorni|d\b)/.exec(lower);
  if (dayMatch) return Number(dayMatch[1]) * 1440;
  return leadTimeToMinutes(fallbackLeadTime);
}
