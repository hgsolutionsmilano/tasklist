import { User } from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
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
import { TODAY_ISO } from '../utils/taskHelpers';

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
  return {
    type: rec.type,
    weekdays: Array.isArray(rec.weekdays)
      ? rec.weekdays.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).slice(0, 7)
      : [],
    dayOfMonth: typeof rec.dayOfMonth === 'number' ? rec.dayOfMonth : null,
    intervalDays: typeof rec.intervalDays === 'number' ? rec.intervalDays : null,
    label: clampStr(rec.label || 'Mai', BLUEPRINT_LIMITS.RECURRENCE_LABEL_MAX),
    nextOccurrence: rec.nextOccurrence ? clampStr(rec.nextOccurrence, 60) : null,
    endCondition: rec.endCondition ? clampStr(rec.endCondition, 60) : null,
  };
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
    createdAtLabel: clampStr(task.createdAtLabel || '1 Dic 2026', 32),
    updatedAt: serverTimestamp(),
  };
  if (isCreate) {
    base.createdAt = serverTimestamp();
  }
  return base;
}

function buildAttachmentDocumentPayload(uid: string, taskId: string, att: Attachment) {
  const safeDataUrl =
    att.dataUrl && att.dataUrl.length <= BLUEPRINT_LIMITS.ATTACHMENT_DATA_URL_MAX
      ? att.dataUrl
      : null;

  return {
    uid,
    taskId,
    name: clampStr(att.name || 'allegato', BLUEPRINT_LIMITS.ATTACHMENT_NAME_MAX),
    sizeBytes: Math.max(
      0,
      Math.min(BLUEPRINT_LIMITS.ATTACHMENT_SIZE_BYTES_MAX, att.sizeBytes ?? 0)
    ),
    sizeLabel: clampStr(att.sizeLabel || '0 KB', 32),
    kind: att.kind,
    previewText: att.previewText
      ? clampStr(att.previewText, BLUEPRINT_LIMITS.ATTACHMENT_PREVIEW_TEXT_MAX)
      : null,
    inlinePreviewDataUrl: safeDataUrl,
    createdAt: serverTimestamp(),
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
  onData: (tasks: Omit<Task, 'attachments'>[]) => void
): () => void {
  const path = `users/${uid}/tasks`;
  const q = query(collection(db, 'users', uid, 'tasks'), where('uid', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const items: Omit<Task, 'attachments'>[] = snap.docs.map((d) => {
        const data = d.data();
        const rec = data.recurrence ?? { type: 'none', label: 'Mai' };
        return {
          id: d.id,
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
            intervalDays: rec.intervalDays ?? undefined,
            label: String(rec.label ?? 'Mai'),
            nextOccurrence: rec.nextOccurrence ?? undefined,
            endCondition: rec.endCondition ?? undefined,
          },
          subtasks: Array.isArray(data.subtasks) ? data.subtasks : [],
          attachmentCount:
            typeof data.attachmentCount === 'number' ? data.attachmentCount : 0,
          createdAtLabel: String(data.createdAtLabel ?? '1 Dic 2026'),
        };
      });
      onData(items);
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
      const items: Attachment[] = snap.docs.map((d) => {
        const data = d.data();
        return {
          id: d.id,
          name: String(data.name ?? ''),
          sizeBytes: typeof data.sizeBytes === 'number' ? data.sizeBytes : undefined,
          sizeLabel: String(data.sizeLabel ?? '0 KB'),
          kind: data.kind ?? 'doc',
          previewText: data.previewText ?? undefined,
          dataUrl: data.inlinePreviewDataUrl ?? undefined,
        };
      });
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
  try {
    const batch = writeBatch(db);
    const taskRef = doc(db, 'users', uid, 'tasks', taskId);
    batch.set(
      taskRef,
      buildTaskDocumentPayload(
        uid,
        {
          ...input,
          attachmentCount: input.attachments.length,
          createdAtLabel: '1 Dic 2026',
        },
        true
      )
    );
    input.attachments.forEach((att) => {
      const attId = makeSafeId('att');
      const attRef = doc(db, 'users', uid, 'tasks', taskId, 'attachments', attId);
      batch.set(attRef, buildAttachmentDocumentPayload(uid, taskId, att));
    });
    await batch.commit();
    return taskId;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function toggleTaskCompletedInFirestore(
  uid: string,
  task: Task
): Promise<void> {
  const nextCompleted = !task.completed;
  const path = `users/${uid}/tasks/${task.id}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'tasks', task.id), {
      completed: nextCompleted,
      completedAt: nextCompleted ? TODAY_ISO : null,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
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
  const attId = makeSafeId('att');
  const path = `users/${uid}/tasks/${task.id}/attachments/${attId}`;
  const currentCount = task.attachmentCount ?? task.attachments.length;
  try {
    const batch = writeBatch(db);
    const attRef = doc(db, 'users', uid, 'tasks', task.id, 'attachments', attId);
    const taskRef = doc(db, 'users', uid, 'tasks', task.id);
    batch.set(attRef, buildAttachmentDocumentPayload(uid, task.id, attachment));
    batch.update(taskRef, {
      attachmentCount: Math.min(100, currentCount + 1),
      updatedAt: serverTimestamp(),
    });
    await batch.commit();
  } catch (error) {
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
  try {
    const batch = writeBatch(db);
    const attRef = doc(
      db,
      'users',
      uid,
      'tasks',
      task.id,
      'attachments',
      attachmentId
    );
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
}

export async function deleteTaskWithAttachmentsInFirestore(
  uid: string,
  taskId: string
): Promise<void> {
  const path = `users/${uid}/tasks/${taskId}`;
  try {
    const attSnap = await getDocs(
      query(
        collection(db, 'users', uid, 'tasks', taskId, 'attachments'),
        where('uid', '==', uid)
      )
    );
    const batch = writeBatch(db);
    attSnap.docs.forEach((d) => batch.delete(d.ref));
    batch.delete(doc(db, 'users', uid, 'tasks', taskId));
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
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
  try {
    await updateDoc(doc(db, 'users', uid, 'preferences', 'settings'), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function resetDemoDataInFirestore(uid: string): Promise<void> {
  const path = `users/${uid}`;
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
      attSnap.docs.forEach((d) => batch.delete(d.ref));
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
}
