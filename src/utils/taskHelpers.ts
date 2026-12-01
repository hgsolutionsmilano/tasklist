import {
  AttachmentKind,
  ListColorToken,
  Priority,
  RecurrenceRule,
  RecurrenceType,
  Task,
} from '../types';
import {
  addUtcDaysIso,
  APP_TODAY_ISO,
  buildRecurrenceRule,
  detectNaturalRecurrenceInText,
  formatIsoDateParts,
  formatUtcDayHeader,
  formatUtcShortDate,
  isValidIsoDateString,
  parseIsoDateParts,
  RECURRENCE_WEEKDAY_NAMES_LOWER,
  RECURRENCE_WEEKDAY_NAMES_SHORT,
} from './recurrenceEngine';

export const TODAY_ISO = APP_TODAY_ISO;

export const WEEKDAY_LETTERS = ['L', 'M', 'M', 'G', 'V', 'S', 'D'];
export const WEEKDAY_NAMES_LOWER = RECURRENCE_WEEKDAY_NAMES_LOWER;
export const WEEKDAY_NAMES_SHORT = RECURRENCE_WEEKDAY_NAMES_SHORT;

export function parseIsoDate(iso: string): Date {
  const { year, month, day } = parseIsoDateParts(iso);
  return new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
}

export function toIsoDate(date: Date): string {
  return formatIsoDateParts(
    date.getUTCFullYear(),
    date.getUTCMonth() + 1,
    date.getUTCDate()
  );
}

export function addDaysIso(iso: string, days: number): string {
  if (!isValidIsoDateString(iso)) return TODAY_ISO;
  return addUtcDaysIso(iso, days);
}

export function formatShortDate(iso: string): string {
  if (!isValidIsoDateString(iso)) return iso;
  return formatUtcShortDate(iso);
}

export function formatDayHeader(iso: string): string {
  if (!isValidIsoDateString(iso)) return iso;
  return formatUtcDayHeader(iso);
}

export function normalizeDueTime(dueTime: string | null | undefined): string {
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

/**
 * Formats a task due date into Italian GG/MM/AAAA format.
 * - Pure ISO calendar dates (YYYY-MM-DD) are parsed without UTC conversion so they never shift +/-1 day across timezones.
 * - Full ISO timestamps / Date values are formatted using the user's local timezone.
 */
export function formatItalianDate(
  dueDate: string | Date | { toDate: () => Date } | null | undefined
): string {
  if (!dueDate) return '';

  if (typeof dueDate === 'string') {
    const trimmed = dueDate.trim();
    if (!trimmed) return '';
    if (isValidIsoDateString(trimmed)) {
      const { year, month, day } = parseIsoDateParts(trimmed);
      return `${String(day).padStart(2, '0')}/${String(month).padStart(2, '0')}/${String(year).padStart(4, '0')}`;
    }
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) return '';
    return `${String(parsed.getDate()).padStart(2, '0')}/${String(
      parsed.getMonth() + 1
    ).padStart(2, '0')}/${String(parsed.getFullYear()).padStart(4, '0')}`;
  }

  const dateObj =
    dueDate instanceof Date
      ? dueDate
      : typeof dueDate === 'object' && typeof dueDate.toDate === 'function'
      ? dueDate.toDate()
      : null;

  if (!dateObj || Number.isNaN(dateObj.getTime())) return '';
  return `${String(dateObj.getDate()).padStart(2, '0')}/${String(
    dateObj.getMonth() + 1
  ).padStart(2, '0')}/${String(dateObj.getFullYear()).padStart(4, '0')}`;
}

/**
 * Centralized Italian task due date & time formatter:
 * - Date + time -> "GG/MM/AAAA · HH:mm"
 * - Date only   -> "GG/MM/AAAA" (never appends fake "00:00")
 * - No due date -> ""
 */
export function formatTaskDueDateTime(
  dueDate: string | Date | { toDate: () => Date } | null | undefined,
  dueTime?: string | null
): string {
  const datePart = formatItalianDate(dueDate);
  if (!datePart) return '';
  const timePart = normalizeDueTime(dueTime);
  return timePart ? `${datePart} · ${timePart}` : datePart;
}

export function formatTaskScheduleLine(
  dueDate: string | null | undefined,
  dueTime?: string | null
): string {
  return formatTaskDueDateTime(dueDate, dueTime) || 'Nessuna data';
}

export function isOverdue(task: Task): boolean {
  return !task.completed && task.dueDate !== null && task.dueDate < TODAY_ISO;
}

export function isWithinNext7Days(iso: string | null): boolean {
  if (!iso) return false;
  const end = addDaysIso(TODAY_ISO, 6);
  return iso >= TODAY_ISO && iso <= end;
}

export function buildRecurrenceLabel(
  type: RecurrenceType,
  weekdays: number[] = [],
  dayOfMonth = 1,
  intervalDays = 1,
  referenceDate: string | null = TODAY_ISO
): RecurrenceRule {
  return buildRecurrenceRule(type, {
    weekdays,
    dayOfMonth,
    intervalDays,
    interval: type === 'custom' ? Math.max(2, intervalDays) : 1,
    referenceDate,
  });
}

export function detectNaturalRecurrence(
  text: string,
  referenceDate: string | null = TODAY_ISO
): {
  cleanedTitle: string;
  recurrence: RecurrenceRule | null;
} {
  return detectNaturalRecurrenceInText(text, referenceDate);
}

export function inferAttachmentKind(filename: string): AttachmentKind {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.pdf')) return 'pdf';
  if (lower.endsWith('.xlsx') || lower.endsWith('.xls') || lower.endsWith('.csv') || lower.endsWith('.ods')) {
    return 'sheet';
  }
  if (
    lower.endsWith('.png') ||
    lower.endsWith('.jpg') ||
    lower.endsWith('.jpeg') ||
    lower.endsWith('.webp') ||
    lower.endsWith('.gif') ||
    lower.endsWith('.svg')
  ) {
    return 'image';
  }
  return 'doc';
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function attachmentKindLabel(kind: AttachmentKind): string {
  switch (kind) {
    case 'pdf':
      return 'PDF';
    case 'sheet':
      return 'Foglio';
    case 'image':
      return 'Immagine';
    default:
      return 'Documento';
  }
}

export function getListColorClasses(color: ListColorToken): {
  dot: string;
  text: string;
} {
  switch (color) {
    case 'success':
      return { dot: 'bg-app-success', text: 'text-app-success' };
    case 'warning':
      return { dot: 'bg-app-warning', text: 'text-app-warning' };
    case 'tertiary':
      return { dot: 'bg-app-tertiary', text: 'text-app-tertiary' };
    case 'error':
      return { dot: 'bg-app-error', text: 'text-app-error' };
    case 'primary':
    default:
      return { dot: 'bg-app-primary', text: 'text-app-primary' };
  }
}

export function getPriorityMeta(priority: Priority): {
  label: string;
  shortLabel: string;
  textClass: string;
  checkClass: string;
} {
  switch (priority) {
    case 'high':
      return {
        label: 'Priorità alta',
        shortLabel: 'Alta',
        textClass: 'text-app-error',
        checkClass: 'text-app-primary',
      };
    case 'medium':
      return {
        label: 'Priorità media',
        shortLabel: 'Media',
        textClass: 'text-app-warning',
        checkClass: 'text-app-warning',
      };
    case 'low':
      return {
        label: 'Priorità bassa',
        shortLabel: 'Bassa',
        textClass: 'text-app-primary',
        checkClass: 'text-app-outline',
      };
    default:
      return {
        label: 'Nessuna priorità',
        shortLabel: 'Normale',
        textClass: 'text-app-on-surface-variant',
        checkClass: 'text-app-outline',
      };
  }
}

export function cyclePriority(current: Priority): Priority {
  const order: Priority[] = ['none', 'low', 'medium', 'high'];
  const idx = order.indexOf(current);
  return order[(idx + 1) % order.length];
}
