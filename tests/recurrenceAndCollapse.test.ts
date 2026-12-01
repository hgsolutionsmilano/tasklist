import assert from 'node:assert/strict';
import test from 'node:test';
import {
  fetchAttachmentBytes,
  prepareAttachmentFile,
  StorageDriver,
  StorageObjectMetadata,
  uploadPreparedAttachment,
} from '../src/services/attachmentService';
import {
  completeTaskWithImmediateRecurrence,
  reconcilePendingRecurringCompletion,
  RecurrenceStoreAdapter,
  RecurrenceTransactionContext,
} from '../src/services/recurrenceService';
import { Attachment, Task } from '../src/types';
import {
  CollapsedViewsMap,
  getViewCollapseKey,
  mergeCollapsedViews,
  sanitizeCollapsedViewsMap,
  setCollapsedStateForView,
} from '../src/utils/collapsePreferences';
import {
  addUtcMonthsClamped,
  addUtcYearsClamped,
  buildNextOccurrenceDraft,
  buildRecurrenceRule,
  computeNextRecurrenceDueDate,
  detectNaturalRecurrenceInText,
} from '../src/utils/recurrenceEngine';

// ---------------------------------------------------------------------------
// In-Memory Transactional Firestore Simulator for Idempotency & Concurrency
// ---------------------------------------------------------------------------
function createInMemoryRecurrenceStore(initialTasks: Task[], initialOnline = true) {
  let online = initialOnline;
  const tasks = new Map<string, Task>();
  const seriesTombstones = new Map<string, boolean>(); // true = active, false = cancelled
  const attachmentsByTask = new Map<string, Attachment[]>();
  let forceRetryOnce = false;
  let txLock = Promise.resolve();

  for (const t of initialTasks) {
    tasks.set(t.id, structuredClone(t));
    if (t.attachments.length > 0) {
      attachmentsByTask.set(t.id, structuredClone(t.attachments));
    }
  }

  const runInsideMutex = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = txLock;
    let release!: () => void;
    txLock = new Promise<void>((res) => {
      release = res;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  const adapter: RecurrenceStoreAdapter = {
    isOnline: () => online,
    async loadTaskAttachments(_uid, taskId) {
      return structuredClone(attachmentsByTask.get(taskId) ?? []);
    },
    async updateTaskCompletionOffline(_uid, taskId, patch) {
      const existing = tasks.get(taskId);
      if (!existing) return;
      tasks.set(taskId, {
        ...existing,
        completed: patch.completed,
        completedAt: patch.completedAt ?? undefined,
      });
    },
    async runTransaction<T>(_uid: string, executor: (tx: RecurrenceTransactionContext) => Promise<T>) {
      if (!online) {
        const err = new Error('client is offline') as Error & { code: string };
        err.code = 'unavailable';
        throw err;
      }
      return runInsideMutex(async () => {
        const attempts = forceRetryOnce ? 2 : 1;
        forceRetryOnce = false;

        let finalResult!: T;
        for (let attempt = 0; attempt < attempts; attempt++) {
          // Stage writes per transaction attempt; only commit on the last attempt
          const stagedUpdates = new Map<string, Partial<Task>>();
          const stagedCreates = new Map<string, { task: Task; attachments: Attachment[] }>();

          const txCtx: RecurrenceTransactionContext = {
            async getTask(taskId) {
              const t = tasks.get(taskId);
              return t ? structuredClone(t) : null;
            },
            async isSeriesCancelled(seriesId) {
              return seriesTombstones.get(seriesId) === false;
            },
            async taskExists(taskId) {
              return tasks.has(taskId);
            },
            updateTaskCompletion(taskId, patch) {
              stagedUpdates.set(taskId, {
                completed: patch.completed,
                completedAt: patch.completedAt ?? undefined,
                ...(patch.nextOccurrenceId !== undefined
                  ? { nextOccurrenceId: patch.nextOccurrenceId }
                  : {}),
                ...(patch.recurrenceSeriesId !== undefined
                  ? { recurrenceSeriesId: patch.recurrenceSeriesId }
                  : {}),
              });
            },
            createNextOccurrenceTask(nextTaskId, draft, atts) {
              if (tasks.has(nextTaskId)) {
                throw new Error(`Duplicate document write detected: ${nextTaskId}`);
              }
              stagedCreates.set(nextTaskId, {
                task: { ...structuredClone(draft), id: nextTaskId },
                attachments: structuredClone(atts),
              });
            },
          };

          finalResult = await executor(txCtx);

          // Simulate optimistic contention retry on attempt 0
          if (attempt < attempts - 1) {
            continue;
          }

          // Commit staged changes atomically
          for (const [id, patch] of stagedUpdates.entries()) {
            const cur = tasks.get(id);
            if (cur) {
              tasks.set(id, { ...cur, ...patch });
            }
          }
          for (const [id, created] of stagedCreates.entries()) {
            tasks.set(id, created.task);
            attachmentsByTask.set(id, created.attachments);
          }
        }
        return finalResult;
      });
    },
    async cancelSeriesAndDeleteTasks(_uid, seriesId) {
      seriesTombstones.set(seriesId, false);
      let deleted = 0;
      for (const [id, t] of Array.from(tasks.entries())) {
        if (id === seriesId || t.recurrenceSeriesId === seriesId) {
          tasks.delete(id);
          attachmentsByTask.delete(id);
          deleted++;
        }
      }
      return deleted;
    },
  };

  return {
    adapter,
    tasks,
    attachmentsByTask,
    seriesTombstones,
    setOnline(val: boolean) {
      online = val;
    },
    triggerRetryOnNextTransaction() {
      forceRetryOnce = true;
    },
  };
}

function makeSampleRecurringTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-rec-1',
    title: 'Inviare fattura mensile',
    notes: 'Allegare PDF firmato al portale clienti',
    completed: false,
    dueDate: '2026-12-01',
    dueTime: '09:30',
    reminder: 'Promemoria 15 min prima',
    listId: 'lavoro',
    priority: 'high',
    recurrence: buildRecurrenceRule('monthly', { dayOfMonth: 1, referenceDate: '2026-12-01' }),
    subtasks: [
      { id: 'sub-1', title: 'Generare PDF', completed: true },
      { id: 'sub-2', title: 'Verificare IBAN', completed: true },
    ],
    attachments: [],
    attachmentCount: 0,
    createdAtLabel: '1 Dic 2026',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. Collapsed Completed Tasks State & Multi-View Isolation
// ---------------------------------------------------------------------------
test('Collapsed completed preferences persist per view without cross-view interference and sanitize bounds', () => {
  const allViews = [
    getViewCollapseKey('desktop', 'oggi'),
    getViewCollapseKey('desktop', 'prossimi-7'),
    getViewCollapseKey('desktop', 'inbox'),
    getViewCollapseKey('desktop', 'ricorrenti'),
    getViewCollapseKey('desktop', 'list:lavoro'),
    getViewCollapseKey('desktop', 'search'),
    getViewCollapseKey('mobile', 'oggi'),
    getViewCollapseKey('mobile', 'calendario'),
    getViewCollapseKey('mobile', 'liste:lavoro'),
    getViewCollapseKey('mobile', 'ricorrenti'),
    getViewCollapseKey('mobile', 'search'),
  ];

  let state: CollapsedViewsMap = {};
  // Collapse desktop:oggi and mobile:calendario; leave all others expanded (undefined/false)
  state = setCollapsedStateForView(state, allViews[0], true);
  state = setCollapsedStateForView(state, allViews[7], true);

  assert.equal(state[allViews[0]], true);
  assert.equal(state[allViews[7]], true);
  for (const key of allViews) {
    if (key !== allViews[0] && key !== allViews[7]) {
      assert.equal(Boolean(state[key]), false, `${key} should remain independent`);
    }
  }

  // Expand desktop:oggi again without affecting mobile:calendario
  state = setCollapsedStateForView(state, allViews[0], false);
  assert.equal(state[allViews[0]], false);
  assert.equal(state[allViews[7]], true);

  // Merge local + remote preferences & verify invalid keys/values are stripped
  const dirtyRemote = sanitizeCollapsedViewsMap({
    'desktop:prossimi-7': true,
    'bad key with spaces': true,
    'desktop:oggi': 'invalid-not-bool',
  });
  const merged = mergeCollapsedViews(state, dirtyRemote);
  assert.equal(merged['desktop:prossimi-7'], true);
  assert.equal(merged['mobile:calendario'], true);
  assert.equal(merged['desktop:oggi'], false);
  assert.equal('bad key with spaces' in merged, false);

  // Enforce 50-key cap
  let overflow: CollapsedViewsMap = {};
  for (let i = 0; i < 65; i++) {
    overflow = setCollapsedStateForView(overflow, `desktop:list:item-${i}`, true);
  }
  assert.ok(Object.keys(overflow).length <= 50);
  assert.equal(overflow['desktop:list:item-64'], true);
});

// ---------------------------------------------------------------------------
// 2. Recurrence Date Math across Frequencies, Month-End Clamping, Leap Years & UTC Safety
// ---------------------------------------------------------------------------
test('Calculates next recurrence dates accurately for daily, weekly, every X weeks, monthly clamping, yearly & leap years', () => {
  // Daily & every 3 days
  assert.equal(
    computeNextRecurrenceDueDate('2026-12-31', buildRecurrenceRule('daily')),
    '2027-01-01'
  );
  assert.equal(
    computeNextRecurrenceDueDate(
      '2026-12-01',
      buildRecurrenceRule('custom', { interval: 3, unit: 'days' })
    ),
    '2026-12-04'
  );

  // Weekly single weekday & every 2 weeks (2026-12-01 is Tuesday index 1)
  assert.equal(
    computeNextRecurrenceDueDate(
      '2026-12-01',
      buildRecurrenceRule('weekly', { weekdays: [1], interval: 1 })
    ),
    '2026-12-08'
  );
  assert.equal(
    computeNextRecurrenceDueDate(
      '2026-12-01',
      buildRecurrenceRule('weekly', { weekdays: [1], interval: 2 })
    ),
    '2026-12-15'
  );

  // Multi-weekday Mar/Gio/Sab (1, 3, 5)
  const multiRule = buildRecurrenceRule('weekly', { weekdays: [1, 3, 5] });
  assert.equal(computeNextRecurrenceDueDate('2026-12-01', multiRule), '2026-12-03');
  assert.equal(computeNextRecurrenceDueDate('2026-12-03', multiRule), '2026-12-05');
  assert.equal(computeNextRecurrenceDueDate('2026-12-05', multiRule), '2026-12-08');

  // Monthly month-end clamping WITH anchor day preservation (Jan 31 -> Feb 28 -> Mar 31 -> Apr 30)
  const monthly31 = buildRecurrenceRule('monthly', {
    dayOfMonth: 31,
    referenceDate: '2026-01-31',
  });
  const feb = computeNextRecurrenceDueDate('2026-01-31', monthly31);
  assert.equal(feb, '2026-02-28');
  const mar = computeNextRecurrenceDueDate(feb, monthly31);
  assert.equal(mar, '2026-03-31');
  const apr = computeNextRecurrenceDueDate(mar, monthly31);
  assert.equal(apr, '2026-04-30');

  // Leap year Feb in 2024
  assert.equal(addUtcMonthsClamped('2024-01-31', 1, 31), '2024-02-29');

  // Every 3 months
  assert.equal(
    computeNextRecurrenceDueDate(
      '2026-11-30',
      buildRecurrenceRule('monthly', { dayOfMonth: 30, interval: 3 })
    ),
    '2027-02-28'
  );

  // Yearly & Leap year Feb 29 -> 2025-02-28 -> 2028-02-29 when anchor preserved
  const leapRule = buildRecurrenceRule('yearly', {
    monthOfYear: 2,
    dayOfMonth: 29,
    referenceDate: '2024-02-29',
  });
  assert.equal(computeNextRecurrenceDueDate('2024-02-29', leapRule), '2025-02-28');
  assert.equal(addUtcYearsClamped('2025-02-28', 3, 2, 29), '2028-02-29');

  // Every 2 years
  assert.equal(
    computeNextRecurrenceDueDate(
      '2026-12-01',
      buildRecurrenceRule('yearly', { interval: 2, referenceDate: '2026-12-01' })
    ),
    '2028-12-01'
  );

  // End date cutoff
  assert.equal(
    computeNextRecurrenceDueDate('2026-12-10', {
      ...buildRecurrenceRule('daily'),
      endDate: '2026-12-10',
    }),
    null
  );

  // Natural language recurrence parsing
  const parsed2w = detectNaturalRecurrenceInText('Report team ogni 2 settimane', '2026-12-01');
  assert.equal(parsed2w.cleanedTitle, 'Report team');
  assert.equal(parsed2w.recurrence?.type, 'weekly');
  assert.equal(parsed2w.recurrence?.interval, 2);

  const parsedYear = detectNaturalRecurrenceInText('Rinnovo dominio ogni anno', '2026-12-01');
  assert.equal(parsedYear.cleanedTitle, 'Rinnovo dominio');
  assert.equal(parsedYear.recurrence?.type, 'yearly');
});

// ---------------------------------------------------------------------------
// 3. Immediate Next Occurrence Creation, Metadata Inheritance & Shared Attachments
// ---------------------------------------------------------------------------
test('Completing recurring task immediately generates next occurrence with inherited metadata, reset subtasks, and shared Storage attachment', async () => {
  const objects = new Map<string, { bytes: Uint8Array; meta: StorageObjectMetadata }>();
  const storageDriver: StorageDriver = {
    async uploadBytes(path, bytes, metadata) {
      const copy = new Uint8Array(bytes);
      const meta: StorageObjectMetadata = {
        size: copy.byteLength,
        contentType: metadata.contentType,
        customMetadata: metadata.customMetadata,
      };
      objects.set(path, { bytes: copy, meta });
      return meta;
    },
    async getBytes(path) {
      const found = objects.get(path);
      if (!found) throw new Error('not found');
      return new Uint8Array(found.bytes);
    },
    async getMetadata(path) {
      const found = objects.get(path);
      if (!found) throw new Error('not found');
      return found.meta;
    },
    async deleteObject(path) {
      objects.delete(path);
    },
  };

  const pdfBytes = new TextEncoder().encode('%PDF-1.7\nFattura test allegato\n%%EOF');
  const prepared = await prepareAttachmentFile({
    name: 'Fattura_Dic.pdf',
    size: pdfBytes.byteLength,
    type: 'application/pdf',
    arrayBuffer: async () => pdfBytes.slice().buffer,
  });
  const storedAtt = await uploadPreparedAttachment(
    'user-1',
    'task-rec-1',
    prepared,
    storageDriver
  );

  const task = makeSampleRecurringTask({
    attachments: [storedAtt],
    attachmentCount: 1,
  });
  const store = createInMemoryRecurrenceStore([task]);

  const result = await completeTaskWithImmediateRecurrence(
    'user-1',
    task,
    store.adapter,
    { completionDateIso: '2026-12-01' }
  );

  assert.equal(result.outcome, 'completed-generated');
  assert.equal(result.nextDueDate, '2027-01-01');
  assert.ok(result.createdTaskId);
  assert.equal(store.tasks.size, 2);

  const completedOrig = store.tasks.get('task-rec-1')!;
  const nextTask = store.tasks.get(result.createdTaskId!)!;

  assert.equal(completedOrig.completed, true);
  assert.equal(completedOrig.completedAt, '2026-12-01');
  assert.equal(completedOrig.nextOccurrenceId, nextTask.id);
  assert.equal(completedOrig.recurrenceSeriesId, 'task-rec-1');

  assert.equal(nextTask.completed, false);
  assert.equal(nextTask.completedAt, undefined);
  assert.equal(nextTask.dueDate, '2027-01-01');
  assert.equal(nextTask.dueTime, '09:30');
  assert.equal(nextTask.reminder, 'Promemoria 15 min prima');
  assert.equal(nextTask.listId, 'lavoro');
  assert.equal(nextTask.priority, 'high');
  assert.equal(nextTask.title, task.title);
  assert.equal(nextTask.notes, task.notes);
  assert.equal(nextTask.previousOccurrenceId, 'task-rec-1');
  assert.equal(nextTask.recurrenceSeriesId, 'task-rec-1');
  assert.equal(nextTask.occurrenceIndex, 1);

  // Subtasks are inherited with completed reset to false
  assert.equal(nextTask.subtasks.length, 2);
  assert.ok(nextTask.subtasks.every((s) => s.completed === false));

  // Storage blob was NOT duplicated (still only 1 object in Storage), and shared attachment downloads cleanly
  assert.equal(objects.size, 1);
  const inheritedAtts = store.attachmentsByTask.get(nextTask.id)!;
  assert.equal(inheritedAtts.length, 1);
  assert.equal(inheritedAtts[0].sharedStorageRef, true);
  assert.equal(inheritedAtts[0].sourceTaskId, 'task-rec-1');
  assert.equal(inheritedAtts[0].sourceAttachmentId, storedAtt.id);

  const downloaded = await fetchAttachmentBytes(inheritedAtts[0], 'user-1', storageDriver);
  assert.equal(Buffer.compare(Buffer.from(downloaded.bytes), Buffer.from(pdfBytes)), 0);
});

// ---------------------------------------------------------------------------
// 4. Strict Idempotency: Double-Clicks, Concurrent Devices, Retries, Reopen+Recomplete
// ---------------------------------------------------------------------------
test('Prevents duplicate occurrence generation across concurrent calls, transaction retries, and reopen-then-recomplete', async () => {
  const task = makeSampleRecurringTask({
    recurrence: buildRecurrenceRule('daily', { referenceDate: '2026-12-01' }),
  });
  const store = createInMemoryRecurrenceStore([task]);

  // 1. Concurrent / double-click invocations
  const [res1, res2, res3] = await Promise.all([
    completeTaskWithImmediateRecurrence('user-1', task, store.adapter, {
      completionDateIso: '2026-12-01',
    }),
    completeTaskWithImmediateRecurrence('user-1', task, store.adapter, {
      completionDateIso: '2026-12-01',
    }),
    completeTaskWithImmediateRecurrence('user-1', task, store.adapter, {
      completionDateIso: '2026-12-01',
    }),
  ]);

  assert.equal(store.tasks.size, 2);
  const generatedCount = [res1, res2, res3].filter(
    (r) => r.outcome === 'completed-generated'
  ).length;
  assert.equal(generatedCount, 1);

  // 2. Reopen completed task and complete again -> must NOT create a second successor
  const completedSnapshot = store.tasks.get('task-rec-1')!;
  await completeTaskWithImmediateRecurrence('user-1', completedSnapshot, store.adapter);
  const reopenedSnapshot = store.tasks.get('task-rec-1')!;
  assert.equal(reopenedSnapshot.completed, false);
  assert.equal(reopenedSnapshot.nextOccurrenceId, res1.createdTaskId);

  const recompleteRes = await completeTaskWithImmediateRecurrence(
    'user-1',
    reopenedSnapshot,
    store.adapter,
    { completionDateIso: '2026-12-01' }
  );
  assert.equal(recompleteRes.outcome, 'already-generated');
  assert.equal(store.tasks.size, 2);

  // 3. Complete the newly created occurrence with simulated Firestore transaction retry
  const occ2 = store.tasks.get(res1.createdTaskId!)!;
  store.triggerRetryOnNextTransaction();
  const occ2Res = await completeTaskWithImmediateRecurrence('user-1', occ2, store.adapter, {
    completionDateIso: '2026-12-02',
  });
  assert.equal(occ2Res.outcome, 'completed-generated');
  assert.equal(occ2Res.nextDueDate, '2026-12-03');
  assert.equal(store.tasks.size, 3);
});

// ---------------------------------------------------------------------------
// 5. Offline Completion -> Online Reconciliation, Disabling Recurrence, Editing Rule & Series Deletion
// ---------------------------------------------------------------------------
test('Handles offline completion + reconnect sync, disabling recurrence, editing rule, and series cancellation safely', async () => {
  const t1 = makeSampleRecurringTask({
    id: 'task-offline-1',
    dueDate: '2026-12-01',
    recurrence: buildRecurrenceRule('daily', { referenceDate: '2026-12-01' }),
  });
  const t2 = makeSampleRecurringTask({
    id: 'task-offline-reopen',
    dueDate: '2026-12-01',
    recurrence: buildRecurrenceRule('daily', { referenceDate: '2026-12-01' }),
  });
  const t3 = makeSampleRecurringTask({
    id: 'task-disabled',
    dueDate: '2026-12-01',
    recurrence: { type: 'none', label: 'Mai' },
  });
  const t4 = makeSampleRecurringTask({
    id: 'task-series-cancel',
    recurrenceSeriesId: 'series-cancel-1',
    dueDate: '2026-12-01',
    recurrence: buildRecurrenceRule('weekly', { weekdays: [1], referenceDate: '2026-12-01' }),
  });

  const store = createInMemoryRecurrenceStore([t1, t2, t3, t4], false);

  // Complete t1 & t2 while offline
  const off1 = await completeTaskWithImmediateRecurrence('user-1', t1, store.adapter, {
    completionDateIso: '2026-12-01',
  });
  assert.equal(off1.outcome, 'offline-queued');
  assert.equal(off1.offlinePending, true);

  const off2 = await completeTaskWithImmediateRecurrence('user-1', t2, store.adapter, {
    completionDateIso: '2026-12-01',
  });
  assert.equal(off2.outcome, 'offline-queued');
  // Reopen t2 while still offline
  await completeTaskWithImmediateRecurrence(
    'user-1',
    store.tasks.get('task-offline-reopen')!,
    store.adapter
  );

  // Bring network back online and reconcile both
  store.setOnline(true);
  const rec1 = await reconcilePendingRecurringCompletion(
    'user-1',
    store.tasks.get('task-offline-1')!,
    store.adapter
  );
  assert.equal(rec1.outcome, 'completed-generated');
  assert.equal(rec1.nextDueDate, '2026-12-02');

  // Reconciling a second time is idempotent
  const rec1Again = await reconcilePendingRecurringCompletion(
    'user-1',
    store.tasks.get('task-offline-1')!,
    store.adapter
  );
  assert.equal(rec1Again.outcome, 'already-generated');

  // Reconciling reopened t2 aborts without creating any task
  const rec2 = await reconcilePendingRecurringCompletion(
    'user-1',
    store.tasks.get('task-offline-reopen')!,
    store.adapter
  );
  assert.equal(rec2.outcome, 'reopened');
  assert.equal(rec2.createdTaskId, null);

  // Disabling recurrence before completion generates zero next occurrence
  const resDisabled = await completeTaskWithImmediateRecurrence(
    'user-1',
    t3,
    store.adapter,
    { completionDateIso: '2026-12-01' }
  );
  assert.equal(resDisabled.outcome, 'completed-non-recurring');
  assert.equal(resDisabled.createdTaskId, null);

  // Cancelling series tombstones it and removes tasks
  const removed = await store.adapter.cancelSeriesAndDeleteTasks('user-1', 'series-cancel-1');
  assert.equal(removed, 1);
  assert.equal(store.seriesTombstones.get('series-cancel-1'), false);

  // Even if an orphaned local snapshot of t4 tries to reconcile, series tombstone blocks creation
  store.tasks.set(t4.id, t4);
  const resCancelled = await completeTaskWithImmediateRecurrence('user-1', t4, store.adapter);
  assert.equal(resCancelled.outcome, 'completed-series-cancelled');
  assert.equal(resCancelled.createdTaskId, null);

  // Editing recurrence frequency before completion uses new rule without modifying old completed occurrences
  const draftCheck = buildNextOccurrenceDraft({
    sourceTask: makeSampleRecurringTask({
      id: 'task-edited',
      dueDate: '2026-12-15',
      recurrence: buildRecurrenceRule('yearly', { referenceDate: '2026-12-15' }),
    }),
    seriesId: 'task-edited',
    nextTaskId: 'occ-edited-1',
    nextDueDate: '2027-12-15',
    nextOccurrenceIndex: 1,
  });
  assert.equal(draftCheck.task.dueDate, '2027-12-15');
  assert.equal(draftCheck.task.recurrence.type, 'yearly');
});
