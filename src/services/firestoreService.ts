import { User } from 'firebase/auth';
import {
  collection,
  doc,
  DocumentData,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  QueryDocumentSnapshot,
  runTransaction,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { INITIAL_LISTS, INITIAL_TASKS } from '../data/initialData';
import { db, handleFirestoreError, OperationType } from '../firebase';
import {
  Attachment,
  ListColorToken,
  RecurrenceRule,
  SortMode,
  Subtask,
  Task,
  TaskList,
  UserPreferences,
} from '../types';
import { inferMimeTypeFromFilename } from '../utils/attachmentUtils';
import { sanitizeCollapsedViewsMap } from '../utils/collapsePreferences';
import {
  formatUtcCreatedAtLabel,
  isValidIsoDateString,
} from '../utils/recurrenceEngine';
import { TODAY_ISO } from '../utils/taskHelpers';
import {
  deleteAttachmentBinary,
  makeAttachmentId,
  uploadPreparedAttachment,
} from './attachmentService';
import {
  completeTaskWithImmediateRecurrence,
  reconcilePendingRecurringCompletion,
  RecurrenceCompletionResult,
  RecurrenceStoreAdapter,
  TaskCompletionPatch,
} from './recurrenceService';

// Synchronized verbatim with firebase-blueprint.json & firestore.rules
export const BLUEPRINT_LIMITS = {
  DISPLAY_NAME_MAX: 100,
  EMAIL_MAX: 254,
  PHOTO_URL_MAX: 500,
  LIST_NAME_MAX: 60,
  TASK_TITLE_MAX: 240,
  TASK_NOTES_MAX: 4000,
  REMINDER_MAX: 80,
  RECURRENCE_LABEL_MAX: 80,
  SUBTASKS_MAX: 50,
  SUBTASK_TITLE_MAX: 200,
  ATTACHMENT_NAME_MAX: 180,
  ATTACHMENT_SIZE_BYTES_MAX: 26214400,
  ATTACHMENT_PREVIEW_TEXT_MAX: 2000,
  ATTACHMENT_DATA_URL_MAX: 250000,
};

export function makeSafeId(prefix: string): string {
  const clean = prefix.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 40) || 'item';
  const rand = Math.random().toString(36).slice(2, 8);
  return `${clean}-${Date.now()}-${rand}`.slice(0, 128);
}

function clampStr(val: string, max: number): string {
  return val.slice(0, max);
}

function normalizeRecurrenceForFirestore(rec: RecurrenceRule) {
  const normalized: Record<string, unknown> = {
    type: rec.type,
    weekdays: Array.isArray(rec.weekdays)
      ? rec.weekdays.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).slice(0, 7)
      : [],
    dayOfMonth:
      typeof rec.dayOfMonth === 'number' && rec.dayOfMonth >= 1 && rec.dayOfMonth <= 31
        ? rec.dayOfMonth
        : null,
    intervalDays:
      typeof rec.intervalDays === 'number' && rec.intervalDays >= 1 && rec.intervalDays <= 3650
        ? rec.intervalDays
        : null,
    label: clampStr(rec.label || 'Mai', BLUEPRINT_LIMITS.RECURRENCE_LABEL_MAX),
    nextOccurrence: rec.nextOccurrence ? clampStr(rec.nextOccurrence, 60) : null,
    endCondition: rec.endCondition ? clampStr(rec.endCondition, 60) : null,
  };
  if (typeof rec.interval === 'number' && rec.interval >= 1 && rec.interval <= 3650) {
    normalized.interval = Math.floor(rec.interval);
  }
  if (
    rec.unit === 'days' ||
    rec.unit === 'weeks' ||
    rec.unit === 'months' ||
    rec.unit === 'years'
  ) {
    normalized.unit = rec.unit;
  }
  if (
    typeof rec.monthOfYear === 'number' &&
    rec.monthOfYear >= 1 &&
    rec.monthOfYear <= 12
  ) {
    normalized.monthOfYear = Math.floor(rec.monthOfYear);
  }
  if (isValidIsoDateString(rec.endDate)) {
    normalized.endDate = rec.endDate;
  }
  return normalized;
}

function normalizeSubtasksForFirestore(subtasks: Subtask[]) {
  return subtasks.slice(0, BLUEPRINT_LIMITS.SUBTASKS_MAX).map((s) => ({
    id: clampStr(s.id.replace(/[^a-zA-Z0-9_-]/g, '-') || 'sub', 128),
    title: clampStr(s.title.trim() || 'Sotto-attività', BLUEPRINT_LIMITS.SUBTASK_TITLE_MAX),
    completed: Boolean(s.completed),
  }));
}

function buildTaskDocumentPayload(
  uid: string,
  task: Omit<Task, 'id' | 'attachments'> & { attachmentCount: number },
  isCreate: boolean
) {
  const base: Record<string, unknown> = {
    uid,
    title: clampStr(task.title.trim() || 'Attività', BLUEPRINT_LIMITS.TASK_TITLE_MAX),
    notes: clampStr(task.notes || '', BLUEPRINT_LIMITS.TASK_NOTES_MAX),
    completed: Boolean(task.completed),
    completedAt: task.completedAt ?? null,
    dueDate: task.dueDate ?? null,
    dueTime: task.dueTime ?? null,
    reminder: task.reminder ? clampStr(task.reminder, BLUEPRINT_LIMITS.REMINDER_MAX) : null,
    listId: task.listId ?? null,
    priority: task.priority,
    recurrence: normalizeRecurrenceForFirestore(task.recurrence),
    subtasks: normalizeSubtasksForFirestore(task.subtasks),
    attachmentCount: Math.max(0, Math.min(100, task.attachmentCount)),
    createdAtLabel: clampStr(
      task.createdAtLabel || formatUtcCreatedAtLabel(TODAY_ISO),
      32
    ),
    updatedAt: serverTimestamp(),
  };
  if (task.recurrenceSeriesId !== undefined) {
    base.recurrenceSeriesId = task.recurrenceSeriesId ?? null;
  }
  if (typeof task.occurrenceIndex === 'number' && task.occurrenceIndex >= 0) {
    base.occurrenceIndex = Math.floor(task.occurrenceIndex);
  }
  if (task.previousOccurrenceId !== undefined) {
    base.previousOccurrenceId = task.previousOccurrenceId ?? null;
  }
  if (task.nextOccurrenceId !== undefined) {
    base.nextOccurrenceId = task.nextOccurrenceId ?? null;
  }
  if (isCreate) {
    base.createdAt = serverTimestamp();
  }
  return base;
}

function buildAttachmentDocumentPayload(uid: string, taskId: string, att: Attachment) {
  const displayName = clampStr(
    att.originalName || att.name || 'allegato',
    BLUEPRINT_LIMITS.ATTACHMENT_NAME_MAX
  );
  // Do NOT duplicate binary payload in Firestore when backed by Firebase Storage
  const safeDataUrl =
    !att.storagePath &&
    att.dataUrl &&
    att.dataUrl.length <= BLUEPRINT_LIMITS.ATTACHMENT_DATA_URL_MAX
      ? att.dataUrl
      : null;

  const payload: Record<string, unknown> = {
    uid,
    taskId,
    name: displayName,
    originalName: displayName,
    storageName: att.storageName ? clampStr(att.storageName, 180) : null,
    mimeType: clampStr(
      att.mimeType || inferMimeTypeFromFilename(displayName),
      128
    ),
    sizeBytes: Math.max(
      0,
      Math.min(BLUEPRINT_LIMITS.ATTACHMENT_SIZE_BYTES_MAX, att.sizeBytes ?? 0)
    ),
    sizeLabel: clampStr(att.sizeLabel || '0 KB', 32),
    kind: att.kind,
    storagePath: att.storagePath ? clampStr(att.storagePath, 512) : null,
    sha256: att.sha256 ? clampStr(att.sha256, 64) : null,
    previewText: att.previewText
      ? clampStr(att.previewText, BLUEPRINT_LIMITS.ATTACHMENT_PREVIEW_TEXT_MAX)
      : null,
    inlinePreviewDataUrl: safeDataUrl,
    createdAt: serverTimestamp(),
    uploadedAt: serverTimestamp(),
  };
  if (att.sharedStorageRef) {
    payload.sharedStorageRef = true;
  }
  if (att.sourceTaskId) {
    payload.sourceTaskId = clampStr(att.sourceTaskId, 128);
  }
  if (att.sourceAttachmentId) {
    payload.sourceAttachmentId = clampStr(att.sourceAttachmentId, 128);
  }
  return payload;
}

export function mapAttachmentSnapshot(
  d: QueryDocumentSnapshot<DocumentData>
): Attachment {
  const data = d.data();
  const displayName = String(data.originalName ?? data.name ?? '');
  const uploadedTs = data.uploadedAt ?? data.createdAt;
  const uploadedAt =
    uploadedTs instanceof Timestamp
      ? uploadedTs.toDate().toISOString()
      : typeof uploadedTs === 'string'
      ? uploadedTs
      : undefined;

  return {
    id: d.id,
    uid: typeof data.uid === 'string' ? data.uid : undefined,
    taskId: typeof data.taskId === 'string' ? data.taskId : undefined,
    name: displayName,
    originalName: displayName,
    storageName: typeof data.storageName === 'string' ? data.storageName : undefined,
    mimeType:
      typeof data.mimeType === 'string'
        ? data.mimeType
        : inferMimeTypeFromFilename(displayName),
    sizeBytes: typeof data.sizeBytes === 'number' ? data.sizeBytes : undefined,
    sizeLabel: String(data.sizeLabel ?? '0 KB'),
    kind: data.kind ?? 'doc',
    storagePath: typeof data.storagePath === 'string' ? data.storagePath : undefined,
    sharedStorageRef: data.sharedStorageRef === true ? true : undefined,
    sourceTaskId:
      typeof data.sourceTaskId === 'string' ? data.sourceTaskId : undefined,
    sourceAttachmentId:
      typeof data.sourceAttachmentId === 'string'
        ? data.sourceAttachmentId
        : undefined,
    sha256: typeof data.sha256 === 'string' ? data.sha256 : undefined,
    uploadedAt,
    previewText: data.previewText ?? undefined,
    dataUrl: data.inlinePreviewDataUrl ?? undefined,
  };
}

function mapTaskSnapshotData(
  id: string,
  data: DocumentData
): Omit<Task, 'attachments'> {
  const rec = data.recurrence ?? { type: 'none', label: 'Mai' };
  return {
    id,
    title: String(data.title ?? ''),
    notes: String(data.notes ?? ''),
    completed: Boolean(data.completed),
    completedAt: data.completedAt ?? undefined,
    dueDate: data.dueDate ?? null,
    dueTime: data.dueTime ?? undefined,
    reminder: data.reminder ?? undefined,
    listId: data.listId ?? null,
    priority: data.priority ?? 'none',
    recurrence: {
      type: rec.type ?? 'none',
      weekdays: Array.isArray(rec.weekdays) ? rec.weekdays : [],
      dayOfMonth: rec.dayOfMonth ?? undefined,
      monthOfYear:
        typeof rec.monthOfYear === 'number' ? rec.monthOfYear : undefined,
      intervalDays: rec.intervalDays ?? undefined,
      interval: typeof rec.interval === 'number' ? rec.interval : undefined,
      unit:
        rec.unit === 'days' ||
        rec.unit === 'weeks' ||
        rec.unit === 'months' ||
        rec.unit === 'years'
          ? rec.unit
          : undefined,
      endDate: typeof rec.endDate === 'string' ? rec.endDate : undefined,
      label: String(rec.label ?? 'Mai'),
      nextOccurrence: rec.nextOccurrence ?? undefined,
      endCondition: rec.endCondition ?? undefined,
    },
    subtasks: Array.isArray(data.subtasks) ? data.subtasks : [],
    attachmentCount:
      typeof data.attachmentCount === 'number' ? data.attachmentCount : 0,
    createdAtLabel: String(data.createdAtLabel ?? '1 Dic 2026'),
    recurrenceSeriesId:
      typeof data.recurrenceSeriesId === 'string'
        ? data.recurrenceSeriesId
        : undefined,
    occurrenceIndex:
      typeof data.occurrenceIndex === 'number' ? data.occurrenceIndex : undefined,
    previousOccurrenceId:
      typeof data.previousOccurrenceId === 'string'
        ? data.previousOccurrenceId
        : undefined,
    nextOccurrenceId:
      typeof data.nextOccurrenceId === 'string'
        ? data.nextOccurrenceId
        : undefined,
  };
}

export async function ensureUserProvisioned(user: User): Promise<void> {
  const uid = user.uid;
  const userRef = doc(db, 'users', uid);
  const prefRef = doc(db, 'users', uid, 'preferences', 'settings');

  let userExists = false;
  let prefExists = false;
  try {
    const [userSnap, prefSnap] = await Promise.all([
      getDoc(userRef),
      getDoc(prefRef),
    ]);
    userExists = userSnap.exists();
    prefExists = prefSnap.exists();
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, `users/${uid}`);
  }

  const displayName = clampStr(
    user.displayName?.trim() || 'Utente TempoList',
    BLUEPRINT_LIMITS.DISPLAY_NAME_MAX
  );
  const email = clampStr(
    user.email?.trim() || 'utente@tempolist.app',
    BLUEPRINT_LIMITS.EMAIL_MAX
  );
  const photoURL = user.photoURL
    ? clampStr(user.photoURL, BLUEPRINT_LIMITS.PHOTO_URL_MAX)
    : null;

  if (userExists && prefExists) {
    try {
      await updateDoc(userRef, {
        displayName,
        email,
        photoURL,
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `users/${uid}`);
    }
    return;
  }

  // First login: provision profile, preferences, default lists, and initial tasks atomically
  try {
    const batch = writeBatch(db);
    if (!userExists) {
      batch.set(userRef, {
        uid,
        displayName,
        email,
        photoURL,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    if (!prefExists) {
      batch.set(prefRef, {
        uid,
        theme: 'light',
        defaultReminder: 'Promemoria 15 min prima',
        defaultSort: 'manual',
        seeded: true,
        updatedAt: serverTimestamp(),
      });

      INITIAL_LISTS.forEach((lst, index) => {
        const listRef = doc(db, 'users', uid, 'lists', lst.id);
        batch.set(listRef, {
          uid,
          name: clampStr(lst.name, BLUEPRINT_LIMITS.LIST_NAME_MAX),
          color: lst.color,
          order: index,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      });

      INITIAL_TASKS.forEach((task) => {
        const taskRef = doc(db, 'users', uid, 'tasks', task.id);
        batch.set(
          taskRef,
          buildTaskDocumentPayload(
            uid,
            {
              title: task.title,
              notes: task.notes,
              completed: task.completed,
              completedAt: task.completedAt,
              dueDate: task.dueDate,
              dueTime: task.dueTime,
              reminder: task.reminder,
              listId: task.listId,
              priority: task.priority,
              recurrence: task.recurrence,
              subtasks: task.subtasks,
              attachmentCount: task.attachments.length,
              createdAtLabel: task.createdAtLabel,
            },
            true
          )
        );
        task.attachments.forEach((att) => {
          const attRef = doc(db, 'users', uid, 'tasks', task.id, 'attachments', att.id);
          batch.set(attRef, buildAttachmentDocumentPayload(uid, task.id, att));
        });
      });
    }

    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `users/${uid}`);
  }
}

export function subscribePreferences(
  uid: string,
  onData: (prefs: UserPreferences) => void
): () => void {
  const path = `users/${uid}/preferences/settings`;
  return onSnapshot(
    doc(db, 'users', uid, 'preferences', 'settings'),
    (snap) => {
      if (!snap.exists()) return;
      const d = snap.data();
      onData({
        theme: d.theme === 'dark' ? 'dark' : 'light',
        defaultReminder:
          typeof d.defaultReminder === 'string'
            ? d.defaultReminder
            : 'Promemoria 15 min prima',
        defaultSort: (['manual', 'time', 'priority', 'title'].includes(d.defaultSort)
          ? d.defaultSort
          : 'manual') as SortMode,
        seeded: Boolean(d.seeded),
        collapsedCompletedViews: d.collapsedCompletedViews
          ? sanitizeCollapsedViewsMap(d.collapsedCompletedViews)
          : undefined,
      });
    },
    (error) => handleFirestoreError(error, OperationType.GET, path)
  );
}

export function subscribeLists(
  uid: string,
  onData: (lists: TaskList[]) => void
): () => void {
  const path = `users/${uid}/lists`;
  const q = query(collection(db, 'users', uid, 'lists'), where('uid', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const items: TaskList[] = snap.docs
        .map((d) => {
          const data = d.data();
          return {
            id: d.id,
            name: String(data.name ?? ''),
            color: (data.color ?? 'primary') as ListColorToken,
            order: typeof data.order === 'number' ? data.order : 0,
          };
        })
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
      onData(items);
    },
    (error) => handleFirestoreError(error, OperationType.LIST, path)
  );
}

export function subscribeTasks(
  uid: string,
  onData: (tasks: Omit<Task, 'attachments'>[], pendingWriteIds: Set<string>) => void
): () => void {
  const path = `users/${uid}/tasks`;
  const q = query(collection(db, 'users', uid, 'tasks'), where('uid', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const pendingWriteIds = new Set<string>();
      const items: Omit<Task, 'attachments'>[] = snap.docs.map((d) => {
        if (d.metadata.hasPendingWrites) {
          pendingWriteIds.add(d.id);
        }
        return mapTaskSnapshotData(d.id, d.data());
      });
      onData(items, pendingWriteIds);
    },
    (error) => handleFirestoreError(error, OperationType.LIST, path)
  );
}

export function subscribeTaskAttachments(
  uid: string,
  taskId: string,
  onData: (attachments: Attachment[]) => void
): () => void {
  const path = `users/${uid}/tasks/${taskId}/attachments`;
  const q = query(
    collection(db, 'users', uid, 'tasks', taskId, 'attachments'),
    where('uid', '==', uid)
  );
  return onSnapshot(
    q,
    (snap) => {
      const items: Attachment[] = snap.docs.map((d) => mapAttachmentSnapshot(d));
      onData(items);
    },
    (error) => handleFirestoreError(error, OperationType.LIST, path)
  );
}

export async function createTaskWithAttachments(
  uid: string,
  input: Omit<Task, 'id' | 'createdAtLabel'>
): Promise<string> {
  const taskId = makeSafeId('task');
  const path = `users/${uid}/tasks/${taskId}`;

  // Upload all pending binary attachments to Firebase Storage and verify completion first
  const uploadedStoragePaths: Array<{ id: string; storagePath: string }> = [];
  const resolvedAttachments: Attachment[] = [];

  try {
    for (const att of input.attachments) {
      if (att.pendingUpload) {
        const uploaded = await uploadPreparedAttachment(uid, taskId, att.pendingUpload);
        if (uploaded.storagePath) {
          uploadedStoragePaths.push({
            id: uploaded.id,
            storagePath: uploaded.storagePath,
          });
        }
        resolvedAttachments.push(uploaded);
      } else {
        resolvedAttachments.push(att);
      }
    }
  } catch (uploadError) {
    // Rollback any Storage objects already uploaded in this failed creation attempt
    await Promise.allSettled(
      uploadedStoragePaths.map((item) =>
        deleteAttachmentBinary(uid, item.id, item.storagePath)
      )
    );
    throw uploadError;
  }

  try {
    const seriesId =
      input.recurrence.type !== 'none'
        ? input.recurrenceSeriesId ?? taskId
        : null;
    const batch = writeBatch(db);
    const taskRef = doc(db, 'users', uid, 'tasks', taskId);
    batch.set(
      taskRef,
      buildTaskDocumentPayload(
        uid,
        {
          ...input,
          recurrenceSeriesId: seriesId,
          occurrenceIndex:
            input.recurrence.type !== 'none' ? input.occurrenceIndex ?? 0 : undefined,
          attachmentCount: resolvedAttachments.length,
          createdAtLabel: formatUtcCreatedAtLabel(TODAY_ISO),
        },
        true
      )
    );
    resolvedAttachments.forEach((att) => {
      const attId =
        att.id && /^[a-zA-Z0-9_-]{1,128}$/.test(att.id)
          ? att.id
          : makeAttachmentId();
      const attRef = doc(db, 'users', uid, 'tasks', taskId, 'attachments', attId);
      batch.set(attRef, buildAttachmentDocumentPayload(uid, taskId, att));
    });
    await batch.commit();
    return taskId;
  } catch (error) {
    await Promise.allSettled(
      uploadedStoragePaths.map((item) =>
        deleteAttachmentBinary(uid, item.id, item.storagePath)
      )
    );
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

async function isStoragePathReferencedByOtherTasks(
  uid: string,
  excludedTaskId: string,
  storagePath: string
): Promise<boolean> {
  const tasksSnap = await getDocs(
    query(collection(db, 'users', uid, 'tasks'), where('uid', '==', uid))
  );
  for (const tDoc of tasksSnap.docs) {
    if (tDoc.id === excludedTaskId) continue;
    const attCount = Number(tDoc.data().attachmentCount ?? 0);
    if (attCount <= 0) continue;
    const attSnap = await getDocs(
      query(
        collection(db, 'users', uid, 'tasks', tDoc.id, 'attachments'),
        where('uid', '==', uid)
      )
    );
    for (const aDoc of attSnap.docs) {
      if (aDoc.data().storagePath === storagePath) {
        return true;
      }
    }
  }
  return false;
}

export const firestoreRecurrenceAdapter: RecurrenceStoreAdapter = {
  isOnline() {
    if (typeof navigator === 'undefined') return true;
    return navigator.onLine;
  },
  async loadTaskAttachments(uid, taskId) {
    const attSnap = await getDocs(
      query(
        collection(db, 'users', uid, 'tasks', taskId, 'attachments'),
        where('uid', '==', uid)
      )
    );
    return attSnap.docs.map((d) => mapAttachmentSnapshot(d));
  },
  async updateTaskCompletionOffline(uid, taskId, patch) {
    await updateDoc(doc(db, 'users', uid, 'tasks', taskId), {
      completed: patch.completed,
      completedAt: patch.completedAt,
      updatedAt: serverTimestamp(),
    });
  },
  async runTransaction(uid, executor) {
    return runTransaction(db, async (tx) => {
      return executor({
        async getTask(taskId) {
          const snap = await tx.get(doc(db, 'users', uid, 'tasks', taskId));
          if (!snap.exists()) return null;
          const mapped = mapTaskSnapshotData(snap.id, snap.data());
          return { ...mapped, attachments: [] };
        },
        async isSeriesCancelled(seriesId) {
          if (!seriesId) return false;
          const seriesSnap = await tx.get(
            doc(db, 'users', uid, 'recurrenceSeries', seriesId)
          );
          return seriesSnap.exists() && seriesSnap.data().active === false;
        },
        async taskExists(taskId) {
          const snap = await tx.get(doc(db, 'users', uid, 'tasks', taskId));
          return snap.exists();
        },
        updateTaskCompletion(taskId: string, patch: TaskCompletionPatch) {
          const payload: Record<string, unknown> = {
            completed: patch.completed,
            completedAt: patch.completedAt,
            updatedAt: serverTimestamp(),
          };
          if (patch.nextOccurrenceId !== undefined) {
            payload.nextOccurrenceId = patch.nextOccurrenceId;
          }
          if (patch.recurrenceSeriesId !== undefined) {
            payload.recurrenceSeriesId = patch.recurrenceSeriesId;
          }
          tx.update(doc(db, 'users', uid, 'tasks', taskId), payload);
        },
        createNextOccurrenceTask(nextTaskId, taskDraft, attachments) {
          const taskRef = doc(db, 'users', uid, 'tasks', nextTaskId);
          tx.set(
            taskRef,
            buildTaskDocumentPayload(
              uid,
              {
                ...taskDraft,
                attachmentCount: attachments.length,
              },
              true
            )
          );
          attachments.forEach((att) => {
            const attId =
              att.id && /^[a-zA-Z0-9_-]{1,128}$/.test(att.id)
                ? att.id
                : makeAttachmentId();
            const attRef = doc(
              db,
              'users',
              uid,
              'tasks',
              nextTaskId,
              'attachments',
              attId
            );
            tx.set(attRef, buildAttachmentDocumentPayload(uid, nextTaskId, att));
          });
        },
      });
    });
  },
  async cancelSeriesAndDeleteTasks(uid, seriesId) {
    return deleteRecurringSeriesInFirestore(uid, seriesId);
  },
};

export async function toggleTaskCompletedInFirestore(
  uid: string,
  task: Task
): Promise<RecurrenceCompletionResult> {
  const path = `users/${uid}/tasks/${task.id}`;
  try {
    return await completeTaskWithImmediateRecurrence(
      uid,
      task,
      firestoreRecurrenceAdapter,
      { completionDateIso: TODAY_ISO }
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function reconcilePendingRecurringTaskInFirestore(
  uid: string,
  task: Task
): Promise<RecurrenceCompletionResult> {
  const path = `users/${uid}/tasks/${task.id}`;
  try {
    return await reconcilePendingRecurringCompletion(
      uid,
      task,
      firestoreRecurrenceAdapter,
      { referenceDateIso: TODAY_ISO }
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteRecurringSeriesInFirestore(
  uid: string,
  seriesId: string
): Promise<number> {
  const path = `users/${uid}/recurrenceSeries/${seriesId}`;
  const storageTargets: Array<{ id: string; storagePath: string }> = [];
  const deletedTaskIds = new Set<string>();
  try {
    const tasksSnap = await getDocs(
      query(collection(db, 'users', uid, 'tasks'), where('uid', '==', uid))
    );
    const matchingTasks = tasksSnap.docs.filter(
      (d) => d.id === seriesId || d.data().recurrenceSeriesId === seriesId
    );
    const batch = writeBatch(db);
    const seriesRef = doc(db, 'users', uid, 'recurrenceSeries', seriesId);
    const existingSeriesSnap = await getDoc(seriesRef);
    if (existingSeriesSnap.exists()) {
      batch.update(seriesRef, {
        active: false,
        updatedAt: serverTimestamp(),
      });
    } else {
      batch.set(seriesRef, {
        uid,
        active: false,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }

    for (const taskDoc of matchingTasks) {
      deletedTaskIds.add(taskDoc.id);
      const attSnap = await getDocs(
        query(
          collection(db, 'users', uid, 'tasks', taskDoc.id, 'attachments'),
          where('uid', '==', uid)
        )
      );
      attSnap.docs.forEach((aDoc) => {
        const sp = aDoc.data().storagePath;
        if (typeof sp === 'string' && sp) {
          storageTargets.push({ id: aDoc.id, storagePath: sp });
        }
        batch.delete(aDoc.ref);
      });
      batch.delete(taskDoc.ref);
    }

    await batch.commit();

    if (storageTargets.length > 0) {
      const uniqueTargets = new Map<string, string>();
      storageTargets.forEach((t) => uniqueTargets.set(t.storagePath, t.id));
      for (const [sp, attId] of uniqueTargets.entries()) {
        const stillReferenced = await isStoragePathReferencedByOtherTasks(
          uid,
          '',
          sp
        );
        if (!stillReferenced) {
          await deleteAttachmentBinary(uid, attId, sp).catch(() => undefined);
        }
      }
    }

    return deletedTaskIds.size;
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function updateTaskDetailsInFirestore(
  uid: string,
  taskId: string,
  patch: Partial<Task>
): Promise<void> {
  const path = `users/${uid}/tasks/${taskId}`;
  const payload: Record<string, unknown> = {
    updatedAt: serverTimestamp(),
  };

  if (patch.title !== undefined) {
    payload.title = clampStr(
      patch.title.trim() || 'Attività',
      BLUEPRINT_LIMITS.TASK_TITLE_MAX
    );
  }
  if (patch.notes !== undefined) {
    payload.notes = clampStr(patch.notes, BLUEPRINT_LIMITS.TASK_NOTES_MAX);
  }
  if (patch.dueDate !== undefined) {
    payload.dueDate = patch.dueDate ?? null;
  }
  if (patch.dueTime !== undefined) {
    payload.dueTime = patch.dueTime ?? null;
  }
  if (patch.reminder !== undefined) {
    payload.reminder = patch.reminder
      ? clampStr(patch.reminder, BLUEPRINT_LIMITS.REMINDER_MAX)
      : null;
  }
  if (patch.listId !== undefined) {
    payload.listId = patch.listId ?? null;
  }
  if (patch.priority !== undefined) {
    payload.priority = patch.priority;
  }
  if (patch.recurrence !== undefined) {
    payload.recurrence = normalizeRecurrenceForFirestore(patch.recurrence);
  }
  if (patch.recurrenceSeriesId !== undefined) {
    payload.recurrenceSeriesId = patch.recurrenceSeriesId ?? null;
  }
  if (patch.subtasks !== undefined) {
    payload.subtasks = normalizeSubtasksForFirestore(patch.subtasks);
  }

  try {
    await updateDoc(doc(db, 'users', uid, 'tasks', taskId), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function addAttachmentToTaskInFirestore(
  uid: string,
  task: Task,
  attachment: Attachment
): Promise<void> {
  const attId = attachment.pendingUpload
    ? attachment.pendingUpload.id
    : makeAttachmentId();
  const path = `users/${uid}/tasks/${task.id}/attachments/${attId}`;
  const currentCount = task.attachmentCount ?? task.attachments.length;

  let finalAttachment = attachment;
  if (attachment.pendingUpload) {
    finalAttachment = await uploadPreparedAttachment(
      uid,
      task.id,
      attachment.pendingUpload
    );
  }

  try {
    const batch = writeBatch(db);
    const attRef = doc(db, 'users', uid, 'tasks', task.id, 'attachments', attId);
    const taskRef = doc(db, 'users', uid, 'tasks', task.id);
    batch.set(attRef, buildAttachmentDocumentPayload(uid, task.id, finalAttachment));
    batch.update(taskRef, {
      attachmentCount: Math.min(100, currentCount + 1),
      updatedAt: serverTimestamp(),
    });
    await batch.commit();
  } catch (error) {
    if (finalAttachment.storagePath) {
      await deleteAttachmentBinary(
        uid,
        attId,
        finalAttachment.storagePath
      ).catch(() => undefined);
    }
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function removeAttachmentFromTaskInFirestore(
  uid: string,
  task: Task,
  attachmentId: string
): Promise<void> {
  const path = `users/${uid}/tasks/${task.id}/attachments/${attachmentId}`;
  const currentCount = task.attachmentCount ?? task.attachments.length;
  const knownAtt = task.attachments.find((a) => a.id === attachmentId);
  let storagePathToDelete = knownAtt?.storagePath;

  try {
    const attRef = doc(
      db,
      'users',
      uid,
      'tasks',
      task.id,
      'attachments',
      attachmentId
    );
    if (!storagePathToDelete) {
      const snap = await getDoc(attRef);
      if (snap.exists()) {
        const sp = snap.data().storagePath;
        if (typeof sp === 'string') storagePathToDelete = sp;
      }
    }

    const batch = writeBatch(db);
    const taskRef = doc(db, 'users', uid, 'tasks', task.id);
    batch.delete(attRef);
    batch.update(taskRef, {
      attachmentCount: Math.max(0, currentCount - 1),
      updatedAt: serverTimestamp(),
    });
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }

  if (storagePathToDelete) {
    const isSharedElsewhere = await isStoragePathReferencedByOtherTasks(
      uid,
      task.id,
      storagePathToDelete
    );
    if (!isSharedElsewhere) {
      await deleteAttachmentBinary(uid, attachmentId, storagePathToDelete);
    }
  }
}

export async function deleteTaskWithAttachmentsInFirestore(
  uid: string,
  taskId: string
): Promise<void> {
  const path = `users/${uid}/tasks/${taskId}`;
  const storageTargets: Array<{ id: string; storagePath: string }> = [];
  try {
    const attSnap = await getDocs(
      query(
        collection(db, 'users', uid, 'tasks', taskId, 'attachments'),
        where('uid', '==', uid)
      )
    );
    const batch = writeBatch(db);
    attSnap.docs.forEach((d) => {
      const sp = d.data().storagePath;
      if (typeof sp === 'string' && sp) {
        storageTargets.push({ id: d.id, storagePath: sp });
      }
      batch.delete(d.ref);
    });
    batch.delete(doc(db, 'users', uid, 'tasks', taskId));
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }

  if (storageTargets.length > 0) {
    await Promise.allSettled(
      storageTargets.map(async (item) => {
        const stillReferenced = await isStoragePathReferencedByOtherTasks(
          uid,
          taskId,
          item.storagePath
        );
        if (!stillReferenced) {
          await deleteAttachmentBinary(uid, item.id, item.storagePath);
        }
      })
    );
  }
}

export async function rescheduleOverdueTasksInFirestore(
  uid: string,
  taskIds: string[]
): Promise<void> {
  if (taskIds.length === 0) return;
  const path = `users/${uid}/tasks`;
  try {
    const batch = writeBatch(db);
    taskIds.forEach((id) => {
      batch.update(doc(db, 'users', uid, 'tasks', id), {
        dueDate: TODAY_ISO,
        updatedAt: serverTimestamp(),
      });
    });
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function createTaskListInFirestore(
  uid: string,
  name: string,
  color: ListColorToken,
  order: number
): Promise<string> {
  const listId = makeSafeId(name.toLowerCase());
  const path = `users/${uid}/lists/${listId}`;
  try {
    await setDoc(doc(db, 'users', uid, 'lists', listId), {
      uid,
      name: clampStr(name.trim(), BLUEPRINT_LIMITS.LIST_NAME_MAX),
      color,
      order,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return listId;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function updatePreferencesInFirestore(
  uid: string,
  patch: Partial<UserPreferences>
): Promise<void> {
  const path = `users/${uid}/preferences/settings`;
  const payload: Record<string, unknown> = {
    updatedAt: serverTimestamp(),
  };
  if (patch.theme !== undefined) payload.theme = patch.theme;
  if (patch.defaultReminder !== undefined) {
    payload.defaultReminder = clampStr(
      patch.defaultReminder,
      BLUEPRINT_LIMITS.REMINDER_MAX
    );
  }
  if (patch.defaultSort !== undefined) payload.defaultSort = patch.defaultSort;
  if (patch.seeded !== undefined) payload.seeded = patch.seeded;
  if (patch.collapsedCompletedViews !== undefined) {
    payload.collapsedCompletedViews = sanitizeCollapsedViewsMap(
      patch.collapsedCompletedViews
    );
  }
  try {
    await updateDoc(doc(db, 'users', uid, 'preferences', 'settings'), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function resetDemoDataInFirestore(uid: string): Promise<void> {
  const path = `users/${uid}`;
  const storageTargets: Array<{ id: string; storagePath: string }> = [];
  try {
    const [listsSnap, tasksSnap] = await Promise.all([
      getDocs(query(collection(db, 'users', uid, 'lists'), where('uid', '==', uid))),
      getDocs(query(collection(db, 'users', uid, 'tasks'), where('uid', '==', uid))),
    ]);

    const batch = writeBatch(db);
    for (const taskDoc of tasksSnap.docs) {
      const attSnap = await getDocs(
        query(
          collection(db, 'users', uid, 'tasks', taskDoc.id, 'attachments'),
          where('uid', '==', uid)
        )
      );
      attSnap.docs.forEach((d) => {
        const sp = d.data().storagePath;
        if (typeof sp === 'string' && sp) {
          storageTargets.push({ id: d.id, storagePath: sp });
        }
        batch.delete(d.ref);
      });
      batch.delete(taskDoc.ref);
    }
    listsSnap.docs.forEach((d) => batch.delete(d.ref));

    INITIAL_LISTS.forEach((lst, index) => {
      batch.set(doc(db, 'users', uid, 'lists', lst.id), {
        uid,
        name: clampStr(lst.name, BLUEPRINT_LIMITS.LIST_NAME_MAX),
        color: lst.color,
        order: index,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    });

    INITIAL_TASKS.forEach((task) => {
      batch.set(
        doc(db, 'users', uid, 'tasks', task.id),
        buildTaskDocumentPayload(
          uid,
          {
            title: task.title,
            notes: task.notes,
            completed: task.completed,
            completedAt: task.completedAt,
            dueDate: task.dueDate,
            dueTime: task.dueTime,
            reminder: task.reminder,
            listId: task.listId,
            priority: task.priority,
            recurrence: task.recurrence,
            subtasks: task.subtasks,
            attachmentCount: task.attachments.length,
            createdAtLabel: task.createdAtLabel,
          },
          true
        )
      );
      task.attachments.forEach((att) => {
        batch.set(
          doc(db, 'users', uid, 'tasks', task.id, 'attachments', att.id),
          buildAttachmentDocumentPayload(uid, task.id, att)
        );
      });
    });

    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }

  if (storageTargets.length > 0) {
    await Promise.allSettled(
      storageTargets.map((item) =>
        deleteAttachmentBinary(uid, item.id, item.storagePath)
      )
    );
  }
}
