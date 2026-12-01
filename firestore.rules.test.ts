/**
 * TempoList Firestore Security Rules Verification Suite (Dirty Dozen Payloads)
 * Mirrors the invariants defined in security_spec.md and firestore.rules.
 */

export interface SecurityTestCase {
  id: string;
  name: string;
  path: string;
  operation: 'get' | 'list' | 'create' | 'update' | 'delete';
  auth: { uid: string; emailVerified: boolean } | null;
  payload?: Record<string, unknown>;
  expected: 'PERMISSION_DENIED';
  enforcedByRule: string;
}

export const DIRTY_DOZEN_TESTS: SecurityTestCase[] = [
  {
    id: 'DD-01',
    name: 'Unauthenticated read on user task',
    path: '/users/userA/tasks/task1',
    operation: 'get',
    auth: null,
    expected: 'PERMISSION_DENIED',
    enforcedByRule: 'isVerifiedOwner(uid) -> request.auth != null',
  },
  {
    id: 'DD-02',
    name: 'Unverified email spoofing on user profile creation',
    path: '/users/userA',
    operation: 'create',
    auth: { uid: 'userA', emailVerified: false },
    payload: {
      uid: 'userA',
      displayName: 'Spoofer',
      email: 'spoof@example.com',
      photoURL: null,
    },
    expected: 'PERMISSION_DENIED',
    enforcedByRule: 'request.auth.token.email_verified == true',
  },
  {
    id: 'DD-03',
    name: 'Cross-user write to another user task',
    path: '/users/userA/tasks/task1',
    operation: 'update',
    auth: { uid: 'userB', emailVerified: true },
    payload: { completed: true },
    expected: 'PERMISSION_DENIED',
    enforcedByRule: 'request.auth.uid == uid',
  },
  {
    id: 'DD-04',
    name: 'UID spoofing in payload',
    path: '/users/userA/tasks/task1',
    operation: 'create',
    auth: { uid: 'userA', emailVerified: true },
    payload: { uid: 'userB', title: 'Hijack' },
    expected: 'PERMISSION_DENIED',
    enforcedByRule: 'isValidTask -> data.uid == uid',
  },
  {
    id: 'DD-05',
    name: 'Shadow / Ghost field injection (isAdmin: true)',
    path: '/users/userA/tasks/task1',
    operation: 'create',
    auth: { uid: 'userA', emailVerified: true },
    payload: { uid: 'userA', title: 'Task', isAdmin: true },
    expected: 'PERMISSION_DENIED',
    enforcedByRule: 'data.keys().hasOnly([...])',
  },
  {
    id: 'DD-06',
    name: 'ID poisoning with invalid characters',
    path: '/users/userA/tasks/bad$id..123',
    operation: 'create',
    auth: { uid: 'userA', emailVerified: true },
    payload: { uid: 'userA', title: 'Bad ID' },
    expected: 'PERMISSION_DENIED',
    enforcedByRule: "isValidId(taskId) -> matches('^[a-zA-Z0-9_\\\\-]+$')",
  },
  {
    id: 'DD-07',
    name: 'Orphaned listId reference',
    path: '/users/userA/tasks/task1',
    operation: 'create',
    auth: { uid: 'userA', emailVerified: true },
    payload: { uid: 'userA', title: 'Orphan', listId: 'nonexistent-list' },
    expected: 'PERMISSION_DENIED',
    enforcedByRule: 'existsAfter(/users/$(uid)/lists/$(incoming().listId))',
  },
  {
    id: 'DD-08',
    name: 'Client-forged createdAt timestamp',
    path: '/users/userA/tasks/task1',
    operation: 'create',
    auth: { uid: 'userA', emailVerified: true },
    payload: { uid: 'userA', title: 'Backdated', createdAt: '2020-01-01T00:00:00Z' },
    expected: 'PERMISSION_DENIED',
    enforcedByRule: 'incoming().createdAt == request.time',
  },
  {
    id: 'DD-09',
    name: 'Immutable createdAt mutation on update',
    path: '/users/userA/tasks/task1',
    operation: 'update',
    auth: { uid: 'userA', emailVerified: true },
    payload: { createdAt: 'request.time' },
    expected: 'PERMISSION_DENIED',
    enforcedByRule: 'incoming().createdAt == existing().createdAt',
  },
  {
    id: 'DD-10',
    name: 'Subtask array overflow (>50 items) or invalid type',
    path: '/users/userA/tasks/task1',
    operation: 'update',
    auth: { uid: 'userA', emailVerified: true },
    payload: { subtasks: [{ id: 's1', title: 'X', completed: 'yes' }] },
    expected: 'PERMISSION_DENIED',
    enforcedByRule: 'isValidSubtaskItem(data.subtasks[0]) -> completed is bool',
  },
  {
    id: 'DD-11',
    name: 'Attachment inlinePreviewDataUrl > 250000 chars or missing count sync',
    path: '/users/userA/tasks/task1/attachments/att1',
    operation: 'create',
    auth: { uid: 'userA', emailVerified: true },
    payload: { uid: 'userA', taskId: 'task1', inlinePreviewDataUrl: 'oversized' },
    expected: 'PERMISSION_DENIED',
    enforcedByRule: 'isOptionalString(data.inlinePreviewDataUrl, 250000) && getAfter(task).attachmentCount >= 1',
  },
  {
    id: 'DD-12',
    name: 'Cross-user blanket list query scraping',
    path: '/users/userA/tasks',
    operation: 'list',
    auth: { uid: 'userB', emailVerified: true },
    expected: 'PERMISSION_DENIED',
    enforcedByRule: 'isVerifiedOwner(uid) && existing().uid == request.auth.uid',
  },
  {
    id: 'DD-13',
    name: 'Overwrite existing non-null nextOccurrenceId lock on task',
    path: '/users/userA/tasks/task1',
    operation: 'update',
    auth: { uid: 'userA', emailVerified: true },
    payload: { completed: true, nextOccurrenceId: 'spoofed-next-id' },
    expected: 'PERMISSION_DENIED',
    enforcedByRule: "existing().nextOccurrenceId == null || incoming().nextOccurrenceId == existing().nextOccurrenceId",
  },
  {
    id: 'DD-14',
    name: 'Delete recurrenceSeries cancellation tombstone',
    path: '/users/userA/recurrenceSeries/series1',
    operation: 'delete',
    auth: { uid: 'userA', emailVerified: true },
    expected: 'PERMISSION_DENIED',
    enforcedByRule: 'match /recurrenceSeries/{seriesId} -> allow delete: if false',
  },
  {
    id: 'DD-15',
    name: 'Shared attachment Storage path pointing to another user',
    path: '/users/userA/tasks/task2/attachments/att1',
    operation: 'create',
    auth: { uid: 'userA', emailVerified: true },
    payload: {
      uid: 'userA',
      taskId: 'task2',
      sharedStorageRef: true,
      sourceTaskId: 'task1',
      sourceAttachmentId: 'att1',
      storagePath: 'users/userB/tasks/task1/attachments/att1/secret.pdf',
    },
    expected: 'PERMISSION_DENIED',
    enforcedByRule: "data.storagePath.split('/')[1] == uid",
  },
];

