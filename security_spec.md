# TempoList Firestore Security Specification (Phase 0 TDD)

## 1. Data Invariants

1. **Strict Ownership (`users/{uid}`)**: Every document under `/users/{uid}/...` belongs exclusively to `request.auth.uid == uid` with `request.auth.token.email_verified == true`. No cross-user reads, lists, creates, updates, or deletes are permitted.
2. **PII Isolation**: `/users/{uid}` contains `email` and `displayName` and is readable/writable only by the verified owner (`uid`).
3. **Referential Integrity (`listId` & `taskId`)**:
   - A `Task` with a non-null `listId` cannot be created or moved to a `listId` that does not exist in `/users/{uid}/lists/{listId}` (checked via `existsAfter`).
   - A `TaskAttachment` cannot exist without a valid parent `Task` in `/users/{uid}/tasks/{taskId}` belonging to `uid`, and adding/removing an attachment must atomically synchronize `attachmentCount` on the parent `Task`.
4. **Immutability & Temporal Integrity**:
   - `uid`, `createdAt`, and attachment `taskId` are immutable after creation.
   - `createdAt` on create and `updatedAt` on create/update must equal `request.time`.
5. **Bounded Payloads & Strict Schemas**:
   - Every string, ID, array (`subtasks` <= 50, `weekdays` <= 7), and `inlinePreviewDataUrl` (<= 250,000 chars) is bounded to prevent Denial-of-Wallet and 1MB document saturation.
   - Zero shadow fields allowed (`keys().hasOnly(...)` + `diff().affectedKeys().hasOnly(...)`).

## 2. The "Dirty Dozen" Adversarial Payloads

1. **Unauthenticated Read/Write**: `auth = null` attempting `get /users/u1/tasks/t1` -> `PERMISSION_DENIED`.
2. **Unverified Email Spoofing**: `auth = { uid: 'u1', token: { email_verified: false } }` creating `/users/u1` -> `PERMISSION_DENIED`.
3. **Cross-User Access**: `auth = u2` reading or writing `/users/u1/tasks/t1` -> `PERMISSION_DENIED`.
4. **UID Spoofing in Payload**: `auth = u1` creating `/users/u1/tasks/t1` with `uid: 'u2'` -> `PERMISSION_DENIED`.
5. **Shadow / Ghost Field Injection**: `auth = u1` creating or updating `/users/u1/tasks/t1` with extra key `isAdmin: true` -> `PERMISSION_DENIED`.
6. **ID Poisoning**: `auth = u1` creating `/users/u1/tasks/bad$id..123` or >128-char ID -> `PERMISSION_DENIED`.
7. **Orphaned List Reference**: `auth = u1` creating a task with `listId: 'nonexistent_list'` -> `PERMISSION_DENIED`.
8. **Client-Forged Timestamp**: `auth = u1` creating a task with `createdAt: '2020-01-01T00:00:00Z'` instead of `request.time` -> `PERMISSION_DENIED`.
9. **Immutable Field Mutation**: `auth = u1` updating `/users/u1/tasks/t1` attempting to alter `createdAt` or `uid` -> `PERMISSION_DENIED`.
10. **Subtask Array Overflow / Type Poisoning**: `auth = u1` updating `subtasks` with 51 items or `subtasks[0].completed: "yes"` -> `PERMISSION_DENIED`.
11. **Attachment Oversize / Missing Count Sync**: `auth = u1` creating an attachment without atomically updating `parent.attachmentCount` or with `inlinePreviewDataUrl.size() > 250000` -> `PERMISSION_DENIED`.
12. **Blanket List Query Scraping**: `auth = u2` listing `/users/u1/tasks` -> `PERMISSION_DENIED`.
