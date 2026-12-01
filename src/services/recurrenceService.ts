import { Attachment, Task } from '../types';
import {
  APP_TODAY_ISO,
  buildDeterministicOccurrenceId,
  buildNextOccurrenceDraft,
  computeNextRecurrenceDueDate,
} from '../utils/recurrenceEngine';

export interface TaskCompletionPatch {
  completed: boolean;
  completedAt: string | null;
  nextOccurrenceId?: string | null;
  recurrenceSeriesId?: string | null;
}

export interface RecurrenceTransactionContext {
  getTask(taskId: string): Promise<Task | null>;
  isSeriesCancelled(seriesId: string): Promise<boolean>;
  taskExists(taskId: string): Promise<boolean>;
  updateTaskCompletion(taskId: string, patch: TaskCompletionPatch): void;
  createNextOccurrenceTask(
    nextTaskId: string,
    taskDraft: Omit<Task, 'id'>,
    attachments: Attachment[]
  ): void;
}

export interface RecurrenceStoreAdapter {
  isOnline(): boolean;
  loadTaskAttachments(uid: string, taskId: string): Promise<Attachment[]>;
  updateTaskCompletionOffline(
    uid: string,
    taskId: string,
    patch: { completed: boolean; completedAt: string | null }
  ): Promise<void>;
  runTransaction<T>(
    uid: string,
    executor: (tx: RecurrenceTransactionContext) => Promise<T>
  ): Promise<T>;
  cancelSeriesAndDeleteTasks(uid: string, seriesId: string): Promise<number>;
}

export type RecurrenceCompletionOutcome =
  | 'reopened'
  | 'completed-non-recurring'
  | 'completed-series-ended'
  | 'completed-series-cancelled'
  | 'completed-generated'
  | 'already-completed'
  | 'already-generated'
  | 'offline-queued'
  | 'deleted';

export interface RecurrenceCompletionResult {
  completed: boolean;
  outcome: RecurrenceCompletionOutcome;
  createdTaskId: string | null;
  nextDueDate: string | null;
  nextOccurrenceLabel: string | null;
  offlinePending: boolean;
}

function isOfflineOrUnavailableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = String((err as { code?: unknown }).code ?? '').toLowerCase();
  const msg = String((err as { message?: unknown }).message ?? '').toLowerCase();
  return (
    code.includes('unavailable') ||
    code.includes('failed-precondition') ||
    msg.includes('client is offline') ||
    msg.includes('network') ||
    msg.includes('unavailable')
  );
}

/**
 * Centralized, transactional, idempotent completion & immediate recurrence generation.
 * Used across all Desktop & Mobile views without per-view divergence.
 */
export async function completeTaskWithImmediateRecurrence(
  uid: string,
  task: Task,
  adapter: RecurrenceStoreAdapter,
  options: { completionDateIso?: string } = {}
): Promise<RecurrenceCompletionResult> {
  const completionDateIso = options.completionDateIso ?? APP_TODAY_ISO;
  const nextCompleted = !task.completed;

  // Reopening a completed task NEVER modifies recurrenceSeriesId or deletes/duplicates nextOccurrenceId
  if (!nextCompleted) {
    await adapter.updateTaskCompletionOffline(uid, task.id, {
      completed: false,
      completedAt: null,
    });
    return {
      completed: false,
      outcome: 'reopened',
      createdTaskId: null,
      nextDueDate: null,
      nextOccurrenceLabel: null,
      offlinePending: false,
    };
  }

  // Offline completion: queue completion write locally and defer generation until sync
  if (!adapter.isOnline()) {
    await adapter.updateTaskCompletionOffline(uid, task.id, {
      completed: true,
      completedAt: completionDateIso,
    });
    return {
      completed: true,
      outcome: 'offline-queued',
      createdTaskId: null,
      nextDueDate: null,
      nextOccurrenceLabel: null,
      offlinePending: task.recurrence.type !== 'none' && !task.nextOccurrenceId,
    };
  }

  // Preload attachment references outside the Firestore transaction (single-doc tx rule)
  const expectedAttachmentCount = Math.max(
    task.attachments.length,
    task.attachmentCount ?? 0
  );
  const preloadedAttachments =
    task.recurrence.type !== 'none' && expectedAttachmentCount > 0
      ? await adapter.loadTaskAttachments(uid, task.id)
      : [];

  try {
    return await adapter.runTransaction(uid, async (tx) => {
      const freshTask = await tx.getTask(task.id);
      if (!freshTask) {
        return {
          completed: false,
          outcome: 'deleted',
          createdTaskId: null,
          nextDueDate: null,
          nextOccurrenceLabel: null,
          offlinePending: false,
        };
      }

      if (freshTask.completed) {
        return {
          completed: true,
          outcome: 'already-completed',
          createdTaskId: freshTask.nextOccurrenceId ?? null,
          nextDueDate: null,
          nextOccurrenceLabel: freshTask.recurrence.nextOccurrence ?? null,
          offlinePending: false,
        };
      }

      // Non-recurring or recurrence disabled prior to completion
      if (!freshTask.recurrence || freshTask.recurrence.type === 'none') {
        tx.updateTaskCompletion(freshTask.id, {
          completed: true,
          completedAt: completionDateIso,
        });
        return {
          completed: true,
          outcome: 'completed-non-recurring',
          createdTaskId: null,
          nextDueDate: null,
          nextOccurrenceLabel: null,
          offlinePending: false,
        };
      }

      // Idempotency lock: an earlier completion already generated the successor
      if (freshTask.nextOccurrenceId) {
        tx.updateTaskCompletion(freshTask.id, {
          completed: true,
          completedAt: completionDateIso,
        });
        return {
          completed: true,
          outcome: 'already-generated',
          createdTaskId: freshTask.nextOccurrenceId,
          nextDueDate: null,
          nextOccurrenceLabel: freshTask.recurrence.nextOccurrence ?? null,
          offlinePending: false,
        };
      }

      const seriesId = freshTask.recurrenceSeriesId || freshTask.id;
      const seriesCancelled = await tx.isSeriesCancelled(seriesId);
      if (seriesCancelled) {
        tx.updateTaskCompletion(freshTask.id, {
          completed: true,
          completedAt: completionDateIso,
        });
        return {
          completed: true,
          outcome: 'completed-series-cancelled',
          createdTaskId: null,
          nextDueDate: null,
          nextOccurrenceLabel: null,
          offlinePending: false,
        };
      }

      const nextDueDate = computeNextRecurrenceDueDate(
        freshTask.dueDate,
        freshTask.recurrence,
        completionDateIso
      );
      if (!nextDueDate) {
        tx.updateTaskCompletion(freshTask.id, {
          completed: true,
          completedAt: completionDateIso,
        });
        return {
          completed: true,
          outcome: 'completed-series-ended',
          createdTaskId: null,
          nextDueDate: null,
          nextOccurrenceLabel: null,
          offlinePending: false,
        };
      }

      const nextIndex = (freshTask.occurrenceIndex ?? 0) + 1;
      const nextTaskId = buildDeterministicOccurrenceId(
        freshTask.id,
        seriesId,
        nextIndex
      );
      const alreadyExists = await tx.taskExists(nextTaskId);

      if (alreadyExists) {
        tx.updateTaskCompletion(freshTask.id, {
          completed: true,
          completedAt: completionDateIso,
          nextOccurrenceId: nextTaskId,
          recurrenceSeriesId: seriesId,
        });
        return {
          completed: true,
          outcome: 'already-generated',
          createdTaskId: nextTaskId,
          nextDueDate,
          nextOccurrenceLabel: freshTask.recurrence.nextOccurrence ?? null,
          offlinePending: false,
        };
      }

      const effectiveAttachments =
        preloadedAttachments.length > 0
          ? preloadedAttachments
          : freshTask.attachments;

      const draft = buildNextOccurrenceDraft({
        sourceTask: freshTask,
        seriesId,
        nextTaskId,
        nextDueDate,
        nextOccurrenceIndex: nextIndex,
        sourceAttachments: effectiveAttachments,
        createdIso: completionDateIso,
      });

      tx.updateTaskCompletion(freshTask.id, {
        completed: true,
        completedAt: completionDateIso,
        nextOccurrenceId: nextTaskId,
        recurrenceSeriesId: seriesId,
      });
      tx.createNextOccurrenceTask(nextTaskId, draft.task, draft.attachments);

      return {
        completed: true,
        outcome: 'completed-generated',
        createdTaskId: nextTaskId,
        nextDueDate,
        nextOccurrenceLabel: draft.task.recurrence.nextOccurrence ?? null,
        offlinePending: false,
      };
    });
  } catch (err) {
    // If connectivity drops right as we try the transaction, gracefully queue offline completion
    if (isOfflineOrUnavailableError(err)) {
      await adapter.updateTaskCompletionOffline(uid, task.id, {
        completed: true,
        completedAt: completionDateIso,
      });
      return {
        completed: true,
        outcome: 'offline-queued',
        createdTaskId: null,
        nextDueDate: null,
        nextOccurrenceLabel: null,
        offlinePending: task.recurrence.type !== 'none' && !task.nextOccurrenceId,
      };
    }
    throw err;
  }
}

/**
 * Reconciles a recurring task that was completed while offline once Firestore synchronization succeeds.
 * Safe to invoke concurrently or repeatedly; protected by server transaction + deterministic IDs.
 */
export async function reconcilePendingRecurringCompletion(
  uid: string,
  task: Task,
  adapter: RecurrenceStoreAdapter,
  options: { referenceDateIso?: string } = {}
): Promise<RecurrenceCompletionResult> {
  const referenceDateIso =
    options.referenceDateIso ?? task.completedAt ?? APP_TODAY_ISO;

  if (!adapter.isOnline()) {
    return {
      completed: task.completed,
      outcome: 'offline-queued',
      createdTaskId: null,
      nextDueDate: null,
      nextOccurrenceLabel: null,
      offlinePending: true,
    };
  }

  const expectedAttachmentCount = Math.max(
    task.attachments.length,
    task.attachmentCount ?? 0
  );
  const preloadedAttachments =
    expectedAttachmentCount > 0
      ? await adapter.loadTaskAttachments(uid, task.id)
      : [];

  return adapter.runTransaction(uid, async (tx) => {
    const freshTask = await tx.getTask(task.id);
    if (!freshTask) {
      return {
        completed: false,
        outcome: 'deleted',
        createdTaskId: null,
        nextDueDate: null,
        nextOccurrenceLabel: null,
        offlinePending: false,
      };
    }

    if (!freshTask.completed) {
      return {
        completed: false,
        outcome: 'reopened',
        createdTaskId: null,
        nextDueDate: null,
        nextOccurrenceLabel: null,
        offlinePending: false,
      };
    }

    if (!freshTask.recurrence || freshTask.recurrence.type === 'none') {
      return {
        completed: true,
        outcome: 'completed-non-recurring',
        createdTaskId: null,
        nextDueDate: null,
        nextOccurrenceLabel: null,
        offlinePending: false,
      };
    }

    if (freshTask.nextOccurrenceId) {
      return {
        completed: true,
        outcome: 'already-generated',
        createdTaskId: freshTask.nextOccurrenceId,
        nextDueDate: null,
        nextOccurrenceLabel: freshTask.recurrence.nextOccurrence ?? null,
        offlinePending: false,
      };
    }

    const seriesId = freshTask.recurrenceSeriesId || freshTask.id;
    const seriesCancelled = await tx.isSeriesCancelled(seriesId);
    if (seriesCancelled) {
      return {
        completed: true,
        outcome: 'completed-series-cancelled',
        createdTaskId: null,
        nextDueDate: null,
        nextOccurrenceLabel: null,
        offlinePending: false,
      };
    }

    const completionIso = freshTask.completedAt ?? referenceDateIso;
    const nextDueDate = computeNextRecurrenceDueDate(
      freshTask.dueDate,
      freshTask.recurrence,
      completionIso
    );
    if (!nextDueDate) {
      return {
        completed: true,
        outcome: 'completed-series-ended',
        createdTaskId: null,
        nextDueDate: null,
        nextOccurrenceLabel: null,
        offlinePending: false,
      };
    }

    const nextIndex = (freshTask.occurrenceIndex ?? 0) + 1;
    const nextTaskId = buildDeterministicOccurrenceId(
      freshTask.id,
      seriesId,
      nextIndex
    );
    const alreadyExists = await tx.taskExists(nextTaskId);

    if (alreadyExists) {
      tx.updateTaskCompletion(freshTask.id, {
        completed: true,
        completedAt: completionIso,
        nextOccurrenceId: nextTaskId,
        recurrenceSeriesId: seriesId,
      });
      return {
        completed: true,
        outcome: 'already-generated',
        createdTaskId: nextTaskId,
        nextDueDate,
        nextOccurrenceLabel: freshTask.recurrence.nextOccurrence ?? null,
        offlinePending: false,
      };
    }

    const effectiveAttachments =
      preloadedAttachments.length > 0
        ? preloadedAttachments
        : freshTask.attachments;

    const draft = buildNextOccurrenceDraft({
      sourceTask: freshTask,
      seriesId,
      nextTaskId,
      nextDueDate,
      nextOccurrenceIndex: nextIndex,
      sourceAttachments: effectiveAttachments,
      createdIso: completionIso,
    });

    tx.updateTaskCompletion(freshTask.id, {
      completed: true,
      completedAt: completionIso,
      nextOccurrenceId: nextTaskId,
      recurrenceSeriesId: seriesId,
    });
    tx.createNextOccurrenceTask(nextTaskId, draft.task, draft.attachments);

    return {
      completed: true,
      outcome: 'completed-generated',
      createdTaskId: nextTaskId,
      nextDueDate,
      nextOccurrenceLabel: draft.task.recurrence.nextOccurrence ?? null,
      offlinePending: false,
    };
  });
}
