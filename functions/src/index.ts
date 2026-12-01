import { initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore, Timestamp } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';
import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import {
  buildFcmNotificationPayload,
  evaluateTaskNotificationCandidates,
  isInvalidFcmTokenErrorCode,
  isServerTaskOverdue,
  NotificationLeadTime,
  SchedulerNotificationSettings,
  SchedulerTaskRecord,
} from './notificationScheduler';

initializeApp();

const FIRESTORE_DATABASE_ID =
  process.env.FIRESTORE_DATABASE_ID ||
  'ai-studio-1ab3f7af-15dd-443e-b7f9-b1b475d8d65e';

const db = getFirestore(FIRESTORE_DATABASE_ID);
const messaging = getMessaging();

const DEFAULT_SETTINGS: SchedulerNotificationSettings = {
  enabled: false,
  dueSoonEnabled: true,
  overdueEnabled: true,
  customRemindersEnabled: true,
  defaultLeadTime: '15m',
  timezone: 'Europe/Rome',
};

function normalizeSettings(raw: unknown): SchedulerNotificationSettings {
  if (!raw || typeof raw !== 'object') return DEFAULT_SETTINGS;
  const r = raw as Record<string, unknown>;
  const allowed: NotificationLeadTime[] = ['at_due', '5m', '15m', '30m', '1h', '1d'];
  return {
    enabled: Boolean(r.enabled),
    dueSoonEnabled: r.dueSoonEnabled !== false,
    overdueEnabled: r.overdueEnabled !== false,
    customRemindersEnabled: r.customRemindersEnabled !== false,
    defaultLeadTime: allowed.includes(r.defaultLeadTime as NotificationLeadTime)
      ? (r.defaultLeadTime as NotificationLeadTime)
      : '15m',
    timezone: typeof r.timezone === 'string' && r.timezone.trim() ? r.timezone.trim() : 'Europe/Rome',
  };
}

/**
 * Scheduled Cloud Function running every 1 minute to evaluate due-soon & overdue
 * tasks across users with active push notifications and dispatch idempotent FCM messages.
 */
export const dispatchScheduledNotifications = onSchedule(
  {
    schedule: 'every 1 minutes',
    timeZone: 'UTC',
    region: 'europe-west1',
    memory: '256MiB',
  },
  async () => {
    const now = new Date();
    const usersSnap = await db.collection('users').get();

    for (const userDoc of usersSnap.docs) {
      const uid = userDoc.id;

      const [prefSnap, devicesSnap, tasksSnap] = await Promise.all([
        db.doc(`users/${uid}/preferences/settings`).get(),
        db
          .collection(`users/${uid}/devices`)
          .where('notificationsEnabled', '==', true)
          .get(),
        db.collection(`users/${uid}/tasks`).where('completed', '==', false).get(),
      ]);

      const settings = normalizeSettings(prefSnap.data()?.notificationSettings);
      if (!settings.enabled) continue;

      const deviceEntries = devicesSnap.docs
        .map((d) => ({
          ref: d.ref,
          token: String(d.data().token ?? '').trim(),
          permission: String(d.data().permission ?? 'default'),
        }))
        .filter((d) => d.token.length > 0 && d.permission === 'granted');

      if (deviceEntries.length === 0) continue;

      const activeTasks: SchedulerTaskRecord[] = tasksSnap.docs.map((t) => {
        const data = t.data();
        return {
          id: t.id,
          title: String(data.title ?? ''),
          completed: Boolean(data.completed),
          deleted: Boolean(data.deleted),
          dueDate: typeof data.dueDate === 'string' ? data.dueDate : null,
          dueTime: typeof data.dueTime === 'string' ? data.dueTime : null,
          reminder: typeof data.reminder === 'string' ? data.reminder : null,
          nextOccurrenceId:
            typeof data.nextOccurrenceId === 'string' ? data.nextOccurrenceId : null,
        };
      });

      const realOverdueCount = activeTasks.filter((task) =>
        isServerTaskOverdue(task, now, settings.timezone)
      ).length;

      for (const task of activeTasks) {
        const candidates = evaluateTaskNotificationCandidates(task, settings, now);
        for (const candidate of candidates) {
          const logRef = db.doc(`users/${uid}/notificationLogs/${candidate.dispatchId}`);

          // Atomic idempotency claim before calling FCM
          const claimed = await db.runTransaction(async (tx) => {
            const existingLog = await tx.get(logRef);
            if (existingLog.exists) {
              const status = existingLog.data()?.status;
              if (status === 'sent' || status === 'pending' || status === 'cancelled') {
                return false;
              }
            }
            tx.set(logRef, {
              uid,
              taskId: candidate.taskId,
              kind: candidate.kind,
              dueKey: candidate.dueKey,
              status: 'pending',
              sentCount: 0,
              failureCount: 0,
              createdAt: Timestamp.fromDate(now),
              updatedAt: Timestamp.fromDate(now),
            });
            return true;
          });

          if (!claimed) continue;

          try {
            const tokens = deviceEntries.map((d) => d.token);
            const payload = buildFcmNotificationPayload(candidate, realOverdueCount);
            const response = await messaging.sendEachForMulticast({
              tokens,
              notification: payload.notification,
              data: payload.data,
              webpush: payload.webpush,
            });

            // Prune invalid / unregistered FCM tokens
            const invalidRemovals: Promise<unknown>[] = [];
            response.responses.forEach((res, idx) => {
              if (!res.success && isInvalidFcmTokenErrorCode(res.error?.code)) {
                invalidRemovals.push(
                  deviceEntries[idx].ref.delete().catch(() => undefined)
                );
              }
            });
            await Promise.all(invalidRemovals);

            await logRef.update({
              status: response.successCount > 0 ? 'sent' : 'failed',
              sentCount: response.successCount,
              failureCount: response.failureCount,
              updatedAt: FieldValue.serverTimestamp(),
            });
          } catch {
            await logRef.update({
              status: 'failed',
              updatedAt: FieldValue.serverTimestamp(),
            });
          }
        }
      }
    }
  }
);

/**
 * Firestore trigger keeping dispatch deduplication aligned when tasks are completed,
 * rescheduled, or deleted so stale notifications are cancelled cleanly.
 */
export const onTaskChangedSyncNotifications = onDocumentWritten(
  {
    document: 'users/{uid}/tasks/{taskId}',
    database: FIRESTORE_DATABASE_ID,
    region: 'europe-west1',
  },
  async (event) => {
    const uid = event.params.uid;
    const taskId = event.params.taskId;
    const after = event.data?.after.data();
    const before = event.data?.before.data();

    const becameDeleted = !event.data?.after.exists || Boolean(after?.deleted);
    const becameCompleted = Boolean(after?.completed);
    const dueChanged =
      before?.dueDate !== after?.dueDate || before?.dueTime !== after?.dueTime;

    if (!becameDeleted && !becameCompleted && !dueChanged) {
      return;
    }

    // If a due date/time changed, allow fresh notifications on the new schedule by
    // deleting pending logs tied to the prior due key, or mark completed/deleted logs cancelled.
    const logsSnap = await db
      .collection(`users/${uid}/notificationLogs`)
      .where('taskId', '==', taskId)
      .get();

    const batch = db.batch();
    let ops = 0;
    for (const logDoc of logsSnap.docs) {
      if (becameDeleted || becameCompleted) {
        if (logDoc.data().status === 'pending') {
          batch.update(logDoc.ref, {
            status: 'cancelled',
            updatedAt: FieldValue.serverTimestamp(),
          });
          ops++;
        }
      } else if (dueChanged && logDoc.data().status !== 'sent') {
        batch.delete(logDoc.ref);
        ops++;
      }
    }

    if (ops > 0) {
      await batch.commit();
    }
  }
);
