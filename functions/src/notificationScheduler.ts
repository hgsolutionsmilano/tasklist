export type NotificationLeadTime = 'at_due' | '5m' | '15m' | '30m' | '1h' | '1d';

export interface SchedulerNotificationSettings {
  enabled: boolean;
  dueSoonEnabled: boolean;
  overdueEnabled: boolean;
  customRemindersEnabled: boolean;
  defaultLeadTime: NotificationLeadTime;
  timezone: string;
}

export interface SchedulerTaskRecord {
  id: string;
  title: string;
  completed: boolean;
  deleted?: boolean;
  dueDate: string | null;
  dueTime?: string | null;
  reminder?: string | null;
  nextOccurrenceId?: string | null;
}

export type NotificationCandidateKind = 'dueSoon' | 'overdue';

export interface NotificationCandidate {
  dispatchId: string;
  taskId: string;
  taskTitle: string;
  kind: NotificationCandidateKind;
  dueKey: string;
  title: string;
  body: string;
}

const LEAD_TIME_MINUTES_MAP: Record<NotificationLeadTime, number> = {
  at_due: 0,
  '5m': 5,
  '15m': 15,
  '30m': 30,
  '1h': 60,
  '1d': 1440,
};

export function sanitizeTimeZone(tz: string | undefined | null): string {
  const candidate = (tz || '').trim() || 'Europe/Rome';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate;
  } catch {
    return 'Europe/Rome';
  }
}

export function normalizeDueTimeStrict(dueTime: string | null | undefined): string {
  if (typeof dueTime !== 'string') return '';
  const trimmed = dueTime.trim();
  if (!trimmed) return '';
  const match = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(trimmed);
  if (!match) return '';
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) {
    return '';
  }
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function isValidIsoDate(val: unknown): val is string {
  return typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val);
}

export function getLocalDateTimeParts(
  instant: Date,
  timeZone: string
): {
  isoDate: string;
  hour: number;
  minute: number;
  second: number;
} {
  const safeTz = sanitizeTimeZone(timeZone);
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: safeTz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = formatter.formatToParts(instant);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  const year = get('year');
  const month = get('month');
  const day = get('day');
  const hourRaw = Number(get('hour'));
  const hour = hourRaw === 24 ? 0 : hourRaw;
  const minute = Number(get('minute'));
  const second = Number(get('second'));
  return {
    isoDate: `${year}-${month}-${day}`,
    hour,
    minute,
    second,
  };
}

/**
 * Resolves a wall-clock YYYY-MM-DD + HH:mm in the given IANA timezone to UTC milliseconds,
 * iteratively refining across DST boundaries.
 */
export function zonedDateTimeToUtcMs(
  isoDate: string,
  timeHHmm: string,
  timeZone: string
): number {
  const safeTz = sanitizeTimeZone(timeZone);
  const [year, month, day] = isoDate.split('-').map(Number);
  const [hour, minute] = timeHHmm.split(':').map(Number);

  const targetUtcAsNaive = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = targetUtcAsNaive;

  for (let i = 0; i < 3; i++) {
    const localAtGuess = getLocalDateTimeParts(new Date(guess), safeTz);
    const [ly, lm, ld] = localAtGuess.isoDate.split('-').map(Number);
    const localNaiveMs = Date.UTC(
      ly,
      lm - 1,
      ld,
      localAtGuess.hour,
      localAtGuess.minute,
      localAtGuess.second,
      0
    );
    const delta = targetUtcAsNaive - localNaiveMs;
    if (delta === 0) break;
    guess += delta;
  }

  return guess;
}

export function parseReminderLeadMinutes(
  reminder: string | null | undefined,
  defaultLeadTime: NotificationLeadTime
): number | null {
  if (!reminder || !reminder.trim()) {
    return LEAD_TIME_MINUTES_MAP[defaultLeadTime] ?? 15;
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
  return LEAD_TIME_MINUTES_MAP[defaultLeadTime] ?? 15;
}

export function isServerTaskOverdue(
  task: Pick<SchedulerTaskRecord, 'completed' | 'deleted' | 'dueDate' | 'dueTime'>,
  now: Date,
  timeZone: string
): boolean {
  if (task.completed || task.deleted) return false;
  if (!isValidIsoDate(task.dueDate)) return false;

  const normalizedTime = normalizeDueTimeStrict(task.dueTime);
  if (normalizedTime) {
    const dueUtcMs = zonedDateTimeToUtcMs(task.dueDate, normalizedTime, timeZone);
    return now.getTime() > dueUtcMs;
  }

  const localNow = getLocalDateTimeParts(now, timeZone);
  return localNow.isoDate > task.dueDate;
}

export function sanitizeDispatchIdSegment(raw: string): string {
  const clean = raw.replace(/[^a-zA-Z0-9_-]/g, '-');
  return clean.slice(0, 64) || 'task';
}

export function buildDispatchId(
  taskId: string,
  dueKey: string,
  kind: NotificationCandidateKind
): string {
  const safeTask = sanitizeDispatchIdSegment(taskId);
  const safeDue = dueKey.replace(/[^a-zA-Z0-9_-]/g, '');
  return `notif_${safeTask}_${safeDue}_${kind}`.slice(0, 128);
}

export function evaluateTaskNotificationCandidates(
  task: SchedulerTaskRecord,
  settings: SchedulerNotificationSettings,
  now: Date = new Date()
): NotificationCandidate[] {
  if (!settings.enabled) return [];
  if (task.completed || task.deleted) return [];
  if (task.nextOccurrenceId) return [];
  if (!isValidIsoDate(task.dueDate)) return [];

  const tz = sanitizeTimeZone(settings.timezone);
  const normalizedTime = normalizeDueTimeStrict(task.dueTime);
  const safeTitle = (task.title || 'Attività').trim().slice(0, 100);
  const candidates: NotificationCandidate[] = [];

  if (normalizedTime) {
    const dueUtcMs = zonedDateTimeToUtcMs(task.dueDate, normalizedTime, tz);
    const nowMs = now.getTime();
    const dueKey = `${task.dueDate}T${normalizedTime}`;

    let leadMinutes: number | null =
      LEAD_TIME_MINUTES_MAP[settings.defaultLeadTime] ?? 15;
    if (settings.customRemindersEnabled && task.reminder) {
      leadMinutes = parseReminderLeadMinutes(task.reminder, settings.defaultLeadTime);
    }

    if (settings.dueSoonEnabled && leadMinutes !== null) {
      const triggerMs = dueUtcMs - leadMinutes * 60_000;
      const dueSoonWindowEnd = leadMinutes === 0 ? dueUtcMs + 60_000 : dueUtcMs;
      if (nowMs >= triggerMs && nowMs <= dueSoonWindowEnd) {
        candidates.push({
          dispatchId: buildDispatchId(task.id, dueKey, 'dueSoon'),
          taskId: task.id,
          taskTitle: safeTitle,
          kind: 'dueSoon',
          dueKey,
          title: 'Promemoria attività',
          body:
            leadMinutes === 0
              ? `"${safeTitle}" è in scadenza ora (${normalizedTime}).`
              : `"${safeTitle}" scade alle ${normalizedTime}.`,
        });
      }
    }

    if (settings.overdueEnabled) {
      const overdueCutoff =
        settings.dueSoonEnabled && leadMinutes === 0 ? dueUtcMs + 60_000 : dueUtcMs;
      if (nowMs > overdueCutoff) {
        candidates.push({
          dispatchId: buildDispatchId(task.id, dueKey, 'overdue'),
          taskId: task.id,
          taskTitle: safeTitle,
          kind: 'overdue',
          dueKey,
          title: 'Attività scaduta',
          body: `"${safeTitle}" era prevista per il ${task.dueDate} alle ${normalizedTime}.`,
        });
      }
    }

    return candidates;
  }

  // Date-only task: overdue strictly after end of local calendar day
  const localNow = getLocalDateTimeParts(now, tz);
  const dueKey = `${task.dueDate}_eod`;

  if (
    settings.dueSoonEnabled &&
    localNow.isoDate === task.dueDate &&
    localNow.hour === 9 &&
    localNow.minute <= 15
  ) {
    candidates.push({
      dispatchId: buildDispatchId(task.id, `${task.dueDate}_morning`, 'dueSoon'),
      taskId: task.id,
      taskTitle: safeTitle,
      kind: 'dueSoon',
      dueKey: `${task.dueDate}_morning`,
      title: 'Attività prevista oggi',
      body: `"${safeTitle}" è programmata per oggi (${task.dueDate}).`,
    });
  }

  if (settings.overdueEnabled && localNow.isoDate > task.dueDate) {
    candidates.push({
      dispatchId: buildDispatchId(task.id, dueKey, 'overdue'),
      taskId: task.id,
      taskTitle: safeTitle,
      kind: 'overdue',
      dueKey,
      title: 'Attività scaduta',
      body: `"${safeTitle}" aveva scadenza il ${task.dueDate}.`,
    });
  }

  return candidates;
}

export function isInvalidFcmTokenErrorCode(code: string | undefined): boolean {
  if (!code) return false;
  return (
    code === 'messaging/registration-token-not-registered' ||
    code === 'messaging/invalid-registration-token' ||
    code === 'registration-token-not-registered' ||
    code === 'invalid-registration-token'
  );
}

export function buildFcmNotificationPayload(
  candidate: NotificationCandidate,
  badgeCount: number
): {
  notification: { title: string; body: string };
  data: Record<string, string>;
  webpush: {
    headers: { Urgency: string };
    fcmOptions: { link: string };
  };
} {
  const safeBadge = Math.max(0, Math.floor(badgeCount));
  const link = `/?taskId=${encodeURIComponent(candidate.taskId)}`;
  return {
    notification: {
      title: candidate.title,
      body: candidate.body,
    },
    data: {
      taskId: candidate.taskId,
      kind: candidate.kind,
      dispatchId: candidate.dispatchId,
      title: candidate.title,
      body: candidate.body,
      url: link,
      badgeCount: String(safeBadge),
    },
    webpush: {
      headers: {
        Urgency: candidate.kind === 'overdue' ? 'high' : 'normal',
      },
      fcmOptions: {
        link,
      },
    },
  };
}
