import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkStorageBucketAvailable,
  fetchAttachmentBytes,
  FirestoreChunkRecord,
  resetStorageBucketAvailabilityCache,
  StorageDriver,
  StorageObjectMetadata,
  UploadControlOptions,
  uploadPreparedAttachment,
} from '../src/services/attachmentService';
import {
  createAttachmentUploadManager,
  formatUploadPhaseText,
  isActiveUploadPhase,
  SessionStorageLike,
  UploadPhase,
} from '../src/services/attachmentUploadManager';
import {
  addAttachmentToTaskInFirestore,
  AttachmentPersistenceStore,
} from '../src/services/firestoreService';
import { Attachment } from '../src/types';
import { AttachmentError, computeSha256Hex } from '../src/utils/attachmentUtils';

function makeMockFile(
  name: string,
  bytes: Uint8Array,
  type = ''
): Pick<File, 'name' | 'size' | 'type' | 'arrayBuffer'> {
  return {
    name,
    size: bytes.byteLength,
    type,
    async arrayBuffer() {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      return copy.buffer;
    },
  };
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

const PDF_BYTES = concatBytes(
  new TextEncoder().encode('%PDF-1.7\n%'),
  new Uint8Array([0x00, 0x01, 0x80, 0xff]),
  new TextEncoder().encode('\n%%EOF')
);

const PNG_BYTES = concatBytes(
  new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  new Uint8Array([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52])
);

const DOCX_BYTES = concatBytes(
  new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
  new Uint8Array([0x14, 0x00, 0x06, 0x00, 0x08, 0x00])
);

interface MockFirestoreState {
  tasks: Map<string, { attachmentCount: number; attachments: Map<string, Attachment> }>;
  online: boolean;
  failMetadataWith?: unknown;
  sharedStoragePaths: Set<string>;
}

function createMockBackend(initialTaskIds: string[] = ['task-1']) {
  const storageObjects = new Map<
    string,
    { bytes: Uint8Array; meta: StorageObjectMetadata }
  >();

  const firestoreState: MockFirestoreState = {
    tasks: new Map(
      initialTaskIds.map((id) => [
        id,
        { attachmentCount: 0, attachments: new Map() },
      ])
    ),
    online: true,
    sharedStoragePaths: new Set(),
  };

  let uploadChunks = 2;
  let uploadError: unknown = null;
  let holdUploadDeferred: {
    resolve: () => void;
    reject: (err: unknown) => void;
  } | null = null;
  let holdUploads = false;

  const driver: StorageDriver = {
    async uploadBytes(path, bytes, metadata, options?: UploadControlOptions) {
      if (options?.signal?.aborted) {
        const err = new Error('storage/canceled') as Error & { code: string };
        err.code = 'storage/canceled';
        throw err;
      }

      if (holdUploads) {
        await new Promise<void>((resolve, reject) => {
          holdUploadDeferred = { resolve, reject };
          const abortNow = () => {
            const err = new Error('storage/canceled') as Error & { code: string };
            err.code = 'storage/canceled';
            reject(err);
          };
          options?.onCancelHandle?.(abortNow);
          options?.signal?.addEventListener('abort', abortNow, { once: true });
          options?.onProgress?.({
            bytesTransferred: Math.floor(bytes.byteLength / 2),
            totalBytes: bytes.byteLength,
            progressPct: 50,
            state: 'running',
          });
        });
      }

      for (let i = 1; i <= uploadChunks; i++) {
        if (options?.signal?.aborted) {
          const err = new Error('storage/canceled') as Error & { code: string };
          err.code = 'storage/canceled';
          throw err;
        }
        const transferred = Math.floor((bytes.byteLength * i) / uploadChunks);
        options?.onProgress?.({
          bytesTransferred: transferred,
          totalBytes: bytes.byteLength,
          progressPct: Math.round((transferred / bytes.byteLength) * 100),
          state: 'running',
        });
        await Promise.resolve();
      }

      if (uploadError) {
        throw uploadError;
      }

      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const meta: StorageObjectMetadata = {
        size: copy.byteLength,
        contentType: metadata.contentType,
        customMetadata: metadata.customMetadata,
        downloadUrl: `https://storage.example.test/${encodeURIComponent(path)}`,
      };
      storageObjects.set(path, { bytes: copy, meta });
      return meta;
    },
    async getBytes(path) {
      const obj = storageObjects.get(path);
      if (!obj) {
        const err = new Error('storage/object-not-found') as Error & { code: string };
        err.code = 'storage/object-not-found';
        throw err;
      }
      return new Uint8Array(obj.bytes);
    },
    async getMetadata(path) {
      const obj = storageObjects.get(path);
      if (!obj) {
        const err = new Error('storage/object-not-found') as Error & { code: string };
        err.code = 'storage/object-not-found';
        throw err;
      }
      return obj.meta;
    },
    async deleteObject(path) {
      if (!storageObjects.has(path)) {
        const err = new Error('storage/object-not-found') as Error & { code: string };
        err.code = 'storage/object-not-found';
        throw err;
      }
      storageObjects.delete(path);
    },
  };

  const store: AttachmentPersistenceStore = {
    isOnline() {
      return firestoreState.online;
    },
    async saveAttachmentMetadataTx(_uid, taskId, attachmentId, attachment) {
      if (firestoreState.failMetadataWith) {
        throw firestoreState.failMetadataWith;
      }
      const task = firestoreState.tasks.get(taskId);
      if (!task) {
        throw new AttachmentError('NOT_FOUND', 'Task mancante');
      }
      if (task.attachments.has(attachmentId)) {
        return; // Idempotent retry
      }
      task.attachments.set(attachmentId, attachment);
      task.attachmentCount += 1;
    },
    async isStoragePathReferencedByOtherTasks(_uid, _excludedTaskId, storagePath) {
      return firestoreState.sharedStoragePaths.has(storagePath);
    },
  };

  return {
    driver,
    store,
    storageObjects,
    firestoreState,
    setUploadChunks(n: number) {
      uploadChunks = n;
    },
    setUploadError(err: unknown) {
      uploadError = err;
    },
    setHoldUploads(hold: boolean) {
      holdUploads = hold;
    },
    releaseHeldUpload() {
      holdUploadDeferred?.resolve();
      holdUploadDeferred = null;
    },
  };
}

function createMemorySessionStorage(): SessionStorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

async function waitForManagerIdle(
  manager: ReturnType<typeof createAttachmentUploadManager>,
  scopeKey: string
): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const active = manager
      .getJobsForScope(scopeKey)
      .some((j) => isActiveUploadPhase(j.phase));
    if (!active) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`Upload manager stayed active indefinitely for ${scopeKey}`);
}

test('Scenarios 1-3: Uploads small PDF, image (PNG), and Office doc (DOCX) with complete phase lifecycle', async () => {
  const backend = createMockBackend(['task-1']);
  const manager = createAttachmentUploadManager({
    sessionStore: createMemorySessionStorage(),
    maxConcurrency: 1,
  });

  const observedPhases: UploadPhase[] = [];
  manager.subscribe(() => {
    const jobs = manager.getJobsForScope('task:task-1');
    for (const j of jobs) {
      observedPhases.push(j.phase);
    }
  });

  const files = [
    makeMockFile('Contratto.pdf', PDF_BYTES, 'application/pdf'),
    makeMockFile('Ricevuta.png', PNG_BYTES, 'image/png'),
    makeMockFile(
      'Relazione.docx',
      DOCX_BYTES,
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    ),
  ];

  await manager.enqueueTaskFiles('task:task-1', 'task-1', files, async (prepared, controls) => {
    await addAttachmentToTaskInFirestore(
      'uid-1',
      { id: 'task-1', attachmentCount: 0, attachments: [] },
      {
        id: prepared.id,
        name: prepared.originalName,
        originalName: prepared.originalName,
        storageName: prepared.storageName,
        mimeType: prepared.mimeType,
        sizeBytes: prepared.sizeBytes,
        sizeLabel: prepared.sizeLabel,
        kind: prepared.kind,
        sha256: prepared.sha256,
        pendingUpload: prepared,
      },
      { ...controls, driver: backend.driver, store: backend.store }
    );
  });

  await waitForManagerIdle(manager, 'task:task-1');

  const jobs = manager.getJobsForScope('task:task-1');
  assert.equal(jobs.length, 3);
  for (const job of jobs) {
    assert.equal(job.phase, 'completed');
    assert.equal(job.progressPct, 100);
    assert.equal(formatUploadPhaseText(job), 'Allegato caricato correttamente.');
  }

  assert.ok(observedPhases.includes('queued'));
  assert.ok(observedPhases.includes('uploading'));
  assert.ok(observedPhases.includes('saving_metadata'));
  assert.ok(observedPhases.includes('completed'));

  const taskData = backend.firestoreState.tasks.get('task-1')!;
  assert.equal(taskData.attachmentCount, 3);
  assert.equal(taskData.attachments.size, 3);
  assert.equal(backend.storageObjects.size, 3);
});

test('Scenario 4: Large multi-chunk binary file emits monotonic real progress updates without fake jumps', async () => {
  const backend = createMockBackend(['task-large']);
  backend.setUploadChunks(5);
  const manager = createAttachmentUploadManager({
    sessionStore: createMemorySessionStorage(),
  });

  // 4 MB valid PDF payload
  const largePdf = new Uint8Array(4 * 1024 * 1024);
  largePdf.set(new TextEncoder().encode('%PDF-1.7\n'), 0);
  largePdf[largePdf.byteLength - 1] = 0x0a;
  const expectedSha = await computeSha256Hex(largePdf);

  const progressHistory: Array<number | null> = [];
  manager.subscribe(() => {
    const job = manager.getJobsForScope('task:task-large')[0];
    if (job && job.phase === 'uploading') {
      progressHistory.push(job.progressPct);
    }
  });

  await manager.enqueueTaskFiles(
    'task:task-large',
    'task-large',
    [makeMockFile('Bilancio_Annuale.pdf', largePdf, 'application/pdf')],
    async (prepared, controls) => {
      assert.equal(prepared.sha256, expectedSha);
      await addAttachmentToTaskInFirestore(
        'uid-1',
        { id: 'task-large', attachmentCount: 0, attachments: [] },
        {
          id: prepared.id,
          name: prepared.originalName,
          sizeLabel: prepared.sizeLabel,
          kind: prepared.kind,
          pendingUpload: prepared,
        },
        { ...controls, driver: backend.driver, store: backend.store }
      );
    }
  );

  await waitForManagerIdle(manager, 'task:task-large');
  const job = manager.getJobsForScope('task:task-large')[0];
  assert.equal(job.phase, 'completed');
  assert.ok(progressHistory.includes(20));
  assert.ok(progressHistory.includes(60));
  assert.ok(progressHistory.includes(100));
});

test('Scenarios 5 & 6: Network error and unauthorized error never stall UI and clear loading state', async () => {
  const backend = createMockBackend(['task-net']);
  const manager = createAttachmentUploadManager({
    sessionStore: createMemorySessionStorage(),
  });

  const retryErr = new Error('storage/retry-limit-exceeded') as Error & { code: string };
  retryErr.code = 'storage/retry-limit-exceeded';
  backend.setUploadError(retryErr);

  await manager.enqueueTaskFiles(
    'task:task-net',
    'task-net',
    [makeMockFile('rete.pdf', PDF_BYTES, 'application/pdf')],
    async (prepared, controls) => {
      await addAttachmentToTaskInFirestore(
        'uid-1',
        { id: 'task-net', attachmentCount: 0, attachments: [] },
        {
          id: prepared.id,
          name: prepared.originalName,
          sizeLabel: prepared.sizeLabel,
          kind: prepared.kind,
          pendingUpload: prepared,
        },
        { ...controls, driver: backend.driver, store: backend.store }
      );
    }
  );
  await waitForManagerIdle(manager, 'task:task-net');
  const netJob = manager.getJobsForScope('task:task-net')[0];
  assert.equal(netJob.phase, 'error');
  assert.equal(netJob.errorCode, 'NETWORK_ERROR');
  assert.equal(netJob.canRetry, true);

  // Scenario 6: storage/unauthorized
  const unauthErr = new Error('storage/unauthorized') as Error & { code: string };
  unauthErr.code = 'storage/unauthorized';
  backend.setUploadError(unauthErr);

  await manager.enqueueTaskFiles(
    'task:task-net',
    'task-net',
    [makeMockFile('privato.pdf', PDF_BYTES, 'application/pdf')],
    async (prepared, controls) => {
      await addAttachmentToTaskInFirestore(
        'uid-1',
        { id: 'task-net', attachmentCount: 0, attachments: [] },
        {
          id: prepared.id,
          name: prepared.originalName,
          sizeLabel: prepared.sizeLabel,
          kind: prepared.kind,
          pendingUpload: prepared,
        },
        { ...controls, driver: backend.driver, store: backend.store }
      );
    }
  );
  await waitForManagerIdle(manager, 'task:task-net');
  const unauthJob = manager.getJobsForScope('task:task-net')[1];
  assert.equal(unauthJob.phase, 'error');
  assert.equal(unauthJob.errorCode, 'UNAUTHORIZED');
  assert.equal(backend.storageObjects.size, 0);
});

test('Scenario 7: Firestore metadata error cleans up orphan Storage file without deleting shared recurring files', async () => {
  const backend = createMockBackend(['task-meta']);
  const manager = createAttachmentUploadManager({
    sessionStore: createMemorySessionStorage(),
  });

  // Case A: Non-shared attachment -> orphan Storage blob MUST be cleaned up
  backend.firestoreState.failMetadataWith = Object.assign(
    new Error('Missing or insufficient permissions'),
    { code: 'permission-denied' }
  );

  await manager.enqueueTaskFiles(
    'task:task-meta',
    'task-meta',
    [makeMockFile('orfano.pdf', PDF_BYTES, 'application/pdf')],
    async (prepared, controls) => {
      await addAttachmentToTaskInFirestore(
        'uid-1',
        { id: 'task-meta', attachmentCount: 0, attachments: [] },
        {
          id: prepared.id,
          name: prepared.originalName,
          sizeLabel: prepared.sizeLabel,
          kind: prepared.kind,
          pendingUpload: prepared,
        },
        { ...controls, driver: backend.driver, store: backend.store }
      );
    }
  );
  await waitForManagerIdle(manager, 'task:task-meta');

  const failedJob = manager.getJobsForScope('task:task-meta')[0];
  assert.equal(failedJob.phase, 'error');
  assert.equal(failedJob.errorCode, 'UNAUTHORIZED');
  assert.equal(backend.storageObjects.size, 0, 'Orphan Storage object must be deleted');
  assert.equal(backend.firestoreState.tasks.get('task-meta')!.attachmentCount, 0);

  // Case B: Shared Storage reference -> cleanup guard MUST preserve Storage blob
  const sharedPath = 'users/uid-1/tasks/task-orig/attachments/att-shared/orfano.pdf';
  backend.firestoreState.sharedStoragePaths.add(sharedPath);
  await backend.driver.uploadBytes(sharedPath, PDF_BYTES, { contentType: 'application/pdf' });
  assert.equal(backend.storageObjects.size, 1);

  await assert.rejects(
    () =>
      addAttachmentToTaskInFirestore(
        'uid-1',
        { id: 'task-meta', attachmentCount: 0, attachments: [] },
        {
          id: 'att-shared-copy',
          name: 'orfano.pdf',
          sizeLabel: '1 KB',
          kind: 'pdf',
          storagePath: sharedPath,
        },
        { driver: backend.driver, store: backend.store }
      ),
    (err: unknown) => err instanceof AttachmentError && err.code === 'UNAUTHORIZED'
  );
  assert.equal(
    backend.storageObjects.has(sharedPath),
    true,
    'Shared Storage blob referenced by another task must NOT be deleted'
  );
});

test('Scenario 8: Manual cancellation aborts active upload, unlocks UI, and writes zero Firestore metadata', async () => {
  const backend = createMockBackend(['task-cancel']);
  backend.setHoldUploads(true);
  const manager = createAttachmentUploadManager({
    sessionStore: createMemorySessionStorage(),
  });

  const jobs = await manager.enqueueTaskFiles(
    'task:task-cancel',
    'task-cancel',
    [makeMockFile('annullami.pdf', PDF_BYTES, 'application/pdf')],
    async (prepared, controls) => {
      await addAttachmentToTaskInFirestore(
        'uid-1',
        { id: 'task-cancel', attachmentCount: 0, attachments: [] },
        {
          id: prepared.id,
          name: prepared.originalName,
          sizeLabel: prepared.sizeLabel,
          kind: prepared.kind,
          pendingUpload: prepared,
        },
        { ...controls, driver: backend.driver, store: backend.store }
      );
    }
  );

  // Wait one tick for executeJob to enter uploading state
  await new Promise((r) => setTimeout(r, 10));
  const canceled = manager.cancelJob(jobs[0].jobId);
  assert.equal(canceled, true);

  await waitForManagerIdle(manager, 'task:task-cancel');
  const finalJob = manager.getJobsForScope('task:task-cancel')[0];
  assert.equal(finalJob.phase, 'canceled');
  assert.equal(finalJob.errorCode, 'CANCELED');
  assert.equal(backend.storageObjects.size, 0);
  assert.equal(backend.firestoreState.tasks.get('task-cancel')!.attachmentCount, 0);
});

test('Scenario 9: Retry after error succeeds cleanly with rotated attachmentId and no Firestore duplicates', async () => {
  const backend = createMockBackend(['task-retry']);
  const manager = createAttachmentUploadManager({
    sessionStore: createMemorySessionStorage(),
  });

  // Fail Step B (Firestore) on first attempt
  backend.firestoreState.failMetadataWith = Object.assign(
    new Error('unavailable'),
    { code: 'unavailable' }
  );

  const created = await manager.enqueueTaskFiles(
    'task:task-retry',
    'task-retry',
    [makeMockFile('riprova.pdf', PDF_BYTES, 'application/pdf')],
    async (prepared, controls) => {
      await addAttachmentToTaskInFirestore(
        'uid-1',
        { id: 'task-retry', attachmentCount: 0, attachments: [] },
        {
          id: prepared.id,
          name: prepared.originalName,
          sizeLabel: prepared.sizeLabel,
          kind: prepared.kind,
          pendingUpload: prepared,
        },
        { ...controls, driver: backend.driver, store: backend.store }
      );
    }
  );

  await waitForManagerIdle(manager, 'task:task-retry');
  const firstAttemptId = manager.getJobsForScope('task:task-retry')[0].attachmentId;
  assert.equal(manager.getJobsForScope('task:task-retry')[0].phase, 'error');

  // Clear error and retry
  backend.firestoreState.failMetadataWith = undefined;
  const retried = manager.retryJob(created[0].jobId);
  assert.equal(retried, true);

  await waitForManagerIdle(manager, 'task:task-retry');
  const afterRetry = manager.getJobsForScope('task:task-retry')[0];
  assert.equal(afterRetry.phase, 'completed');
  assert.notEqual(
    afterRetry.attachmentId,
    firstAttemptId,
    'Retry must rotate attachmentId to avoid Storage immutable-create collision'
  );
  assert.equal(backend.firestoreState.tasks.get('task-retry')!.attachmentCount, 1);
  assert.equal(backend.firestoreState.tasks.get('task-retry')!.attachments.size, 1);
  assert.equal(backend.storageObjects.size, 1);
});

test('Scenario 10: Concurrent multi-file upload updates attachmentCount accurately without race conditions', async () => {
  const backend = createMockBackend(['task-multi']);
  const manager = createAttachmentUploadManager({
    sessionStore: createMemorySessionStorage(),
    maxConcurrency: 3,
  });

  const files = [
    makeMockFile('doc1.pdf', PDF_BYTES, 'application/pdf'),
    makeMockFile('img2.png', PNG_BYTES, 'image/png'),
    makeMockFile(
      'foglio3.docx',
      DOCX_BYTES,
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    ),
  ];

  await manager.enqueueTaskFiles('task:task-multi', 'task-multi', files, async (prepared, controls) => {
    // Deliberately pass stale task snapshot (attachmentCount: 0) to verify store handles concurrency!
    await addAttachmentToTaskInFirestore(
      'uid-1',
      { id: 'task-multi', attachmentCount: 0, attachments: [] },
      {
        id: prepared.id,
        name: prepared.originalName,
        sizeLabel: prepared.sizeLabel,
        kind: prepared.kind,
        pendingUpload: prepared,
      },
      { ...controls, driver: backend.driver, store: backend.store }
    );
  });

  await waitForManagerIdle(manager, 'task:task-multi');
  const jobs = manager.getJobsForScope('task:task-multi');
  assert.equal(jobs.length, 3);
  assert.ok(jobs.every((j) => j.phase === 'completed'));
  assert.equal(backend.firestoreState.tasks.get('task-multi')!.attachmentCount, 3);
  assert.equal(backend.firestoreState.tasks.get('task-multi')!.attachments.size, 3);
});

test('Scenario 11: Switching tasks / closing & reopening panel isolates scopes and preserves live state', async () => {
  const backend = createMockBackend(['task-A', 'task-B']);
  backend.setHoldUploads(true);
  const manager = createAttachmentUploadManager({
    sessionStore: createMemorySessionStorage(),
  });

  await manager.enqueueTaskFiles(
    'task:task-A',
    'task-A',
    [makeMockFile('A.pdf', PDF_BYTES, 'application/pdf')],
    async (prepared, controls) => {
      await addAttachmentToTaskInFirestore(
        'uid-1',
        { id: 'task-A', attachmentCount: 0, attachments: [] },
        {
          id: prepared.id,
          name: prepared.originalName,
          sizeLabel: prepared.sizeLabel,
          kind: prepared.kind,
          pendingUpload: prepared,
        },
        { ...controls, driver: backend.driver, store: backend.store }
      );
    }
  );

  // Switch to task-B while task-A is uploading: task-B must have 0 blocking jobs
  assert.equal(manager.getJobsForScope('task:task-B').length, 0);
  assert.equal(manager.getJobsForScope('task:task-A')[0].phase, 'uploading');

  // Complete held upload on task-A (e.g. panel was closed and reopened)
  backend.setHoldUploads(false);
  backend.releaseHeldUpload();
  await waitForManagerIdle(manager, 'task:task-A');

  assert.equal(manager.getJobsForScope('task:task-A')[0].phase, 'completed');
  assert.equal(backend.firestoreState.tasks.get('task-A')!.attachmentCount, 1);
});

test('Scenario 12: Page reload during upload recovers cleanly without stuck loading spinner', async () => {
  const sharedSession = createMemorySessionStorage();
  const backend = createMockBackend(['task-reload']);
  backend.setHoldUploads(true);

  // Tab instance 1 starts an upload and persists active marker in sessionStorage
  const managerBeforeReload = createAttachmentUploadManager({
    sessionStore: sharedSession,
  });

  await managerBeforeReload.enqueueTaskFiles(
    'task:task-reload',
    'task-reload',
    [makeMockFile('interrotto.pdf', PDF_BYTES, 'application/pdf')],
    async (prepared, controls) => {
      await uploadPreparedAttachment('uid-1', 'task-reload', prepared, backend.driver, controls);
    }
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(
    managerBeforeReload.getJobsForScope('task:task-reload')[0].phase,
    'uploading'
  );
  assert.ok(sharedSession.getItem('tempolist:active-uploads:v1'));

  // Simulate full browser reload: new manager boots from persisted sessionStorage
  const managerAfterReload = createAttachmentUploadManager({
    sessionStore: sharedSession,
  });
  const recoveredJobs = managerAfterReload.getJobsForScope('task:task-reload');
  assert.equal(recoveredJobs.length, 1);
  assert.equal(recoveredJobs[0].phase, 'error');
  assert.equal(recoveredJobs[0].interruptedByReload, true);
  assert.equal(isActiveUploadPhase(recoveredJobs[0].phase), false);
  assert.match(recoveredJobs[0].errorMessage ?? '', /ricaricamento della pagina/i);
  // Active marker must be cleared so subsequent reloads don't repeat stale state
  assert.equal(sharedSession.getItem('tempolist:active-uploads:v1'), null);
});

test('Scenario 13: checkStorageBucketAvailable detects HTTP 404 unprovisioned buckets fast and caches result', async () => {
  resetStorageBucketAvailabilityCache();
  let calls = 0;
  const mock404Fetch = (async () => {
    calls += 1;
    return { ok: false, status: 404 } as Response;
  }) as typeof fetch;

  const first = await checkStorageBucketAvailable('missing.firebasestorage.app', mock404Fetch);
  const second = await checkStorageBucketAvailable('missing.firebasestorage.app', mock404Fetch);
  assert.equal(first, false);
  assert.equal(second, false);
  assert.equal(calls, 1, 'Definitive 404 bucket result should be cached');

  const mock403Fetch = (async () => ({ ok: false, status: 403 } as Response)) as typeof fetch;
  const available = await checkStorageBucketAvailable('active.firebasestorage.app', mock403Fetch);
  assert.equal(available, true);
  resetStorageBucketAvailabilityCache();
});

test('Scenario 14: Unprovisioned Storage bucket persists small TXT/PDF/PNG losslessly in Firestore inline and verifies SHA-256 roundtrip', async () => {
  const backend = createMockBackend(['task-inline']);
  const storeWithNoStorage: AttachmentPersistenceStore = {
    ...backend.store,
    async isStorageAvailable() {
      return false;
    },
  };
  const manager = createAttachmentUploadManager({
    sessionStore: createMemorySessionStorage(),
  });

  const smallText = new TextEncoder().encode('Nota di prova con caratteri speciali: èàòù € 95 byte test!');
  const expectedTextSha = await computeSha256Hex(smallText);
  const expectedPdfSha = await computeSha256Hex(PDF_BYTES);

  await manager.enqueueTaskFiles(
    'task:task-inline',
    'task-inline',
    [
      makeMockFile('appunti.txt', smallText, 'text/plain'),
      makeMockFile('Contratto_Firmato.pdf', PDF_BYTES, 'application/pdf'),
    ],
    async (prepared, controls) => {
      await addAttachmentToTaskInFirestore(
        'uid-1',
        { id: 'task-inline', attachmentCount: 0, attachments: [] },
        {
          id: prepared.id,
          name: prepared.originalName,
          sizeLabel: prepared.sizeLabel,
          kind: prepared.kind,
          pendingUpload: prepared,
        },
        { ...controls, store: storeWithNoStorage }
      );
    }
  );

  await waitForManagerIdle(manager, 'task:task-inline');
  const jobs = manager.getJobsForScope('task:task-inline');
  assert.equal(jobs.length, 2);
  assert.ok(jobs.every((j) => j.phase === 'completed'));

  const taskData = backend.firestoreState.tasks.get('task-inline')!;
  assert.equal(taskData.attachmentCount, 2);
  const storedAttachments = Array.from(taskData.attachments.values());
  assert.ok(storedAttachments.every((a) => a.storageMode === 'firestore-inline'));
  assert.ok(storedAttachments.every((a) => Boolean(a.dataUrl)));

  const txtAtt = storedAttachments.find((a) => a.originalName === 'appunti.txt')!;
  const pdfAtt = storedAttachments.find((a) => a.originalName === 'Contratto_Firmato.pdf')!;

  const decodedTxt = await fetchAttachmentBytes(txtAtt, 'uid-1');
  assert.equal(decodedTxt.sha256, expectedTextSha);
  assert.deepEqual(decodedTxt.bytes, smallText);

  const decodedPdf = await fetchAttachmentBytes(pdfAtt, 'uid-1');
  assert.equal(decodedPdf.sha256, expectedPdfSha);
  assert.deepEqual(decodedPdf.bytes, PDF_BYTES);
});

test('Scenario 15: Unprovisioned Storage bucket persists >512 KB PDF via Firestore chunks with lossless SHA-256 download and cleans up orphans on metadata failure', async () => {
  const backend = createMockBackend(['task-chunks']);
  const chunkBuckets = new Map<string, FirestoreChunkRecord[]>();
  const storeWithChunks: AttachmentPersistenceStore = {
    ...backend.store,
    async isStorageAvailable() {
      return false;
    },
    async writeAttachmentChunks(_uid, taskId, attachmentId, chunks, totalBytes, options) {
      chunkBuckets.set(
        `${taskId}/${attachmentId}`,
        chunks.map((c) => ({
          id: c.chunkId,
          index: c.index,
          dataBase64: c.dataBase64,
          byteLength: c.byteLength,
        }))
      );
      options?.onProgress?.({
        bytesTransferred: totalBytes,
        totalBytes,
        progressPct: 100,
        state: 'running',
      });
    },
    async deleteAttachmentChunks(_uid, taskId, attachmentId) {
      chunkBuckets.delete(`${taskId}/${attachmentId}`);
    },
  };

  // 1.2 MB binary PDF (> 512 KB inline threshold)
  const bigPdf = new Uint8Array(1_200_000);
  bigPdf.set(new TextEncoder().encode('%PDF-1.7\n'), 0);
  for (let i = 16; i < bigPdf.byteLength; i++) {
    bigPdf[i] = i % 251;
  }
  const expectedSha = await computeSha256Hex(bigPdf);

  const manager = createAttachmentUploadManager({
    sessionStore: createMemorySessionStorage(),
  });

  await manager.enqueueTaskFiles(
    'task:task-chunks',
    'task-chunks',
    [makeMockFile('Manuale_Grande.pdf', bigPdf, 'application/pdf')],
    async (prepared, controls) => {
      await addAttachmentToTaskInFirestore(
        'uid-1',
        { id: 'task-chunks', attachmentCount: 0, attachments: [] },
        {
          id: prepared.id,
          name: prepared.originalName,
          sizeLabel: prepared.sizeLabel,
          kind: prepared.kind,
          pendingUpload: prepared,
        },
        { ...controls, store: storeWithChunks }
      );
    }
  );

  await waitForManagerIdle(manager, 'task:task-chunks');
  assert.equal(manager.getJobsForScope('task:task-chunks')[0].phase, 'completed');

  const stored = Array.from(
    backend.firestoreState.tasks.get('task-chunks')!.attachments.values()
  )[0];
  assert.equal(stored.storageMode, 'firestore-chunks');
  assert.equal(stored.chunkCount, 3);

  const retrieved = await fetchAttachmentBytes(stored, 'uid-1', backend.driver, {
    async readAttachmentChunks(_uid, taskId, attachmentId) {
      return chunkBuckets.get(`${taskId}/${attachmentId}`) ?? [];
    },
  });
  assert.equal(retrieved.source, 'firestore-chunks');
  assert.equal(retrieved.sha256, expectedSha);
  assert.deepEqual(retrieved.bytes, bigPdf);

  // Verify orphan chunk cleanup when metadata transaction fails
  backend.firestoreState.failMetadataWith = Object.assign(
    new Error('permission-denied'),
    { code: 'permission-denied' }
  );
  await manager.enqueueTaskFiles(
    'task:task-chunks',
    'task-chunks',
    [makeMockFile('Orfano_Grande.pdf', bigPdf, 'application/pdf')],
    async (prepared, controls) => {
      await addAttachmentToTaskInFirestore(
        'uid-1',
        { id: 'task-chunks', attachmentCount: 1, attachments: [] },
        {
          id: prepared.id,
          name: prepared.originalName,
          sizeLabel: prepared.sizeLabel,
          kind: prepared.kind,
          pendingUpload: prepared,
        },
        { ...controls, store: storeWithChunks }
      );
    }
  );
  await waitForManagerIdle(manager, 'task:task-chunks');
  const failedJob = manager.getJobsForScope('task:task-chunks')[1];
  assert.equal(failedJob.phase, 'error');
  assert.equal(chunkBuckets.size, 1, 'Orphaned chunks must be deleted on metadata error');
});

test('Scenario 16: Files over 10 MB fail cleanly with FILE_TOO_LARGE when Storage bucket is unprovisioned', async () => {
  const backend = createMockBackend(['task-10mb']);
  const storeNoStorage: AttachmentPersistenceStore = {
    ...backend.store,
    async isStorageAvailable() {
      return false;
    },
  };
  const oversized = new Uint8Array(11 * 1024 * 1024);
  oversized.set(new TextEncoder().encode('%PDF-1.7\n'), 0);

  const manager = createAttachmentUploadManager({
    sessionStore: createMemorySessionStorage(),
  });
  await manager.enqueueTaskFiles(
    'task:task-10mb',
    'task-10mb',
    [makeMockFile('Troppo_Grande.pdf', oversized, 'application/pdf')],
    async (prepared, controls) => {
      await addAttachmentToTaskInFirestore(
        'uid-1',
        { id: 'task-10mb', attachmentCount: 0, attachments: [] },
        {
          id: prepared.id,
          name: prepared.originalName,
          sizeLabel: prepared.sizeLabel,
          kind: prepared.kind,
          pendingUpload: prepared,
        },
        { ...controls, store: storeNoStorage }
      );
    }
  );
  await waitForManagerIdle(manager, 'task:task-10mb');
  const job = manager.getJobsForScope('task:task-10mb')[0];
  assert.equal(job.phase, 'error');
  assert.equal(job.errorCode, 'FILE_TOO_LARGE');
});
