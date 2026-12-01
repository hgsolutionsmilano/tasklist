# TempoList Firestore Security Specification (Phase 0 TDD)

## 1. Data Invariants

1. **Strict Ownership (`users/{uid}`)**: Every document under `/users/{uid}/...` belongs exclusively to `request.auth.uid == uid` with `request.auth.token.email_verified == true`. No cross-user reads, lists, creates, updates, or deletes are permitted.
2. **PII Isolation**: `/users/{uid}` contains `email` and `displayName` and is readable/writable only by the verified owner (`uid`).
3. **Referential Integrity (`listId` & `taskId`)**:
   - A `Task` with a non-null `listId` cannot be created or moved to a `listId` that does not exist in `/users/{uid}/lists/{listId}` (checked via `existsAfter`).
   - A `TaskAttachment` cannot exist without a valid parent `Task` in `/users/{uid}/tasks/{taskId}` belonging to `uid`, and adding/removing an attachment must atomically synchronize `attachmentCount` on the parent `Task`.
   - Any `storagePath` recorded in Firestore must match `users/{uid}/tasks/{taskId}/attachments/{attachmentId}/{storageName}` (or when `sharedStorageRef == true`, the source task/attachment under the same verified `uid`) and include a 64-char hex `sha256` checksum and `sizeBytes > 0`.
4. **Immutability, Idempotency & Temporal Integrity**:
   - `uid`, `createdAt`, and attachment `taskId` are immutable after creation.
   - `createdAt` on create and `updatedAt` on create/update must equal `request.time`.
   - `nextOccurrenceId` on recurring task completion is write-once (cannot be overwritten once assigned to a non-null ID), preventing concurrent duplicate occurrence creation.
   - `/users/{uid}/recurrenceSeries/{seriesId}` maintains cancellation tombstones (`active: false`) with `allow delete: if false`.
5. **Bounded Payloads & Strict Schemas**:
   - Every string, ID, array (`subtasks` <= 50, `weekdays` <= 7), `collapsedCompletedViews` map (`<= 50` entries), and `inlinePreviewDataUrl` (<= 250,000 chars) is bounded to prevent Denial-of-Wallet and 1MB document saturation.
   - Binary attachment uploads live in private Firebase Storage (`storage.rules`) scoped strictly to `request.auth.uid == uid && request.auth.token.email_verified == true`, max 25 MB, verified by magic bytes + extension allowlist.
    - Zero shadow fields allowed (`keys().hasOnly(...)` + `diff().affectedKeys().hasOnly(...)`).
6. **Push Notification Devices & Idempotent Dispatch Logs**:
    - `/users/{uid}/devices/{deviceId}` stores browser/PWA FCM tokens strictly scoped to `isVerifiedOwner(uid)`. `deviceId` and `uid` must match path parameters, `token` is bounded (`<= 4096` chars), and `updatedAt`/`lastSeenAt` must equal `request.time`.
    - `UserPreferences.notificationSettings` validates strictly typed boolean flags, allowlisted `defaultLeadTime`, and bounded `timezone`.
    - `/users/{uid}/notificationLogs/{logId}` is read-only for verified owner (`get` / owner-scoped `list`) and **write-denied (`if false`)** for all clients, preventing client spoofing or replay tampering of server-side FCM dispatch logs.

## 2. The "Dirty Dozen" Adversarial Payloads

1. **Unauthenticated Read/Write**: `auth = null` attempting `get /users/u1/tasks/t1` -> `PERMISSION_DENIED`.
2. **Unverified Email Spoofing**: `auth = { uid: 'u1', token: { email_verified: false } }` creating `/users/u1` -> `PERMISSION_DENIED`.
3. **Cross-User Access**: `auth = u2` reading or writing `/users/u1/tasks/t1`, `/users/u1/devices/dev1`, or Storage objects under `users/u1/...` -> `PERMISSION_DENIED`.
4. **UID Spoofing in Payload**: `auth = u1` creating `/users/u1/tasks/t1` or `/users/u1/devices/dev1` with `uid: 'u2'` -> `PERMISSION_DENIED`.
5. **Shadow / Ghost Field Injection**: `auth = u1` creating or updating `/users/u1/tasks/t1` or `/users/u1/devices/dev1` with extra key `isAdmin: true` -> `PERMISSION_DENIED`.
6. **ID Poisoning**: `auth = u1` creating `/users/u1/tasks/bad$id..123` or >128-char ID -> `PERMISSION_DENIED`.
7. **Orphaned List Reference**: `auth = u1` creating a task with `listId: 'nonexistent_list'` -> `PERMISSION_DENIED`.
8. **Client-Forged Timestamp**: `auth = u1` creating a task or device with `createdAt` / `updatedAt: '2020-01-01T00:00:00Z'` instead of `request.time` -> `PERMISSION_DENIED`.
9. **Immutable Field Mutation**: `auth = u1` updating `/users/u1/tasks/t1` attempting to alter `createdAt`, `uid`, or overwrite an already-assigned `nextOccurrenceId` -> `PERMISSION_DENIED`.
10. **Subtask Array Overflow / Type Poisoning**: `auth = u1` updating `subtasks` with 51 items or `subtasks[0].completed: "yes"` -> `PERMISSION_DENIED`.
11. **Attachment Oversize / Cross-Path Storage Spoof / Missing Count Sync**: `auth = u1` creating an attachment without atomically updating `parent.attachmentCount`, with `inlinePreviewDataUrl.size() > 750000`, or pointing `storagePath` (or `sharedStorageRef`) to another user's path -> `PERMISSION_DENIED`.
12. **Blanket List Query Scraping, Tombstone Deletion & Client Dispatch-Log Forgery**: `auth = u2` listing `/users/u1/tasks` or `/users/u1/devices`, `auth = u1` deleting `/users/u1/recurrenceSeries/s1`, or `auth = u1` writing `/users/u1/notificationLogs/log1` -> `PERMISSION_DENIED`.
