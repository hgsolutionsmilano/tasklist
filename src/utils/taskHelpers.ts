import { AttachmentKind, ListColorToken, Priority, RecurrenceRule, RecurrenceType, Task } from '../types';

export const TODAY_ISO = '2026-12-01'; // Mar 1 Dic 2026

const ITALIAN_DAYS_SHORT = ['Dom', 'Lun', 'Mar', 'Mer', 'Gio', 'Ven', 'Sab'];
const ITALIAN_MONTHS_SHORT = [
  'Gen', 'Feb', 'Mar', 'Apr', 'Mag', 'Giu',
  'Lug', 'Ago', 'Set', 'Ott', 'Nov', 'Dic',
];

export const WEEKDAY_LETTERS = ['L', 'M', 'M', 'G', 'V', 'S', 'D'];
export const WEEKDAY_NAMES_LOWER = [
  'lunedì',
  'martedì',
  'mercoledì',
  'giovedì',
  'venerdì',
  'sabato',
  'domenica',
];
export const WEEKDAY_NAMES_SHORT = ['Lun', 'Mar', 'Mer', 'Gio', 'Ven', 'Sab', 'Dom'];

export function parseIsoDate(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d, 12, 0, 0);
}

export function toIsoDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function addDaysIso(iso: string, days: number): string {
  const d = parseIsoDate(iso);
  d.setDate(d.getDate() + days);
  return toIsoDate(d);
}

export function formatShortDate(iso: string): string {
  const d = parseIsoDate(iso);
  return `${d.getDate()} ${ITALIAN_MONTHS_SHORT[d.getMonth()]}`;
}

export function formatDayHeader(iso: string): string {
  const d = parseIsoDate(iso);
  const weekday = ITALIAN_DAYS_SHORT[d.getDay()];
  const day = d.getDate();
  const month = ITALIAN_MONTHS_SHORT[d.getMonth()];
  return `${weekday} ${day} ${month}`;
}

export function formatTaskScheduleLine(dueDate: string | null, dueTime?: string): string {
  if (!dueDate) return 'Nessuna data';
  const base =
    dueDate === TODAY_ISO
      ? 'Oggi'
      : dueDate === addDaysIso(TODAY_ISO, 1)
      ? 'Domani'
      : formatDayHeader(dueDate);
  return dueTime ? `${base}, ${dueTime}` : base;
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
  intervalDays = 1
): RecurrenceRule {
  if (type === 'none') {
    return { type: 'none', label: 'Mai' };
  }
  if (type === 'daily') {
    const nextIso = addDaysIso(TODAY_ISO, 1);
    return {
      type: 'daily',
      label: 'Ogni giorno',
      nextOccurrence: `Domani (${formatDayHeader(nextIso)})`,
      endCondition: 'Nessuna scadenza',
    };
  }
  if (type === 'weekly') {
    const sorted = [...new Set(weekdays)].sort((a, b) => a - b);
    if (sorted.length === 0) {
      return {
        type: 'weekly',
        weekdays: [1],
        label: 'Ogni settimana',
        nextOccurrence: formatDayHeader(addDaysIso(TODAY_ISO, 7)),
        endCondition: 'Nessuna scadenza',
      };
    }
    if (sorted.length === 1) {
      const idx = sorted[0];
      return {
        type: 'weekly',
        weekdays: sorted,
        label: `Ogni ${WEEKDAY_NAMES_LOWER[idx]}`,
        nextOccurrence: computeNextWeekdayLabel(idx),
        endCondition: 'Nessuna scadenza',
      };
    }
    if (sorted.length === 2) {
      return {
        type: 'weekly',
        weekdays: sorted,
        label: `Ogni ${WEEKDAY_NAMES_LOWER[sorted[0]]} e ${WEEKDAY_NAMES_LOWER[sorted[1]]}`,
        nextOccurrence: computeNextMultiWeekdayLabel(sorted),
        endCondition: 'Nessuna scadenza',
      };
    }
    return {
      type: 'weekly',
      weekdays: sorted,
      label: sorted.map((i) => WEEKDAY_NAMES_SHORT[i]).join(', '),
      nextOccurrence: computeNextMultiWeekdayLabel(sorted),
      endCondition: 'Nessuna scadenza',
    };
  }
  if (type === 'monthly') {
    const domLabel = dayOfMonth === 1 ? 'Ogni 1° del mese' : `Ogni ${dayOfMonth} del mese`;
    const nextMonthDay = `1 Gen`;
    return {
      type: 'monthly',
      dayOfMonth,
      label: domLabel,
      nextOccurrence: dayOfMonth === 1 ? `Ven ${nextMonthDay}` : `${dayOfMonth} Gen`,
      endCondition: 'Nessuna scadenza',
    };
  }
  const days = Math.max(2, intervalDays);
  return {
    type: 'custom',
    intervalDays: days,
    label: `Ogni ${days} giorni`,
    nextOccurrence: formatDayHeader(addDaysIso(TODAY_ISO, days)),
    endCondition: 'Nessuna scadenza',
  };
}

function getMondayIndex(date: Date): number {
  const jsDay = date.getDay(); // 0=Sun..6=Sat
  return jsDay === 0 ? 6 : jsDay - 1;
}

function computeNextWeekdayLabel(targetMonIdx: number): string {
  const todayIdx = getMondayIndex(parseIsoDate(TODAY_ISO));
  let diff = (targetMonIdx - todayIdx + 7) % 7;
  if (diff === 0) diff = 7;
  return formatDayHeader(addDaysIso(TODAY_ISO, diff));
}

function computeNextMultiWeekdayLabel(sortedIndices: number[]): string {
  const todayIdx = getMondayIndex(parseIsoDate(TODAY_ISO));
  let bestDiff = 7;
  for (const idx of sortedIndices) {
    let diff = (idx - todayIdx + 7) % 7;
    if (diff === 0) diff = 7;
    if (diff < bestDiff) bestDiff = diff;
  }
  return formatDayHeader(addDaysIso(TODAY_ISO, bestDiff));
}

export function detectNaturalRecurrence(text: string): {
  cleanedTitle: string;
  recurrence: RecurrenceRule | null;
} {
  const lower = text.toLowerCase();
  if (lower.includes('ogni giorno')) {
    return {
      cleanedTitle: text.replace(/ogni giorno/gi, '').trim().replace(/\s{2,}/g, ' '),
      recurrence: buildRecurrenceLabel('daily'),
    };
  }
  if (lower.includes('ogni mese')) {
    return {
      cleanedTitle: text.replace(/ogni mese/gi, '').trim().replace(/\s{2,}/g, ' '),
      recurrence: buildRecurrenceLabel('monthly', [], 1),
    };
  }
  if (lower.includes('ogni settimana')) {
    return {
      cleanedTitle: text.replace(/ogni settimana/gi, '').trim().replace(/\s{2,}/g, ' '),
      recurrence: buildRecurrenceLabel('weekly', [1]),
    };
  }
  for (let i = 0; i < WEEKDAY_NAMES_LOWER.length; i++) {
    const pattern = new RegExp(`ogni\\s+${WEEKDAY_NAMES_LOWER[i]}`, 'i');
    if (pattern.test(text)) {
      return {
        cleanedTitle: text.replace(pattern, '').trim().replace(/\s{2,}/g, ' '),
        recurrence: buildRecurrenceLabel('weekly', [i]),
      };
    }
  }
  return { cleanedTitle: text.trim(), recurrence: null };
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
