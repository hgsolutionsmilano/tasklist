import {
  Attachment,
  RecurrenceRule,
  RecurrenceType,
  RecurrenceUnit,
  Task,
} from '../types';
import {
  inferKindFromMimeAndName,
  inferMimeTypeFromFilename,
} from './attachmentUtils';

export const APP_TODAY_ISO = '2026-12-01'; // Mar 1 Dic 2026

const ITALIAN_DAYS_SHORT = ['Dom', 'Lun', 'Mar', 'Mer', 'Gio', 'Ven', 'Sab'];
const ITALIAN_MONTHS_SHORT = [
  'Gen', 'Feb', 'Mar', 'Apr', 'Mag', 'Giu',
  'Lug', 'Ago', 'Set', 'Ott', 'Nov', 'Dic',
];

export const RECURRENCE_WEEKDAY_NAMES_LOWER = [
  'lunedì',
  'martedì',
  'mercoledì',
  'giovedì',
  'venerdì',
  'sabato',
  'domenica',
];
export const RECURRENCE_WEEKDAY_NAMES_SHORT = [
  'Lun',
  'Mar',
  'Mer',
  'Gio',
  'Ven',
  'Sab',
  'Dom',
];

export interface IsoDateParts {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
}

export function isValidIsoDateString(iso: string | null | undefined): iso is string {
  if (typeof iso !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    return false;
  }
  const [y, m, d] = iso.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  return d <= getDaysInMonth(y, m);
}

export function parseIsoDateParts(iso: string): IsoDateParts {
  const [year, month, day] = iso.split('-').map(Number);
  return { year, month, day };
}

export function formatIsoDateParts(year: number, month: number, day: number): string {
  const y = String(year).padStart(4, '0');
  const m = String(month).padStart(2, '0');
  const d = String(day).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function getDaysInMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return isLeapYear(year) ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

/**
 * Pure UTC calendar day addition — immune to local DST shifts and UTC-offset day drift.
 */
export function addUtcDaysIso(iso: string, days: number): string {
  const { year, month, day } = parseIsoDateParts(iso);
  const utc = new Date(Date.UTC(year, month - 1, day + days));
  return formatIsoDateParts(
    utc.getUTCFullYear(),
    utc.getUTCMonth() + 1,
    utc.getUTCDate()
  );
}

/**
 * Adds months in pure UTC calendar space with end-of-month clamping (e.g. Jan 31 -> Feb 28/29 -> Mar 31 -> Apr 30).
 */
export function addUtcMonthsClamped(
  iso: string,
  months: number,
  anchorDay?: number
): string {
  const { year, month, day } = parseIsoDateParts(iso);
  const targetDay =
    typeof anchorDay === 'number' && anchorDay >= 1 && anchorDay <= 31
      ? anchorDay
      : day;
  const zeroBasedMonth = year * 12 + (month - 1) + months;
  const nextYear = Math.floor(zeroBasedMonth / 12);
  const nextMonth = ((zeroBasedMonth % 12) + 12) % 12 + 1;
  const maxDay = getDaysInMonth(nextYear, nextMonth);
  const clampedDay = Math.min(targetDay, maxDay);
  return formatIsoDateParts(nextYear, nextMonth, clampedDay);
}

/**
 * Adds years in pure UTC calendar space with leap-day clamping (e.g. 2024-02-29 + 1y -> 2025-02-28; +4y -> 2028-02-29).
 */
export function addUtcYearsClamped(
  iso: string,
  years: number,
  anchorMonth?: number,
  anchorDay?: number
): string {
  const { year, month, day } = parseIsoDateParts(iso);
  const targetMonth =
    typeof anchorMonth === 'number' && anchorMonth >= 1 && anchorMonth <= 12
      ? anchorMonth
      : month;
  const targetDay =
    typeof anchorDay === 'number' && anchorDay >= 1 && anchorDay <= 31
      ? anchorDay
      : day;
  const nextYear = year + years;
  const maxDay = getDaysInMonth(nextYear, targetMonth);
  const clampedDay = Math.min(targetDay, maxDay);
  return formatIsoDateParts(nextYear, targetMonth, clampedDay);
}

/**
 * Returns 0 = Lun, 1 = Mar, ..., 6 = Dom for an ISO date string regardless of host timezone.
 */
export function getMondayWeekdayIndexFromIso(iso: string): number {
  const { year, month, day } = parseIsoDateParts(iso);
  const jsDay = new Date(Date.UTC(year, month - 1, day)).getUTCDay(); // 0=Sun..6=Sat
  return jsDay === 0 ? 6 : jsDay - 1;
}

export function formatUtcDayHeader(iso: string): string {
  const { year, month, day } = parseIsoDateParts(iso);
  const jsDay = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return `${ITALIAN_DAYS_SHORT[jsDay]} ${day} ${ITALIAN_MONTHS_SHORT[month - 1]}`;
}

export function formatUtcShortDate(iso: string): string {
  const { month, day } = parseIsoDateParts(iso);
  return `${day} ${ITALIAN_MONTHS_SHORT[month - 1]}`;
}

export function formatUtcCreatedAtLabel(iso: string): string {
  const { year, month, day } = parseIsoDateParts(iso);
  return `${day} ${ITALIAN_MONTHS_SHORT[month - 1]} ${year}`;
}

function normalizeWeekdays(weekdays?: number[]): number[] {
  if (!Array.isArray(weekdays)) return [];
  return [...new Set(weekdays)]
    .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    .sort((a, b) => a - b);
}

function getPositiveInterval(val: number | undefined, fallback = 1): number {
  if (typeof val === 'number' && Number.isFinite(val) && val >= 1) {
    return Math.floor(val);
  }
  return fallback;
}

/**
 * Centralized calculation of the next due date (ISO YYYY-MM-DD) for a recurring task.
 * Returns null if recurrence is disabled ('none') or exceeds an optional endDate.
 */
export function computeNextRecurrenceDueDate(
  currentDueDate: string | null,
  rule: RecurrenceRule,
  fallbackBaseIso: string = APP_TODAY_ISO
): string | null {
  if (!rule || rule.type === 'none') {
    return null;
  }

  const baseIso = isValidIsoDateString(currentDueDate)
    ? currentDueDate
    : isValidIsoDateString(fallbackBaseIso)
    ? fallbackBaseIso
    : APP_TODAY_ISO;

  let nextIso: string | null = null;

  if (rule.type === 'daily') {
    const interval = getPositiveInterval(rule.interval ?? rule.intervalDays, 1);
    nextIso = addUtcDaysIso(baseIso, interval);
  } else if (rule.type === 'weekly') {
    const weekInterval = getPositiveInterval(
      rule.interval ??
        (typeof rule.intervalDays === 'number' && rule.intervalDays >= 7
          ? Math.round(rule.intervalDays / 7)
          : 1),
      1
    );
    const weekdays = normalizeWeekdays(rule.weekdays);
    if (weekdays.length === 0) {
      nextIso = addUtcDaysIso(baseIso, weekInterval * 7);
    } else if (weekdays.length === 1) {
      const currentIdx = getMondayWeekdayIndexFromIso(baseIso);
      const targetIdx = weekdays[0];
      if (currentIdx === targetIdx) {
        nextIso = addUtcDaysIso(baseIso, weekInterval * 7);
      } else {
        let diff = (targetIdx - currentIdx + 7) % 7;
        if (diff === 0) diff = 7;
        nextIso = addUtcDaysIso(baseIso, diff + (weekInterval - 1) * 7);
      }
    } else {
      const currentIdx = getMondayWeekdayIndexFromIso(baseIso);
      const laterSameWeek = weekdays.find((d) => d > currentIdx);
      if (laterSameWeek !== undefined) {
        nextIso = addUtcDaysIso(baseIso, laterSameWeek - currentIdx);
      } else {
        // Wrap from current weekday to first selected weekday `weekInterval` weeks ahead
        const firstIdx = weekdays[0];
        const daysToNextMonday = 7 - currentIdx;
        nextIso = addUtcDaysIso(
          baseIso,
          daysToNextMonday + (weekInterval - 1) * 7 + firstIdx
        );
      }
    }
  } else if (rule.type === 'monthly') {
    const monthInterval = getPositiveInterval(rule.interval, 1);
    const { day: baseDay } = parseIsoDateParts(baseIso);
    const anchorDay =
      typeof rule.dayOfMonth === 'number' &&
      rule.dayOfMonth >= 1 &&
      rule.dayOfMonth <= 31
        ? rule.dayOfMonth
        : baseDay;
    nextIso = addUtcMonthsClamped(baseIso, monthInterval, anchorDay);
  } else if (rule.type === 'yearly') {
    const yearInterval = getPositiveInterval(rule.interval, 1);
    const { month: baseMonth, day: baseDay } = parseIsoDateParts(baseIso);
    const anchorMonth =
      typeof rule.monthOfYear === 'number' &&
      rule.monthOfYear >= 1 &&
      rule.monthOfYear <= 12
        ? rule.monthOfYear
        : baseMonth;
    const anchorDay =
      typeof rule.dayOfMonth === 'number' &&
      rule.dayOfMonth >= 1 &&
      rule.dayOfMonth <= 31
        ? rule.dayOfMonth
        : baseDay;
    nextIso = addUtcYearsClamped(baseIso, yearInterval, anchorMonth, anchorDay);
  } else if (rule.type === 'custom') {
    const unit: RecurrenceUnit = rule.unit ?? 'days';
    if (unit === 'weeks') {
      const weeks = getPositiveInterval(rule.interval, 1);
      const weekdays = normalizeWeekdays(rule.weekdays);
      if (weekdays.length > 0) {
        nextIso = computeNextRecurrenceDueDate(
          baseIso,
          { ...rule, type: 'weekly', interval: weeks, weekdays },
          fallbackBaseIso
        );
      } else {
        nextIso = addUtcDaysIso(baseIso, weeks * 7);
      }
    } else if (unit === 'months') {
      const months = getPositiveInterval(rule.interval, 1);
      const { day: baseDay } = parseIsoDateParts(baseIso);
      const anchorDay =
        typeof rule.dayOfMonth === 'number' &&
        rule.dayOfMonth >= 1 &&
        rule.dayOfMonth <= 31
          ? rule.dayOfMonth
          : baseDay;
      nextIso = addUtcMonthsClamped(baseIso, months, anchorDay);
    } else if (unit === 'years') {
      const years = getPositiveInterval(rule.interval, 1);
      const { month: baseMonth, day: baseDay } = parseIsoDateParts(baseIso);
      nextIso = addUtcYearsClamped(
        baseIso,
        years,
        rule.monthOfYear ?? baseMonth,
        rule.dayOfMonth ?? baseDay
      );
    } else {
      const days = getPositiveInterval(rule.interval ?? rule.intervalDays, 2);
      nextIso = addUtcDaysIso(baseIso, days);
    }
  }

  if (
    nextIso &&
    isValidIsoDateString(rule.endDate) &&
    nextIso > rule.endDate
  ) {
    return null;
  }

  return nextIso;
}

export interface BuildRecurrenceOptions {
  weekdays?: number[];
  dayOfMonth?: number;
  monthOfYear?: number;
  intervalDays?: number;
  interval?: number;
  unit?: RecurrenceUnit;
  endDate?: string;
  endCondition?: string;
  referenceDate?: string | null;
}

export function buildRecurrenceRule(
  type: RecurrenceType,
  options: BuildRecurrenceOptions = {}
): RecurrenceRule {
  const refDate = isValidIsoDateString(options.referenceDate)
    ? options.referenceDate
    : APP_TODAY_ISO;
  const endCondition = options.endCondition ?? 'Nessuna scadenza';

  if (type === 'none') {
    return { type: 'none', label: 'Mai' };
  }

  if (type === 'daily') {
    const interval = getPositiveInterval(options.interval ?? options.intervalDays, 1);
    const rule: RecurrenceRule = {
      type: 'daily',
      interval,
      intervalDays: interval,
      unit: 'days',
      label: interval === 1 ? 'Ogni giorno' : `Ogni ${interval} giorni`,
      endCondition,
      endDate: options.endDate,
    };
    const nextIso = computeNextRecurrenceDueDate(refDate, rule, refDate);
    rule.nextOccurrence = nextIso
      ? interval === 1 && nextIso === addUtcDaysIso(APP_TODAY_ISO, 1)
        ? `Domani (${formatUtcDayHeader(nextIso)})`
        : formatUtcDayHeader(nextIso)
      : 'Completata';
    return rule;
  }

  if (type === 'weekly') {
    const interval = getPositiveInterval(options.interval, 1);
    const sorted = normalizeWeekdays(options.weekdays);
    const effectiveWeekdays =
      sorted.length > 0
        ? sorted
        : [getMondayWeekdayIndexFromIso(refDate)];

    let label: string;
    if (interval > 1) {
      if (effectiveWeekdays.length === 1) {
        label = `Ogni ${interval} settimane (${RECURRENCE_WEEKDAY_NAMES_SHORT[effectiveWeekdays[0]]})`;
      } else {
        label = `Ogni ${interval} settimane (${effectiveWeekdays
          .map((i) => RECURRENCE_WEEKDAY_NAMES_SHORT[i])
          .join(', ')})`;
      }
    } else if (sorted.length === 0) {
      label = 'Ogni settimana';
    } else if (effectiveWeekdays.length === 1) {
      label = `Ogni ${RECURRENCE_WEEKDAY_NAMES_LOWER[effectiveWeekdays[0]]}`;
    } else if (effectiveWeekdays.length === 2) {
      label = `Ogni ${RECURRENCE_WEEKDAY_NAMES_LOWER[effectiveWeekdays[0]]} e ${RECURRENCE_WEEKDAY_NAMES_LOWER[effectiveWeekdays[1]]}`;
    } else {
      label = effectiveWeekdays
        .map((i) => RECURRENCE_WEEKDAY_NAMES_SHORT[i])
        .join(', ');
    }

    const rule: RecurrenceRule = {
      type: 'weekly',
      weekdays: effectiveWeekdays,
      interval,
      intervalDays: interval * 7,
      unit: 'weeks',
      label,
      endCondition,
      endDate: options.endDate,
    };
    const nextIso = computeNextRecurrenceDueDate(refDate, rule, refDate);
    rule.nextOccurrence = nextIso ? formatUtcDayHeader(nextIso) : 'Completata';
    return rule;
  }

  if (type === 'monthly') {
    const interval = getPositiveInterval(options.interval, 1);
    const { day: refDay } = parseIsoDateParts(refDate);
    const dayOfMonth =
      typeof options.dayOfMonth === 'number' &&
      options.dayOfMonth >= 1 &&
      options.dayOfMonth <= 31
        ? options.dayOfMonth
        : refDay;
    const domPart = dayOfMonth === 1 ? '1°' : String(dayOfMonth);
    const label =
      interval === 1
        ? `Ogni ${domPart} del mese`
        : `Ogni ${interval} mesi (giorno ${dayOfMonth})`;

    const rule: RecurrenceRule = {
      type: 'monthly',
      dayOfMonth,
      interval,
      unit: 'months',
      label,
      endCondition,
      endDate: options.endDate,
    };
    const nextIso = computeNextRecurrenceDueDate(refDate, rule, refDate);
    rule.nextOccurrence = nextIso ? formatUtcDayHeader(nextIso) : 'Completata';
    return rule;
  }

  if (type === 'yearly') {
    const interval = getPositiveInterval(options.interval, 1);
    const { month: refMonth, day: refDay } = parseIsoDateParts(refDate);
    const monthOfYear =
      typeof options.monthOfYear === 'number' &&
      options.monthOfYear >= 1 &&
      options.monthOfYear <= 12
        ? options.monthOfYear
        : refMonth;
    const dayOfMonth =
      typeof options.dayOfMonth === 'number' &&
      options.dayOfMonth >= 1 &&
      options.dayOfMonth <= 31
        ? options.dayOfMonth
        : refDay;

    const label =
      interval === 1
        ? `Ogni anno (${dayOfMonth} ${ITALIAN_MONTHS_SHORT[monthOfYear - 1]})`
        : `Ogni ${interval} anni`;

    const rule: RecurrenceRule = {
      type: 'yearly',
      dayOfMonth,
      monthOfYear,
      interval,
      unit: 'years',
      label,
      endCondition,
      endDate: options.endDate,
    };
    const nextIso = computeNextRecurrenceDueDate(refDate, rule, refDate);
    rule.nextOccurrence = nextIso
      ? `${formatUtcShortDate(nextIso)} ${parseIsoDateParts(nextIso).year}`
      : 'Completata';
    return rule;
  }

  // Custom interval
  const unit: RecurrenceUnit = options.unit ?? 'days';
  const interval = getPositiveInterval(options.interval ?? options.intervalDays, 2);
  const { month: refMonth, day: refDay } = parseIsoDateParts(refDate);

  let unitLabel: string;
  if (unit === 'weeks') {
    unitLabel = interval === 1 ? 'settimana' : 'settimane';
  } else if (unit === 'months') {
    unitLabel = interval === 1 ? 'mese' : 'mesi';
  } else if (unit === 'years') {
    unitLabel = interval === 1 ? 'anno' : 'anni';
  } else {
    unitLabel = interval === 1 ? 'giorno' : 'giorni';
  }

  const rule: RecurrenceRule = {
    type: 'custom',
    interval,
    intervalDays:
      unit === 'days'
        ? interval
        : unit === 'weeks'
        ? interval * 7
        : undefined,
    unit,
    dayOfMonth: unit === 'months' || unit === 'years' ? options.dayOfMonth ?? refDay : undefined,
    monthOfYear: unit === 'years' ? options.monthOfYear ?? refMonth : undefined,
    weekdays: unit === 'weeks' ? options.weekdays : undefined,
    label: `Ogni ${interval} ${unitLabel}`,
    endCondition,
    endDate: options.endDate,
  };
  const nextIso = computeNextRecurrenceDueDate(refDate, rule, refDate);
  rule.nextOccurrence = nextIso ? formatUtcDayHeader(nextIso) : 'Completata';
  return rule;
}

/**
 * Updates `nextOccurrence` preview string on an existing RecurrenceRule relative to a task's dueDate,
 * preserving user-configured frequency parameters without mutating legacy rules unexpectedly.
 */
export function refreshRecurrencePreview(
  rule: RecurrenceRule,
  baseDueDate: string | null
): RecurrenceRule {
  if (!rule || rule.type === 'none') {
    return { type: 'none', label: 'Mai' };
  }
  const nextIso = computeNextRecurrenceDueDate(baseDueDate, rule, APP_TODAY_ISO);
  if (!nextIso) {
    return { ...rule, nextOccurrence: 'Completata' };
  }
  let preview: string;
  if (rule.type === 'yearly' || rule.unit === 'years') {
    const { year } = parseIsoDateParts(nextIso);
    preview = `${formatUtcShortDate(nextIso)} ${year}`;
  } else if (
    rule.type === 'daily' &&
    (rule.interval ?? rule.intervalDays ?? 1) === 1 &&
    nextIso === addUtcDaysIso(APP_TODAY_ISO, 1)
  ) {
    preview = `Domani (${formatUtcDayHeader(nextIso)})`;
  } else {
    preview = formatUtcDayHeader(nextIso);
  }
  return {
    ...rule,
    nextOccurrence: preview,
  };
}

export function detectNaturalRecurrenceInText(
  text: string,
  referenceDate: string | null = APP_TODAY_ISO
): {
  cleanedTitle: string;
  recurrence: RecurrenceRule | null;
} {
  const lower = text.toLowerCase();

  const customMatch = lower.match(
    /\bogni\s+(\d{1,3})\s+(giorni|giorno|settimane|settimana|mesi|mese|anni|anno)\b/i
  );
  if (customMatch) {
    const qty = Math.max(1, Number(customMatch[1]));
    const rawUnit = customMatch[2].toLowerCase();
    const cleaned = text.replace(customMatch[0], '').trim().replace(/\s{2,}/g, ' ');
    if (rawUnit.startsWith('settiman')) {
      return {
        cleanedTitle: cleaned,
        recurrence:
          qty === 1
            ? buildRecurrenceRule('weekly', { referenceDate })
            : buildRecurrenceRule('weekly', { interval: qty, referenceDate }),
      };
    }
    if (rawUnit.startsWith('mes')) {
      return {
        cleanedTitle: cleaned,
        recurrence: buildRecurrenceRule('monthly', { interval: qty, referenceDate }),
      };
    }
    if (rawUnit.startsWith('ann')) {
      return {
        cleanedTitle: cleaned,
        recurrence: buildRecurrenceRule('yearly', { interval: qty, referenceDate }),
      };
    }
    return {
      cleanedTitle: cleaned,
      recurrence:
        qty === 1
          ? buildRecurrenceRule('daily', { referenceDate })
          : buildRecurrenceRule('custom', { interval: qty, unit: 'days', referenceDate }),
    };
  }

  if (lower.includes('ogni giorno')) {
    return {
      cleanedTitle: text.replace(/ogni giorno/gi, '').trim().replace(/\s{2,}/g, ' '),
      recurrence: buildRecurrenceRule('daily', { referenceDate }),
    };
  }
  if (lower.includes('ogni anno')) {
    return {
      cleanedTitle: text.replace(/ogni anno/gi, '').trim().replace(/\s{2,}/g, ' '),
      recurrence: buildRecurrenceRule('yearly', { referenceDate }),
    };
  }
  if (lower.includes('ogni mese')) {
    return {
      cleanedTitle: text.replace(/ogni mese/gi, '').trim().replace(/\s{2,}/g, ' '),
      recurrence: buildRecurrenceRule('monthly', { dayOfMonth: 1, referenceDate }),
    };
  }
  if (lower.includes('ogni settimana')) {
    return {
      cleanedTitle: text.replace(/ogni settimana/gi, '').trim().replace(/\s{2,}/g, ' '),
      recurrence: buildRecurrenceRule('weekly', { weekdays: [1], referenceDate }),
    };
  }
  for (let i = 0; i < RECURRENCE_WEEKDAY_NAMES_LOWER.length; i++) {
    const pattern = new RegExp(`ogni\\s+${RECURRENCE_WEEKDAY_NAMES_LOWER[i]}`, 'i');
    if (pattern.test(text)) {
      return {
        cleanedTitle: text.replace(pattern, '').trim().replace(/\s{2,}/g, ' '),
        recurrence: buildRecurrenceRule('weekly', { weekdays: [i], referenceDate }),
      };
    }
  }
  return { cleanedTitle: text.trim(), recurrence: null };
}

/**
 * Generates a deterministic, Firestore-safe occurrence ID so concurrent transactions
 * or retries converge on the exact same document reference instead of spawning duplicates.
 */
export function buildDeterministicOccurrenceId(
  sourceTaskId: string,
  seriesId: string,
  nextOccurrenceIndex: number
): string {
  const safeSeries =
    seriesId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 48) || 'series';
  const safeSource =
    sourceTaskId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(-24) || 'src';
  const raw = `occ-${safeSeries}-${nextOccurrenceIndex}-${safeSource}`;
  return raw.slice(0, 128);
}

/**
 * Builds the complete next occurrence Task payload inheriting shared task metadata,
 * reset subtasks, and zero-duplication Storage attachment references.
 */
export function buildNextOccurrenceDraft(params: {
  sourceTask: Task;
  seriesId: string;
  nextTaskId: string;
  nextDueDate: string;
  nextOccurrenceIndex: number;
  sourceAttachments?: Attachment[];
  createdIso?: string;
}): {
  task: Omit<Task, 'id'>;
  attachments: Attachment[];
} {
  const {
    sourceTask,
    seriesId,
    nextTaskId,
    nextDueDate,
    nextOccurrenceIndex,
    sourceAttachments,
    createdIso = APP_TODAY_ISO,
  } = params;

  const baseRule = sourceTask.recurrence;
  // Preserve anchor dayOfMonth/monthOfYear so e.g. Jan 31 -> Feb 28 -> Mar 31 keeps the 31st anchor
  const preservedRule: RecurrenceRule = {
    ...baseRule,
    dayOfMonth:
      baseRule.dayOfMonth ??
      ((baseRule.type === 'monthly' ||
        baseRule.type === 'yearly' ||
        baseRule.unit === 'months' ||
        baseRule.unit === 'years') &&
      isValidIsoDateString(sourceTask.dueDate)
        ? parseIsoDateParts(sourceTask.dueDate).day
        : undefined),
    monthOfYear:
      baseRule.monthOfYear ??
      ((baseRule.type === 'yearly' || baseRule.unit === 'years') &&
      isValidIsoDateString(sourceTask.dueDate)
        ? parseIsoDateParts(sourceTask.dueDate).month
        : undefined),
  };

  const refreshedRecurrence = refreshRecurrencePreview(preservedRule, nextDueDate);

  const resetSubtasks = (sourceTask.subtasks ?? []).map((sub, idx) => ({
    id: sub.id || `sub-${idx + 1}`,
    title: sub.title,
    completed: false,
  }));

  const attachmentsToInherit = (sourceAttachments ?? sourceTask.attachments ?? []).map(
    (att): Attachment => {
      const displayName = att.originalName ?? att.name;
      const isStorageBacked = Boolean(att.storagePath);
      const isChunkBacked =
        att.storageMode === 'firestore-chunks' &&
        typeof att.chunkCount === 'number' &&
        att.chunkCount > 0;
      const isSharedBinary = isStorageBacked || isChunkBacked;
      const resolvedMime = att.mimeType || inferMimeTypeFromFilename(displayName);
      return {
        id: att.id,
        uid: att.uid,
        taskId: nextTaskId,
        name: displayName,
        originalName: displayName,
        storageName: att.storageName,
        mimeType: resolvedMime,
        sizeBytes: att.sizeBytes,
        sizeLabel: att.sizeLabel,
        kind: att.kind || inferKindFromMimeAndName(resolvedMime, displayName),
        storagePath: att.storagePath,
        storageMode: att.storageMode,
        chunkCount: att.chunkCount,
        sharedStorageRef: isSharedBinary ? true : att.sharedStorageRef,
        sourceTaskId: isSharedBinary
          ? att.sourceTaskId ?? att.taskId ?? sourceTask.id
          : att.sourceTaskId,
        sourceAttachmentId: isSharedBinary
          ? att.sourceAttachmentId ?? att.id
          : att.sourceAttachmentId,
        sha256: att.sha256,
        previewText: att.previewText,
        dataUrl: !isSharedBinary ? att.dataUrl : undefined,
      };
    }
  );

  return {
    task: {
      title: sourceTask.title,
      notes: sourceTask.notes,
      completed: false,
      completedAt: undefined,
      dueDate: nextDueDate,
      dueTime: sourceTask.dueTime,
      reminder: sourceTask.reminder,
      listId: sourceTask.listId,
      priority: sourceTask.priority,
      recurrence: refreshedRecurrence,
      subtasks: resetSubtasks,
      attachments: attachmentsToInherit,
      attachmentCount: attachmentsToInherit.length,
      createdAtLabel: formatUtcCreatedAtLabel(createdIso),
      recurrenceSeriesId: seriesId,
      occurrenceIndex: nextOccurrenceIndex,
      previousOccurrenceId: sourceTask.id,
      nextOccurrenceId: null,
    },
    attachments: attachmentsToInherit,
  };
}
