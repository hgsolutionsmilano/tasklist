import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  buildFcmNotificationPayload,
  evaluateTaskNotificationCandidates,
  isInvalidFcmTokenErrorCode,
  isServerTaskOverdue,
  SchedulerNotificationSettings,
  SchedulerTaskRecord,
  zonedDateTimeToUtcMs,
} from '../functions/src/notificationScheduler';
import { DIRTY_DOZEN_TESTS } from '../firestore.rules.test';
import {
  applyAppBadgeCount,
  AppBadgeNavigator,
  isBadgingApiSupported,
} from '../src/hooks/useAppBadge';
import { Task } from '../src/types';
import {
  computeNextOverdueTickDelayMs,
  countOverdueTasks,
  isTaskOverdue,
  parseTaskReminderMinutes,
} from '../src/utils/overdueUtils';

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    title: 'Attività test',
    notes: '',
    completed: false,
    dueDate: '2026-12-01',
    listId: 'lavoro',
    priority: 'medium',
    recurrence: { type: 'none', label: 'Mai' },
    subtasks: [],
    attachments: [],
    createdAtLabel: '1 Dic 2026',
    ...overrides,
  };
}

test('Overdue rules: undated, completed, and deleted tasks are never overdue', () => {
  const now = new Date(2026, 11, 10, 12, 0, 0);
  assert.equal(isTaskOverdue(makeTask({ dueDate: null }), now), false);
  assert.equal(
    isTaskOverdue(makeTask({ completed: true, dueDate: '2026-11-01', dueTime: '08:00' }), now),
    false
  );
  assert.equal(
    isTaskOverdue(makeTask({ deleted: true, dueDate: '2026-11-01', dueTime: '08:00' }), now),
    false
  );
});

test('Overdue rules: date + time becomes overdue strictly after local HH:mm:00', () => {
  const task = makeTask({ dueDate: '2026-12-01', dueTime: '14:30' });
  assert.equal(isTaskOverdue(task, new Date(2026, 11, 1, 14, 29, 59)), false);
  assert.equal(isTaskOverdue(task, new Date(2026, 11, 1, 14, 30, 0, 0)), false);
  assert.equal(isTaskOverdue(task, new Date(2026, 11, 1, 14, 30, 1)), true);
});

test('Overdue rules: date-only task is overdue ONLY after end of local calendar day', () => {
  const task = makeTask({ dueDate: '2026-12-01', dueTime: undefined });
  assert.equal(isTaskOverdue(task, new Date(2026, 11, 1, 23, 59, 59, 999)), false);
  assert.equal(isTaskOverdue(task, new Date(2026, 11, 2, 0, 0, 0, 0)), true);
});

test('countOverdueTasks excludes completed historical occurrences and does not double-count subtasks', () => {
  const now = new Date(2026, 11, 2, 10, 0, 0);
  const tasks: Task[] = [
    makeTask({
      id: 'rec-old-completed',
      completed: true,
      dueDate: '2026-11-25',
      nextOccurrenceId: 'rec-active-overdue',
      recurrence: { type: 'weekly', label: 'Ogni settimana' },
    }),
    makeTask({
      id: 'rec-active-overdue',
      completed: false,
      dueDate: '2026-12-01',
      dueTime: '09:00',
      subtasks: [
        { id: 's1', title: 'Sub 1', completed: false },
        { id: 's2', title: 'Sub 2', completed: false },
        { id: 's3', title: 'Sub 3', completed: true },
      ],
    }),
    makeTask({
      id: 'today-date-only',
      completed: false,
      dueDate: '2026-12-02',
    }),
    makeTask({
      id: 'undated-inbox',
      completed: false,
      dueDate: null,
      listId: null,
    }),
  ];

  assert.equal(countOverdueTasks(tasks, now), 1);

  // Completing the task drops count to 0; reopening restores count to 1
  const afterComplete = tasks.map((t) =>
    t.id === 'rec-active-overdue' ? { ...t, completed: true } : t
  );
  assert.equal(countOverdueTasks(afterComplete, now), 0);

  const afterReopen = afterComplete.map((t) =>
    t.id === 'rec-active-overdue' ? { ...t, completed: false } : t
  );
  assert.equal(countOverdueTasks(afterReopen, now), 1);
});

test('Badging API wrapper calls setAppBadge(N), clearAppBadge() on 0, and handles unsupported browsers gracefully', async () => {
  const calls: Array<{ fn: 'set' | 'clear'; arg?: number }> = [];
  const mockNav: AppBadgeNavigator = {
    setAppBadge: async (n?: number) => {
      calls.push({ fn: 'set', arg: n });
    },
    clearAppBadge: async () => {
      calls.push({ fn: 'clear' });
    },
  };

  assert.equal(isBadgingApiSupported(mockNav), true);
  assert.equal(isBadgingApiSupported({}), false);
  assert.equal(isBadgingApiSupported(undefined), false);

  assert.equal(await applyAppBadgeCount(4, mockNav), true);
  assert.equal(await applyAppBadgeCount(0, mockNav), true);
  assert.equal(await applyAppBadgeCount(3, {}), false);

  assert.deepEqual(calls, [
    { fn: 'set', arg: 4 },
    { fn: 'clear' },
  ]);
});

test('computeNextOverdueTickDelayMs returns bounded delay within 1s..60s', () => {
  const delay = computeNextOverdueTickDelayMs(new Date(2026, 11, 1, 10, 0, 30, 0));
  assert.ok(delay >= 1000 && delay <= 60_000);
});

test('parseTaskReminderMinutes handles all preset and custom reminder strings', () => {
  assert.equal(parseTaskReminderMinutes('Alla scadenza', '15m'), 0);
  assert.equal(parseTaskReminderMinutes('Promemoria 5 min prima', '15m'), 5);
  assert.equal(parseTaskReminderMinutes('Promemoria 30 min prima', '15m'), 30);
  assert.equal(parseTaskReminderMinutes('Promemoria 1 ora prima', '15m'), 60);
  assert.equal(parseTaskReminderMinutes('Promemoria 1 giorno prima', '15m'), 1440);
  assert.equal(parseTaskReminderMinutes('Nessun promemoria', '15m'), null);
  assert.equal(parseTaskReminderMinutes(undefined, '30m'), 30);
});

test('Backend scheduler respects user timezone and DST boundaries', () => {
  // Winter CET (UTC+1): 2026-12-01 10:00 Europe/Rome == 09:00 UTC
  const winterUtc = zonedDateTimeToUtcMs('2026-12-01', '10:00', 'Europe/Rome');
  assert.equal(new Date(winterUtc).toISOString(), '2026-12-01T09:00:00.000Z');

  // Summer CEST (UTC+2): 2026-07-15 10:00 Europe/Rome == 08:00 UTC
  const summerUtc = zonedDateTimeToUtcMs('2026-07-15', '10:00', 'Europe/Rome');
  assert.equal(new Date(summerUtc).toISOString(), '2026-07-15T08:00:00.000Z');

  // Date-only task in America/New_York vs Europe/Rome at 2026-12-02 02:00 UTC:
  // In Rome it's 03:00 on Dec 2 (overdue); in New York it's 21:00 on Dec 1 (not overdue yet).
  const task: SchedulerTaskRecord = {
    id: 'tz-task',
    title: 'Timezone check',
    completed: false,
    dueDate: '2026-12-01',
  };
  const instant = new Date('2026-12-02T02:00:00.000Z');
  assert.equal(isServerTaskOverdue(task, instant, 'Europe/Rome'), true);
  assert.equal(isServerTaskOverdue(task, instant, 'America/New_York'), false);
});

test('Backend scheduler emits idempotent dueSoon / overdue candidates and skips inactive/completed/superseded tasks', () => {
  const settings: SchedulerNotificationSettings = {
    enabled: true,
    dueSoonEnabled: true,
    overdueEnabled: true,
    customRemindersEnabled: true,
    defaultLeadTime: '15m',
    timezone: 'Europe/Rome',
  };

  // 09:45 Europe/Rome == 08:45 UTC -> 15 min before 10:00 Europe/Rome
  const dueSoonInstant = new Date('2026-12-01T08:45:00.000Z');
  const activeTask: SchedulerTaskRecord = {
    id: 'task-abc',
    title: 'Call cliente',
    completed: false,
    dueDate: '2026-12-01',
    dueTime: '10:00',
  };

  const dueSoonCandidates = evaluateTaskNotificationCandidates(
    activeTask,
    settings,
    dueSoonInstant
  );
  assert.equal(dueSoonCandidates.length, 1);
  assert.equal(dueSoonCandidates[0].kind, 'dueSoon');
  assert.match(dueSoonCandidates[0].dispatchId, /^[a-zA-Z0-9_-]{1,128}$/);

  // Same dispatchId on next minute tick guarantees idempotency in Firestore transaction
  const nextMinuteCandidates = evaluateTaskNotificationCandidates(
    activeTask,
    settings,
    new Date('2026-12-01T08:46:00.000Z')
  );
  assert.equal(nextMinuteCandidates[0].dispatchId, dueSoonCandidates[0].dispatchId);

  // Explicit "Nessun promemoria" suppresses dueSoon but allows overdue later
  const mutedTask: SchedulerTaskRecord = {
    ...activeTask,
    id: 'task-muted',
    reminder: 'Nessun promemoria',
  };
  assert.equal(
    evaluateTaskNotificationCandidates(mutedTask, settings, dueSoonInstant).length,
    0
  );
  const overdueAfterMuted = evaluateTaskNotificationCandidates(
    mutedTask,
    settings,
    new Date('2026-12-01T09:05:00.000Z')
  );
  assert.equal(overdueAfterMuted.length, 1);
  assert.equal(overdueAfterMuted[0].kind, 'overdue');

  // Completed, deleted, superseded recurrence, or disabled settings emit zero candidates
  assert.equal(
    evaluateTaskNotificationCandidates({ ...activeTask, completed: true }, settings, dueSoonInstant)
      .length,
    0
  );
  assert.equal(
    evaluateTaskNotificationCandidates({ ...activeTask, deleted: true }, settings, dueSoonInstant)
      .length,
    0
  );
  assert.equal(
    evaluateTaskNotificationCandidates(
      { ...activeTask, nextOccurrenceId: 'next-1' },
      settings,
      dueSoonInstant
    ).length,
    0
  );
  assert.equal(
    evaluateTaskNotificationCandidates(
      activeTask,
      { ...settings, enabled: false },
      dueSoonInstant
    ).length,
    0
  );
});

test('FCM payload builder and invalid token error detector behave as expected', () => {
  const payload = buildFcmNotificationPayload(
    {
      dispatchId: 'notif_t1_due',
      taskId: 't1',
      taskTitle: 'Pagare affitto',
      kind: 'overdue',
      dueKey: '2026-12-01T10:00',
      title: 'Attività scaduta',
      body: '"Pagare affitto" era prevista per il 2026-12-01 alle 10:00.',
    },
    3
  );
  assert.equal(payload.data.taskId, 't1');
  assert.equal(payload.data.badgeCount, '3');
  assert.equal(payload.data.url, '/?taskId=t1');
  assert.equal(payload.webpush.fcmOptions.link, '/?taskId=t1');

  assert.equal(isInvalidFcmTokenErrorCode('messaging/registration-token-not-registered'), true);
  assert.equal(isInvalidFcmTokenErrorCode('messaging/invalid-registration-token'), true);
  assert.equal(isInvalidFcmTokenErrorCode('messaging/internal-error'), false);
});

test('PWA PNG icons exist with valid PNG headers and security rules tests include push/device guards', () => {
  const pngFiles = [
    'public/pwa-192x192.png',
    'public/pwa-512x512.png',
    'public/pwa-maskable-512x512.png',
    'public/apple-touch-icon.png',
  ];
  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (const relPath of pngFiles) {
    const absPath = path.resolve(process.cwd(), relPath);
    assert.equal(fs.existsSync(absPath), true, `Missing icon ${relPath}`);
    const bytes = fs.readFileSync(absPath);
    assert.equal(bytes.subarray(0, 8).equals(pngMagic), true, `Invalid PNG signature in ${relPath}`);
  }

  assert.ok(DIRTY_DOZEN_TESTS.some((tc) => tc.id === 'DD-16'));
  assert.ok(DIRTY_DOZEN_TESTS.some((tc) => tc.id === 'DD-18'));
  assert.ok(DIRTY_DOZEN_TESTS.some((tc) => tc.id === 'DD-19'));
});
