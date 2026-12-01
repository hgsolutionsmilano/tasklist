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
  NotificationLeadTime,
  NotificationSettings,
  RecurrenceRule,
  SortMode,
  Subtask,
  Task,
  TaskList,
  UserPreferences,
} from '../types';
import {
  AttachmentError,
  extractFileExtension,
  FIRESTORE_INLINE_MAX_BYTES,
  inferKindFromMimeAndName,
  inferMimeTypeFromFilename,
  logAttachmentEvent,
  mapFirestoreAttachmentError,
} from '../utils/attachmentUtils';
import { sanitizeCollapsedViewsMap } from '../utils/collapsePreferences';
import { validateListName } from '../utils/listValidation';
import { getLocalTodayIso } from '../utils/overdueUtils';
import {
  formatUtcCreatedAtLabel,
  isValidIsoDateString,
} from '../utils/recurrenceEngine';
import {
  buildFirestoreInlineAttachment,
  checkStorageBucketAvailable,
  deleteAttachmentBinary,
  firebaseStorageDriver,
  makeAttachmentId,
  splitBytesForFirestoreChunks,
  StorageDriver,
  UploadControlOptions,
  uploadPreparedAttachment,
  UploadProgressInfo,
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
  ATTACHMENT_DATA_URL_MAX: 750000,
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
      task.createdAtLabel || formatUtcCreatedAtLabel(getLocalTodayIso()),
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

const NON_TEXT_BINARY_EXTENSIONS = new Set([
  'pdf',
  'jpg',
  'jpeg',
  'png',
  'gif',
  'webp',
  'docx',
  'xlsx',
  'pptx',
  'doc',
  'xls',
  'ppt',
  'zip',
  'odt',
  'ods',
]);

function resolveStoredAttachmentMime(
  rawMime: unknown,
  displayName: string
): string {
  const clean =
    typeof rawMime === 'string'
      ? rawMime.split(';')[0].trim().toLowerCase()
      : '';
  const inferred = inferMimeTypeFromFilename(displayName);
  const ext = extractFileExtension(displayName);
  if (
    !clean ||
    clean === 'application/octet-stream' ||
    (clean === 'text/plain' && NON_TEXT_BINARY_EXTENSIONS.has(ext))
  ) {
    return inferred;
  }
  return clean;
}

function buildAttachmentDocumentPayload(uid: string, taskId: string, att: Attachment) {
  const displayName = clampStr(
    att.originalName || att.name || 'allegato',
    BLUEPRINT_LIMITS.ATTACHMENT_NAME_MAX
  );
  const normalizedMime = resolveStoredAttachmentMime(att.mimeType, displayName);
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
    mimeType: clampStr(normalizedMime, 128),
    sizeBytes: Math.max(
      0,
      Math.min(BLUEPRINT_LIMITS.ATTACHMENT_SIZE_BYTES_MAX, att.sizeBytes ?? 0)
    ),
    sizeLabel: clampStr(att.sizeLabel || '0 KB', 32),
    kind: att.kind || inferKindFromMimeAndName(normalizedMime, displayName),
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
  if (att.storageMode) {
    payload.storageMode = att.storageMode;
  }
  if (typeof att.chunkCount === 'number' && att.chunkCount >= 0) {
    payload.chunkCount = Math.floor(att.chunkCount);
  }
  return payload;
}

export function mapAttachmentSnapshot(
  d: QueryDocumentSnapshot<DocumentData>
): Attachment {
  const data = d.data();
  const displayName = String(data.originalName ?? data.name ?? '');
  const resolvedMime = resolveStoredAttachmentMime(data.mimeType, displayName);
  const resolvedKind =
    resolvedMime === 'application/pdf'
      ? 'pdf'
      : data.kind ?? inferKindFromMimeAndName(resolvedMime, displayName);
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
    mimeType: resolvedMime,
    sizeBytes: typeof data.sizeBytes === 'number' ? data.sizeBytes : undefined,
    sizeLabel: String(data.sizeLabel ?? '0 KB'),
    kind: resolvedKind,
    storagePath: typeof data.storagePath === 'string' ? data.storagePath : undefined,
    storageMode:
      data.storageMode === 'storage' ||
      data.storageMode === 'firestore-inline' ||
      data.storageMode === 'firestore-chunks'
        ? data.storageMode
        : undefined,
    chunkCount: typeof data.chunkCount === 'number' ? data.chunkCount : undefined,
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

export function getDefaultNotificationSettings(): NotificationSettings {
  const tz =
    typeof Intl !== 'undefined'
      ? Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Rome'
      : 'Europe/Rome';
  return {
    enabled: false,
    dueSoonEnabled: true,
    overdueEnabled: true,
    customRemindersEnabled: true,
    defaultLeadTime: '15m',
    timezone: tz.slice(0, 80),
  };
}

export function sanitizeNotificationSettings(
  raw: unknown
): NotificationSettings {
  const defaults = getDefaultNotificationSettings();
  if (!raw || typeof raw !== 'object') return defaults;
  const r = raw as Record<string, unknown>;
  const allowedLeadTimes: NotificationLeadTime[] = [
    'at_due',
    '5m',
    '15m',
    '30m',
    '1h',
    '1d',
  ];
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : defaults.enabled,
    dueSoonEnabled:
      typeof r.dueSoonEnabled === 'boolean'
        ? r.dueSoonEnabled
        : defaults.dueSoonEnabled,
    overdueEnabled:
      typeof r.overdueEnabled === 'boolean'
        ? r.overdueEnabled
        : defaults.overdueEnabled,
    customRemindersEnabled:
      typeof r.customRemindersEnabled === 'boolean'
        ? r.customRemindersEnabled
        : defaults.customRemindersEnabled,
    defaultLeadTime: allowedLeadTimes.includes(
      r.defaultLeadTime as NotificationLeadTime
    )
      ? (r.defaultLeadTime as NotificationLeadTime)
      : defaults.defaultLeadTime,
    timezone:
      typeof r.timezone === 'string' && r.timezone.trim().length > 0
        ? clampStr(r.timezone.trim(), 80)
        : defaults.timezone,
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
        notificationSettings: getDefaultNotificationSettings(),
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
        notificationSettings: sanitizeNotificationSettings(d.notificationSettings),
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

export interface CreateTaskUploadOptions {
  signal?: AbortSignal;
  driver?: StorageDriver;
  onAttachmentProgress?: (
    attachmentId: string,
    progress: UploadProgressInfo
  ) => void;
  onAttachmentPhase?: (
    attachmentId: string,
    phase: 'uploading' | 'saving_metadata' | 'completed' | 'error' | 'canceled',
    error?: AttachmentError
  ) => void;
  onCancelHandle?: (attachmentId: string, cancel: () => void) => void;
}

function raceWithAbortAndOffline<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  offlineMessage = 'Connessione Internet assente o interrotta durante il salvataggio su Firestore.'
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(
      new AttachmentError('CANCELED', 'Operazione annullata dall’utente.')
    );
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return Promise.reject(new AttachmentError('NETWORK_ERROR', offlineMessage));
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      if (typeof window !== 'undefined') {
        window.removeEventListener('offline', onOffline);
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new AttachmentError('CANCELED', 'Operazione annullata dall’utente.')
      );
    };

    const onOffline = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new AttachmentError('NETWORK_ERROR', offlineMessage));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('offline', onOffline);
    }

    promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      }
    );
  });
}

async function writeAttachmentChunksInFirestore(
  uid: string,
  taskId: string,
  attachmentId: string,
  chunks: Array<{ chunkId: string; index: number; dataBase64: string; byteLength: number }>,
  totalBytes: number,
  options?: {
    signal?: AbortSignal;
    onProgress?: (progress: UploadProgressInfo) => void;
  }
): Promise<void> {
  const CHUNKS_PER_BATCH = 6;
  let bytesTransferred = 0;

  for (let i = 0; i < chunks.length; i += CHUNKS_PER_BATCH) {
    if (options?.signal?.aborted) {
      throw new AttachmentError('CANCELED', 'Caricamento allegato annullato.');
    }
    const slice = chunks.slice(i, i + CHUNKS_PER_BATCH);
    const batch = writeBatch(db);
    for (const chunk of slice) {
      const chunkRef = doc(
        db,
        'users',
        uid,
        'tasks',
        taskId,
        'attachments',
        attachmentId,
        'chunks',
        chunk.chunkId
      );
      batch.set(chunkRef, {
        uid,
        taskId,
        attachmentId,
        index: chunk.index,
        dataBase64: chunk.dataBase64,
        byteLength: chunk.byteLength,
        createdAt: serverTimestamp(),
      });
    }
    await raceWithAbortAndOffline(batch.commit(), options?.signal);
    bytesTransferred += slice.reduce((acc, c) => acc + c.byteLength, 0);
    options?.onProgress?.({
      bytesTransferred,
      totalBytes,
      progressPct:
        totalBytes > 0
          ? Math.min(100, Math.round((bytesTransferred / totalBytes) * 100))
          : 100,
      state: 'running',
    });
  }
}

async function deleteAttachmentChunksInFirestore(
  uid: string,
  taskId: string,
  attachmentId: string
): Promise<void> {
  const chunksSnap = await getDocs(
    query(
      collection(
        db,
        'users',
        uid,
        'tasks',
        taskId,
        'attachments',
        attachmentId,
        'chunks'
      ),
      where('uid', '==', uid)
    )
  );
  if (chunksSnap.empty) return;
  const DELETE_BATCH_LIMIT = 400;
  for (let i = 0; i < chunksSnap.docs.length; i += DELETE_BATCH_LIMIT) {
    const batch = writeBatch(db);
    chunksSnap.docs.slice(i, i + DELETE_BATCH_LIMIT).forEach((d) => {
      batch.delete(d.ref);
    });
    await batch.commit();
  }
}

async function isChunkSourceReferencedByOtherTasks(
  uid: string,
  excludedTaskId: string,
  sourceTaskId: string,
  sourceAttachmentId: string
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
      const d = aDoc.data();
      if (
        d.storageMode === 'firestore-chunks' &&
        d.sharedStorageRef === true &&
        d.sourceTaskId === sourceTaskId &&
        d.sourceAttachmentId === sourceAttachmentId
      ) {
        return true;
      }
    }
  }
  return false;
}

export async function createTaskWithAttachments(
  uid: string,
  input: Omit<Task, 'id' | 'createdAtLabel'>,
  options?: CreateTaskUploadOptions
): Promise<string> {
  const taskId = makeSafeId('task');
  const path = `users/${uid}/tasks/${taskId}`;
  const driver = options?.driver ?? firebaseStorageDriver;
  const seriesId =
    input.recurrence.type !== 'none'
      ? input.recurrenceSeriesId ?? taskId
      : null;

  const useStorageDriver =
    driver !== firebaseStorageDriver || (await checkStorageBucketAvailable());

  const uploadedStoragePaths: Array<{ id: string; storagePath: string }> = [];
  const uploadedChunkTargets: Array<{ taskId: string; attachmentId: string }> = [];
  const resolvedAttachments: Attachment[] = [];

  const needsPreCreatedTaskForChunks =
    !useStorageDriver &&
    input.attachments.some(
      (a) => a.pendingUpload && a.pendingUpload.bytes.byteLength > FIRESTORE_INLINE_MAX_BYTES
    );

  let taskDocPreCreated = false;

  try {
    if (needsPreCreatedTaskForChunks) {
      await raceWithAbortAndOffline(
        setDoc(
          doc(db, 'users', uid, 'tasks', taskId),
          buildTaskDocumentPayload(
            uid,
            {
              ...input,
              recurrenceSeriesId: seriesId,
              occurrenceIndex:
                input.recurrence.type !== 'none'
                  ? input.occurrenceIndex ?? 0
                  : undefined,
              attachmentCount: 0,
              createdAtLabel: formatUtcCreatedAtLabel(getLocalTodayIso()),
            },
            true
          )
        ),
        options?.signal
      );
      taskDocPreCreated = true;
    }

    for (const att of input.attachments) {
      if (options?.signal?.aborted) {
        throw new AttachmentError('CANCELED', 'Caricamento annullato.');
      }
      if (!att.pendingUpload) {
        resolvedAttachments.push(att);
        continue;
      }

      options?.onAttachmentPhase?.(att.id, 'uploading');
      const prepared = att.pendingUpload;
      try {
        if (useStorageDriver) {
          const uploaded = await uploadPreparedAttachment(
            uid,
            taskId,
            prepared,
            driver,
            {
              signal: options?.signal,
              onProgress: (prog) =>
                options?.onAttachmentProgress?.(att.id, prog),
              onCancelHandle: (cancel) =>
                options?.onCancelHandle?.(att.id, cancel),
            }
          );
          if (uploaded.storagePath) {
            uploadedStoragePaths.push({
              id: uploaded.id,
              storagePath: uploaded.storagePath,
            });
          }
          resolvedAttachments.push(uploaded);
        } else if (prepared.bytes.byteLength <= FIRESTORE_INLINE_MAX_BYTES) {
          options?.onAttachmentProgress?.(att.id, {
            bytesTransferred: prepared.sizeBytes,
            totalBytes: prepared.sizeBytes,
            progressPct: 100,
            state: 'running',
          });
          const inlineAtt = buildFirestoreInlineAttachment(uid, taskId, prepared);
          logAttachmentEvent({
            attachmentId: inlineAtt.id,
            operation: 'upload',
            sizeBytes: inlineAtt.sizeBytes,
            mimeType: inlineAtt.mimeType,
            outcome: 'success',
          });
          resolvedAttachments.push(inlineAtt);
        } else {
          const chunks = splitBytesForFirestoreChunks(prepared.bytes);
          await writeAttachmentChunksInFirestore(
            uid,
            taskId,
            prepared.id,
            chunks,
            prepared.sizeBytes,
            {
              signal: options?.signal,
              onProgress: (prog) =>
                options?.onAttachmentProgress?.(att.id, prog),
            }
          );
          uploadedChunkTargets.push({ taskId, attachmentId: prepared.id });
          logAttachmentEvent({
            attachmentId: prepared.id,
            operation: 'upload',
            sizeBytes: prepared.sizeBytes,
            mimeType: prepared.mimeType,
            outcome: 'success',
          });
          resolvedAttachments.push({
            id: prepared.id,
            uid,
            taskId,
            name: prepared.originalName,
            originalName: prepared.originalName,
            storageName: prepared.storageName,
            mimeType: prepared.mimeType,
            sizeBytes: prepared.sizeBytes,
            sizeLabel: prepared.sizeLabel,
            kind: prepared.kind,
            storageMode: 'firestore-chunks',
            chunkCount: chunks.length,
            sha256: prepared.sha256,
            uploadedAt: new Date().toISOString(),
          });
        }
      } catch (attErr) {
        const mapped =
          attErr instanceof AttachmentError
            ? attErr
            : mapFirestoreAttachmentError(attErr, prepared.originalName);
        options?.onAttachmentPhase?.(
          att.id,
          mapped.code === 'CANCELED' ? 'canceled' : 'error',
          mapped
        );
        throw mapped;
      }
    }
  } catch (uploadError) {
    await Promise.allSettled([
      ...uploadedStoragePaths.map((item) =>
        deleteAttachmentBinary(uid, item.id, item.storagePath, driver)
      ),
      ...uploadedChunkTargets.map((item) =>
        deleteAttachmentChunksInFirestore(uid, item.taskId, item.attachmentId)
      ),
    ]);
    if (taskDocPreCreated) {
      await writeBatch(db)
        .delete(doc(db, 'users', uid, 'tasks', taskId))
        .commit()
        .catch(() => undefined);
    }
    throw uploadError;
  }

  for (const att of resolvedAttachments) {
    options?.onAttachmentPhase?.(att.id, 'saving_metadata');
  }

  try {
    const batch = writeBatch(db);
    const taskRef = doc(db, 'users', uid, 'tasks', taskId);
    if (taskDocPreCreated) {
      batch.update(taskRef, {
        attachmentCount: Math.max(0, Math.min(100, resolvedAttachments.length)),
        updatedAt: serverTimestamp(),
      });
    } else {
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
            createdAtLabel: formatUtcCreatedAtLabel(getLocalTodayIso()),
          },
          true
        )
      );
    }
    resolvedAttachments.forEach((att) => {
      const attId =
        att.id && /^[a-zA-Z0-9_-]{1,128}$/.test(att.id)
          ? att.id
          : makeAttachmentId();
      const attRef = doc(db, 'users', uid, 'tasks', taskId, 'attachments', attId);
      batch.set(attRef, buildAttachmentDocumentPayload(uid, taskId, att));
    });
    await raceWithAbortAndOffline(batch.commit(), options?.signal);

    for (const att of resolvedAttachments) {
      options?.onAttachmentPhase?.(att.id, 'completed');
    }
    return taskId;
  } catch (error) {
    await Promise.allSettled([
      ...uploadedStoragePaths.map((item) =>
        deleteAttachmentBinary(uid, item.id, item.storagePath, driver)
      ),
      ...uploadedChunkTargets.map((item) =>
        deleteAttachmentChunksInFirestore(uid, item.taskId, item.attachmentId)
      ),
    ]);
    if (taskDocPreCreated) {
      await writeBatch(db)
        .delete(doc(db, 'users', uid, 'tasks', taskId))
        .commit()
        .catch(() => undefined);
    }
    const mapped =
      error instanceof AttachmentError
        ? error
        : mapFirestoreAttachmentError(error);
    const errInfo = {
      error: error instanceof Error ? error.message : String(error),
      operationType: OperationType.CREATE,
      path,
    };
    console.error('Firestore Error: ', JSON.stringify(errInfo));
    for (const att of resolvedAttachments) {
      options?.onAttachmentPhase?.(
        att.id,
        mapped.code === 'CANCELED' ? 'canceled' : 'error',
        mapped
      );
    }
    throw mapped;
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
      { completionDateIso: getLocalTodayIso() }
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
      { referenceDateIso: getLocalTodayIso() }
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
  const chunkTargets: Array<{ taskId: string; attachmentId: string }> = [];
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
        const d = aDoc.data();
        const sp = d.storagePath;
        if (typeof sp === 'string' && sp) {
          storageTargets.push({ id: aDoc.id, storagePath: sp });
        }
        if (d.storageMode === 'firestore-chunks' && !d.sharedStorageRef) {
          chunkTargets.push({ taskId: taskDoc.id, attachmentId: aDoc.id });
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

    if (chunkTargets.length > 0) {
      await Promise.allSettled(
        chunkTargets.map(async (item) => {
          const stillReferenced = await isChunkSourceReferencedByOtherTasks(
            uid,
            '',
            item.taskId,
            item.attachmentId
          );
          if (!stillReferenced) {
            await deleteAttachmentChunksInFirestore(
              uid,
              item.taskId,
              item.attachmentId
            ).catch(() => undefined);
          }
        })
      );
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

export interface AttachmentPersistenceStore {
  isOnline(): boolean;
  isStorageAvailable?: () => Promise<boolean>;
  writeAttachmentChunks?: (
    uid: string,
    taskId: string,
    attachmentId: string,
    chunks: Array<{ chunkId: string; index: number; dataBase64: string; byteLength: number }>,
    totalBytes: number,
    options?: {
      signal?: AbortSignal;
      onProgress?: (progress: UploadProgressInfo) => void;
    }
  ) => Promise<void>;
  deleteAttachmentChunks?: (
    uid: string,
    taskId: string,
    attachmentId: string
  ) => Promise<void>;
  saveAttachmentMetadataTx(
    uid: string,
    taskId: string,
    attachmentId: string,
    attachment: Attachment
  ): Promise<void>;
  isStoragePathReferencedByOtherTasks(
    uid: string,
    excludedTaskId: string,
    storagePath: string
  ): Promise<boolean>;
}

export const firestoreAttachmentStore: AttachmentPersistenceStore = {
  isOnline() {
    if (typeof navigator === 'undefined') return true;
    return navigator.onLine;
  },
  isStorageAvailable() {
    return checkStorageBucketAvailable();
  },
  writeAttachmentChunks: writeAttachmentChunksInFirestore,
  deleteAttachmentChunks: deleteAttachmentChunksInFirestore,
  async saveAttachmentMetadataTx(uid, taskId, attachmentId, attachment) {
    const path = `users/${uid}/tasks/${taskId}/attachments/${attachmentId}`;
    try {
      await runTransaction(db, async (tx) => {
        const taskRef = doc(db, 'users', uid, 'tasks', taskId);
        const attRef = doc(
          db,
          'users',
          uid,
          'tasks',
          taskId,
          'attachments',
          attachmentId
        );
        const [taskSnap, attSnap] = await Promise.all([
          tx.get(taskRef),
          tx.get(attRef),
        ]);
        if (!taskSnap.exists()) {
          throw new AttachmentError(
            'NOT_FOUND',
            'L’attività di destinazione non esiste più su Firestore.'
          );
        }
        // Idempotent retry: metadata document already exists
        if (attSnap.exists()) {
          return;
        }
        const existingCount = Number(taskSnap.data().attachmentCount ?? 0);
        if (existingCount >= 100) {
          throw new AttachmentError(
            'TOO_MANY_ATTACHMENTS',
            'Limite massimo di 100 allegati per attività raggiunto.'
          );
        }
        tx.set(attRef, buildAttachmentDocumentPayload(uid, taskId, attachment));
        tx.update(taskRef, {
          attachmentCount: Math.min(100, existingCount + 1),
          updatedAt: serverTimestamp(),
        });
      });
    } catch (error) {
      if (error instanceof AttachmentError) throw error;
      const errInfo = {
        error: error instanceof Error ? error.message : String(error),
        operationType: OperationType.WRITE,
        path,
      };
      console.error('Firestore Error: ', JSON.stringify(errInfo));
      throw mapFirestoreAttachmentError(
        error,
        attachment.originalName ?? attachment.name
      );
    }
  },
  isStoragePathReferencedByOtherTasks,
};

export interface AddAttachmentWorkflowOptions extends UploadControlOptions {
  onPhaseChange?: (phase: 'uploading' | 'saving_metadata') => void;
  driver?: StorageDriver;
  store?: AttachmentPersistenceStore;
}

export async function addAttachmentToTaskInFirestore(
  uid: string,
  task: Pick<Task, 'id' | 'attachmentCount' | 'attachments'>,
  attachment: Attachment,
  options?: AddAttachmentWorkflowOptions
): Promise<Attachment> {
  const attId = attachment.pendingUpload
    ? attachment.pendingUpload.id
    : attachment.id && /^[a-zA-Z0-9_-]{1,128}$/.test(attachment.id)
    ? attachment.id
    : makeAttachmentId();
  const driver = options?.driver ?? firebaseStorageDriver;
  const store = options?.store ?? firestoreAttachmentStore;
  const currentCount = task.attachmentCount ?? task.attachments.length;

  if (currentCount >= 100) {
    throw new AttachmentError(
      'TOO_MANY_ATTACHMENTS',
      'Limite massimo di 100 allegati per attività raggiunto.'
    );
  }
  if (options?.signal?.aborted) {
    throw new AttachmentError('CANCELED', 'Caricamento allegato annullato.');
  }
  if (!store.isOnline()) {
    throw new AttachmentError(
      'NETWORK_ERROR',
      `Connessione Internet assente: impossibile caricare "${attachment.originalName ?? attachment.name}".`
    );
  }

  let finalAttachment: Attachment = { ...attachment, id: attId };
  let wroteFirestoreChunks = false;

  // Step A: Upload binary payload to Firebase Storage (or lossless Firestore storage if bucket is not provisioned)
  if (attachment.pendingUpload) {
    const prepared = attachment.pendingUpload;
    options?.onPhaseChange?.('uploading');

    const useStorageDriver =
      driver !== firebaseStorageDriver ||
      (store.isStorageAvailable
        ? await store.isStorageAvailable()
        : await checkStorageBucketAvailable());

    if (useStorageDriver) {
      finalAttachment = await uploadPreparedAttachment(
        uid,
        task.id,
        prepared,
        driver,
        {
          onProgress: options?.onProgress,
          signal: options?.signal,
          onCancelHandle: options?.onCancelHandle,
        }
      );
    } else if (prepared.bytes.byteLength <= FIRESTORE_INLINE_MAX_BYTES) {
      options?.onProgress?.({
        bytesTransferred: prepared.sizeBytes,
        totalBytes: prepared.sizeBytes,
        progressPct: 100,
        state: 'running',
      });
      finalAttachment = buildFirestoreInlineAttachment(uid, task.id, prepared);
      logAttachmentEvent({
        attachmentId: attId,
        operation: 'upload',
        sizeBytes: prepared.sizeBytes,
        mimeType: prepared.mimeType,
        outcome: 'success',
      });
    } else {
      const chunks = splitBytesForFirestoreChunks(prepared.bytes);
      const writeChunks =
        store.writeAttachmentChunks ?? writeAttachmentChunksInFirestore;
      const deleteChunks =
        store.deleteAttachmentChunks ?? deleteAttachmentChunksInFirestore;

      try {
        await writeChunks(uid, task.id, attId, chunks, prepared.sizeBytes, {
          signal: options?.signal,
          onProgress: options?.onProgress,
        });
        wroteFirestoreChunks = true;
      } catch (chunkErr) {
        await deleteChunks(uid, task.id, attId).catch(() => undefined);
        const mapped =
          chunkErr instanceof AttachmentError
            ? chunkErr
            : mapFirestoreAttachmentError(chunkErr, prepared.originalName);
        logAttachmentEvent({
          attachmentId: attId,
          operation: mapped.code === 'CANCELED' ? 'cancel' : 'upload',
          sizeBytes: prepared.sizeBytes,
          mimeType: prepared.mimeType,
          outcome: mapped.code === 'CANCELED' ? 'blocked' : 'error',
          errorCode: mapped.code,
          errorMessage: mapped.message,
        });
        throw mapped;
      }

      logAttachmentEvent({
        attachmentId: attId,
        operation: 'upload',
        sizeBytes: prepared.sizeBytes,
        mimeType: prepared.mimeType,
        outcome: 'success',
      });

      finalAttachment = {
        id: attId,
        uid,
        taskId: task.id,
        name: prepared.originalName,
        originalName: prepared.originalName,
        storageName: prepared.storageName,
        mimeType: prepared.mimeType,
        sizeBytes: prepared.sizeBytes,
        sizeLabel: prepared.sizeLabel,
        kind: prepared.kind,
        storageMode: 'firestore-chunks',
        chunkCount: chunks.length,
        sha256: prepared.sha256,
        uploadedAt: new Date().toISOString(),
      };
    }
  }

  if (options?.signal?.aborted) {
    if (finalAttachment.storagePath && !finalAttachment.sharedStorageRef) {
      await deleteAttachmentBinary(
        uid,
        attId,
        finalAttachment.storagePath,
        driver
      ).catch(() => undefined);
    }
    if (wroteFirestoreChunks) {
      const deleteChunks =
        store.deleteAttachmentChunks ?? deleteAttachmentChunksInFirestore;
      await deleteChunks(uid, task.id, attId).catch(() => undefined);
    }
    throw new AttachmentError('CANCELED', 'Caricamento allegato annullato.');
  }

  // Step B: Persist metadata transactionally on Firestore
  options?.onPhaseChange?.('saving_metadata');
  try {
    if (!store.isOnline()) {
      throw new AttachmentError(
        'NETWORK_ERROR',
        `Connessione Internet assente: impossibile salvare i metadati di "${finalAttachment.originalName ?? finalAttachment.name}" su Firestore.`
      );
    }
    await raceWithAbortAndOffline(
      store.saveAttachmentMetadataTx(uid, task.id, attId, finalAttachment),
      options?.signal,
      `Connessione interrotta durante il salvataggio dei metadati di "${finalAttachment.originalName ?? finalAttachment.name}".`
    );
    return finalAttachment;
  } catch (error) {
    const mapped =
      error instanceof AttachmentError
        ? error
        : mapFirestoreAttachmentError(
            error,
            finalAttachment.originalName ?? finalAttachment.name
          );

    // Safe orphan Storage/chunks cleanup: never remove files referenced by other tasks
    if (finalAttachment.storagePath && !finalAttachment.sharedStorageRef) {
      let isSharedElsewhere = false;
      try {
        isSharedElsewhere = await store.isStoragePathReferencedByOtherTasks(
          uid,
          task.id,
          finalAttachment.storagePath
        );
      } catch {
        isSharedElsewhere = false;
      }
      if (!isSharedElsewhere) {
        await deleteAttachmentBinary(
          uid,
          attId,
          finalAttachment.storagePath,
          driver
        ).catch(() => undefined);
      }
    }
    if (wroteFirestoreChunks) {
      const deleteChunks =
        store.deleteAttachmentChunks ?? deleteAttachmentChunksInFirestore;
      await deleteChunks(uid, task.id, attId).catch(() => undefined);
    }

    throw mapped;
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
  let hasOwnedChunks =
    knownAtt?.storageMode === 'firestore-chunks' && !knownAtt.sharedStorageRef;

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
    if (!storagePathToDelete || knownAtt?.storageMode === undefined) {
      const snap = await getDoc(attRef);
      if (snap.exists()) {
        const d = snap.data();
        const sp = d.storagePath;
        if (typeof sp === 'string') storagePathToDelete = sp;
        if (d.storageMode === 'firestore-chunks' && !d.sharedStorageRef) {
          hasOwnedChunks = true;
        }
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
  if (hasOwnedChunks) {
    const isSharedElsewhere = await isChunkSourceReferencedByOtherTasks(
      uid,
      task.id,
      task.id,
      attachmentId
    );
    if (!isSharedElsewhere) {
      await deleteAttachmentChunksInFirestore(uid, task.id, attachmentId).catch(
        () => undefined
      );
    }
  }
}

export async function deleteTaskWithAttachmentsInFirestore(
  uid: string,
  taskId: string
): Promise<void> {
  const path = `users/${uid}/tasks/${taskId}`;
  const storageTargets: Array<{ id: string; storagePath: string }> = [];
  const chunkAttachmentIds: string[] = [];
  try {
    const attSnap = await getDocs(
      query(
        collection(db, 'users', uid, 'tasks', taskId, 'attachments'),
        where('uid', '==', uid)
      )
    );
    const batch = writeBatch(db);
    attSnap.docs.forEach((d) => {
      const data = d.data();
      const sp = data.storagePath;
      if (typeof sp === 'string' && sp) {
        storageTargets.push({ id: d.id, storagePath: sp });
      }
      if (data.storageMode === 'firestore-chunks' && !data.sharedStorageRef) {
        chunkAttachmentIds.push(d.id);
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

  if (chunkAttachmentIds.length > 0) {
    await Promise.allSettled(
      chunkAttachmentIds.map(async (attId) => {
        const stillReferenced = await isChunkSourceReferencedByOtherTasks(
          uid,
          taskId,
          taskId,
          attId
        );
        if (!stillReferenced) {
          await deleteAttachmentChunksInFirestore(uid, taskId, attId);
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
    const todayIso = getLocalTodayIso();
    const batch = writeBatch(db);
    taskIds.forEach((id) => {
      batch.update(doc(db, 'users', uid, 'tasks', id), {
        dueDate: todayIso,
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

export function mapListRenameError(error: unknown): string {
  const rawMessage =
    error instanceof Error ? error.message : String(error ?? '');
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code ?? '')
      : '';
  const lower = `${code} ${rawMessage}`.toLowerCase();

  if (
    lower.includes('permission-denied') ||
    lower.includes('permission_denied') ||
    lower.includes('insufficient permissions')
  ) {
    return 'Permessi insufficienti per rinominare questa lista. Verifica di essere autenticato con il tuo account.';
  }
  if (
    lower.includes('not-found') ||
    lower.includes('no document to update')
  ) {
    return 'La lista selezionata non esiste più o è stata rimossa.';
  }
  if (
    lower.includes('unavailable') ||
    lower.includes('network') ||
    lower.includes('failed to fetch') ||
    lower.includes('deadline-exceeded') ||
    lower.includes('offline')
  ) {
    return 'Errore di rete durante il salvataggio. Verifica la connessione e riprova.';
  }
  return rawMessage || 'Impossibile rinominare la lista. Riprova.';
}

export async function renameTaskListInFirestore(
  uid: string,
  listId: string,
  newName: string,
  existingLists: ReadonlyArray<Pick<TaskList, 'id' | 'name'>>,
  storeUpdater?: (
    targetUid: string,
    targetListId: string,
    payload: { name: string }
  ) => Promise<void>
): Promise<string> {
  if (!uid || !listId) {
    throw new Error('Identificativo utente o lista non valido.');
  }

  const validation = validateListName(newName, existingLists, listId);
  if (!validation.valid) {
    throw new Error(validation.error || 'Nome lista non valido.');
  }

  const sanitizedName = clampStr(
    validation.sanitizedName,
    BLUEPRINT_LIMITS.LIST_NAME_MAX
  );

  try {
    if (storeUpdater) {
      await storeUpdater(uid, listId, { name: sanitizedName });
    } else {
      await updateDoc(doc(db, 'users', uid, 'lists', listId), {
        name: sanitizedName,
        updatedAt: serverTimestamp(),
      });
    }
    return sanitizedName;
  } catch (error) {
    throw new Error(mapListRenameError(error));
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
  if (patch.notificationSettings !== undefined) {
    payload.notificationSettings = sanitizeNotificationSettings(
      patch.notificationSettings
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
  const chunkTargets: Array<{ taskId: string; attachmentId: string }> = [];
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
        const data = d.data();
        const sp = data.storagePath;
        if (typeof sp === 'string' && sp) {
          storageTargets.push({ id: d.id, storagePath: sp });
        }
        if (data.storageMode === 'firestore-chunks') {
          chunkTargets.push({ taskId: taskDoc.id, attachmentId: d.id });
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
  if (chunkTargets.length > 0) {
    await Promise.allSettled(
      chunkTargets.map((item) =>
        deleteAttachmentChunksInFirestore(uid, item.taskId, item.attachmentId)
      )
    );
  }
}
