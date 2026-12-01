import React from 'react';
import { Attachment, AttachmentKind, PreparedAttachment } from '../types';
import {
  AttachmentError,
  AttachmentErrorCode,
  inferMimeTypeFromFilename,
  logAttachmentEvent,
} from '../utils/attachmentUtils';
import { formatFileSize } from '../utils/taskHelpers';
import {
  makeAttachmentId,
  prepareAttachmentFile,
  UploadControlOptions,
  UploadProgressInfo,
} from './attachmentService';

export type UploadPhase =
  | 'queued'
  | 'uploading'
  | 'saving_metadata'
  | 'completed'
  | 'error'
  | 'canceled';

export interface UploadJob {
  jobId: string;
  scopeKey: string;
  taskId?: string;
  attachmentId: string;
  filename: string;
  sizeBytes: number;
  sizeLabel: string;
  kind: AttachmentKind;
  phase: UploadPhase;
  progressPct: number | null;
  bytesTransferred: number;
  totalBytes: number;
  errorMessage: string | null;
  errorCode: AttachmentErrorCode | null;
  canRetry: boolean;
  interruptedByReload?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface PersistedActiveUploadMarker {
  jobId: string;
  scopeKey: string;
  taskId?: string;
  attachmentId: string;
  filename: string;
  sizeBytes: number;
  sizeLabel: string;
  kind: AttachmentKind;
}

export interface SessionStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type TaskAttachmentUploadExecutor = (
  prepared: PreparedAttachment,
  controls: UploadControlOptions & {
    onPhaseChange: (phase: 'uploading' | 'saving_metadata') => void;
  }
) => Promise<void>;

interface InternalJobRecord {
  job: UploadJob;
  prepared?: PreparedAttachment;
  executor?: TaskAttachmentUploadExecutor;
  abortController?: AbortController;
  cancelHandle?: () => void;
  externalCancel?: () => void;
}

const ACTIVE_UPLOADS_STORAGE_KEY = 'tempolist:active-uploads:v1';

export function isActiveUploadPhase(phase: UploadPhase): boolean {
  return phase === 'queued' || phase === 'uploading' || phase === 'saving_metadata';
}

export function formatUploadPhaseText(job: UploadJob): string {
  switch (job.phase) {
    case 'queued':
      return 'In attesa di caricamento...';
    case 'uploading':
      return job.progressPct !== null
        ? `Caricamento allegato... ${job.progressPct}%`
        : 'Caricamento allegato...';
    case 'saving_metadata':
      return 'Salvataggio informazioni...';
    case 'completed':
      return 'Allegato caricato correttamente.';
    case 'canceled':
      return 'Caricamento annullato.';
    case 'error':
      return job.errorMessage || 'Errore durante il caricamento dell’allegato.';
  }
}

function getDefaultSessionStorage(): SessionStorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      return window.sessionStorage;
    }
  } catch {
    // Restricted storage environment
  }
  return null;
}

function inferKindFromFilename(name: string): AttachmentKind {
  const mime = inferMimeTypeFromFilename(name);
  if (mime === 'application/pdf') return 'pdf';
  if (mime.startsWith('image/')) return 'image';
  if (
    mime === 'text/csv' ||
    mime.includes('spreadsheet') ||
    mime.includes('ms-excel')
  ) {
    return 'sheet';
  }
  return 'doc';
}

function makeJobId(): string {
  const rand =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 8);
  return `job-${Date.now()}-${rand}`;
}

export interface AttachmentUploadManagerOptions {
  sessionStore?: SessionStorageLike | null;
  maxConcurrency?: number;
}

export function createAttachmentUploadManager(
  options?: AttachmentUploadManagerOptions
) {
  const sessionStore =
    options?.sessionStore !== undefined
      ? options.sessionStore
      : getDefaultSessionStorage();
  const maxConcurrency = Math.max(1, options?.maxConcurrency ?? 2);

  const records = new Map<string, InternalJobRecord>();
  const pendingQueue: string[] = [];
  let runningCount = 0;
  let cachedSnapshot: UploadJob[] = [];
  const listeners = new Set<() => void>();

  const persistActiveMarkers = () => {
    if (!sessionStore) return;
    try {
      const activeMarkers: PersistedActiveUploadMarker[] = [];
      for (const rec of records.values()) {
        if (isActiveUploadPhase(rec.job.phase)) {
          activeMarkers.push({
            jobId: rec.job.jobId,
            scopeKey: rec.job.scopeKey,
            taskId: rec.job.taskId,
            attachmentId: rec.job.attachmentId,
            filename: rec.job.filename,
            sizeBytes: rec.job.sizeBytes,
            sizeLabel: rec.job.sizeLabel,
            kind: rec.job.kind,
          });
        }
      }
      if (activeMarkers.length === 0) {
        sessionStore.removeItem(ACTIVE_UPLOADS_STORAGE_KEY);
      } else {
        sessionStore.setItem(
          ACTIVE_UPLOADS_STORAGE_KEY,
          JSON.stringify(activeMarkers)
        );
      }
    } catch {
      // Never throw on sessionStorage quota/restrictions
    }
  };

  const rebuildSnapshotAndNotify = () => {
    cachedSnapshot = Array.from(records.values())
      .map((r) => r.job)
      .sort((a, b) => a.createdAt - b.createdAt);
    persistActiveMarkers();
    listeners.forEach((listener) => {
      try {
        listener();
      } catch {
        // Isolate subscriber errors
      }
    });
  };

  // Recover cleanly from any interrupted uploads across page reload
  const hydrateInterruptedFromSession = () => {
    if (!sessionStore) return;
    try {
      const raw = sessionStore.getItem(ACTIVE_UPLOADS_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const now = Date.now();
        for (const item of parsed) {
          if (
            item &&
            typeof item.jobId === 'string' &&
            typeof item.scopeKey === 'string' &&
            typeof item.filename === 'string'
          ) {
            records.set(item.jobId, {
              job: {
                jobId: item.jobId,
                scopeKey: item.scopeKey,
                taskId: typeof item.taskId === 'string' ? item.taskId : undefined,
                attachmentId:
                  typeof item.attachmentId === 'string'
                    ? item.attachmentId
                    : makeAttachmentId(),
                filename: item.filename,
                sizeBytes:
                  typeof item.sizeBytes === 'number' ? item.sizeBytes : 0,
                sizeLabel:
                  typeof item.sizeLabel === 'string' ? item.sizeLabel : '0 KB',
                kind:
                  item.kind === 'pdf' ||
                  item.kind === 'sheet' ||
                  item.kind === 'image' ||
                  item.kind === 'doc'
                    ? item.kind
                    : 'doc',
                phase: 'error',
                progressPct: null,
                bytesTransferred: 0,
                totalBytes:
                  typeof item.sizeBytes === 'number' ? item.sizeBytes : 0,
                errorMessage:
                  'Caricamento interrotto dal ricaricamento della pagina. Seleziona di nuovo il file per riprovare.',
                errorCode: 'NETWORK_ERROR',
                canRetry: false,
                interruptedByReload: true,
                createdAt: now,
                updatedAt: now,
              },
            });
          }
        }
      }
      sessionStore.removeItem(ACTIVE_UPLOADS_STORAGE_KEY);
      if (records.size > 0) {
        rebuildSnapshotAndNotify();
      }
    } catch {
      sessionStore.removeItem(ACTIVE_UPLOADS_STORAGE_KEY);
    }
  };

  hydrateInterruptedFromSession();

  const updateJob = (jobId: string, patch: Partial<UploadJob>) => {
    const rec = records.get(jobId);
    if (!rec) return;
    rec.job = {
      ...rec.job,
      ...patch,
      updatedAt: Date.now(),
    };
    rebuildSnapshotAndNotify();
  };

  const pumpQueue = () => {
    while (runningCount < maxConcurrency && pendingQueue.length > 0) {
      const nextJobId = pendingQueue.shift();
      if (!nextJobId) break;
      const rec = records.get(nextJobId);
      if (!rec || rec.job.phase !== 'queued' || !rec.prepared || !rec.executor) {
        continue;
      }
      void executeJob(nextJobId);
    }
  };

  const executeJob = async (jobId: string) => {
    const rec = records.get(jobId);
    if (!rec || !rec.prepared || !rec.executor) return;
    if (rec.job.phase === 'canceled') return;

    const controller = new AbortController();
    rec.abortController = controller;
    rec.cancelHandle = undefined;
    runningCount += 1;

    updateJob(jobId, {
      phase: 'uploading',
      progressPct: 0,
      bytesTransferred: 0,
      totalBytes: rec.prepared.sizeBytes,
      errorMessage: null,
      errorCode: null,
      interruptedByReload: false,
    });

    try {
      await rec.executor(rec.prepared, {
        signal: controller.signal,
        onCancelHandle: (cancelFn) => {
          rec.cancelHandle = cancelFn;
        },
        onProgress: (info: UploadProgressInfo) => {
          const current = records.get(jobId);
          if (!current || current.job.phase === 'canceled') return;
          updateJob(jobId, {
            phase: 'uploading',
            bytesTransferred: info.bytesTransferred,
            totalBytes: info.totalBytes,
            progressPct: info.progressPct,
          });
        },
        onPhaseChange: (phase) => {
          const current = records.get(jobId);
          if (!current || current.job.phase === 'canceled') return;
          updateJob(jobId, {
            phase,
            progressPct: phase === 'saving_metadata' ? 100 : current.job.progressPct,
          });
        },
      });

      const currentAfter = records.get(jobId);
      if (!currentAfter || currentAfter.job.phase === 'canceled' || controller.signal.aborted) {
        updateJob(jobId, {
          phase: 'canceled',
          errorCode: 'CANCELED',
          errorMessage: 'Caricamento annullato.',
        });
        return;
      }

      updateJob(jobId, {
        phase: 'completed',
        progressPct: 100,
        bytesTransferred: rec.prepared.sizeBytes,
        totalBytes: rec.prepared.sizeBytes,
        errorMessage: null,
        errorCode: null,
        canRetry: false,
      });
    } catch (err) {
      const currentAfter = records.get(jobId);
      const isCanceled =
        currentAfter?.job.phase === 'canceled' ||
        controller.signal.aborted ||
        (err instanceof AttachmentError && err.code === 'CANCELED');

      if (isCanceled) {
        updateJob(jobId, {
          phase: 'canceled',
          errorCode: 'CANCELED',
          errorMessage: 'Caricamento annullato.',
          canRetry: Boolean(rec.prepared && rec.executor),
        });
      } else {
        const mappedCode: AttachmentErrorCode =
          err instanceof AttachmentError ? err.code : 'STORAGE_UNAVAILABLE';
        const message =
          err instanceof Error
            ? err.message
            : 'Errore imprevisto durante il caricamento dell’allegato.';
        const retryable =
          Boolean(rec.prepared && rec.executor) &&
          mappedCode !== 'EMPTY_FILE' &&
          mappedCode !== 'FILE_TOO_LARGE' &&
          mappedCode !== 'FILENAME_UNSAFE' &&
          mappedCode !== 'UNSUPPORTED_FORMAT' &&
          mappedCode !== 'MIME_MISMATCH' &&
          mappedCode !== 'TOO_MANY_ATTACHMENTS';

        updateJob(jobId, {
          phase: 'error',
          errorCode: mappedCode,
          errorMessage: message,
          canRetry: retryable,
        });
      }
    } finally {
      runningCount = Math.max(0, runningCount - 1);
      rec.abortController = undefined;
      rec.cancelHandle = undefined;
      pumpQueue();
    }
  };

  async function enqueueTaskFiles(
    scopeKey: string,
    taskId: string | undefined,
    files: Array<Pick<File, 'name' | 'size' | 'type' | 'arrayBuffer'>>,
    executor: TaskAttachmentUploadExecutor
  ): Promise<UploadJob[]> {
    const createdJobs: UploadJob[] = [];

    for (const file of files) {
      // Prevent accidental double upload of the exact same active file in the same scope
      const duplicateActive = Array.from(records.values()).find(
        (r) =>
          r.job.scopeKey === scopeKey &&
          isActiveUploadPhase(r.job.phase) &&
          r.job.filename === file.name &&
          r.job.sizeBytes === file.size
      );
      if (duplicateActive) {
        createdJobs.push(duplicateActive.job);
        continue;
      }

      const jobId = makeJobId();
      const now = Date.now();
      let prepared: PreparedAttachment;
      try {
        prepared = await prepareAttachmentFile(file);
      } catch (err) {
        const attErr =
          err instanceof AttachmentError
            ? err
            : new AttachmentError(
                'CORRUPTED_INTEGRITY',
                err instanceof Error
                  ? err.message
                  : `Impossibile preparare "${file.name}".`
              );
        const failedJob: UploadJob = {
          jobId,
          scopeKey,
          taskId,
          attachmentId: makeAttachmentId(),
          filename: file.name || 'allegato',
          sizeBytes: file.size || 0,
          sizeLabel: formatFileSize(file.size || 0),
          kind: inferKindFromFilename(file.name || 'allegato'),
          phase: 'error',
          progressPct: null,
          bytesTransferred: 0,
          totalBytes: file.size || 0,
          errorMessage: attErr.message,
          errorCode: attErr.code,
          canRetry: false,
          createdAt: now,
          updatedAt: now,
        };
        records.set(jobId, { job: failedJob });
        rebuildSnapshotAndNotify();
        createdJobs.push(failedJob);
        continue;
      }

      const queuedJob: UploadJob = {
        jobId,
        scopeKey,
        taskId,
        attachmentId: prepared.id,
        filename: prepared.originalName,
        sizeBytes: prepared.sizeBytes,
        sizeLabel: prepared.sizeLabel,
        kind: prepared.kind,
        phase: 'queued',
        progressPct: 0,
        bytesTransferred: 0,
        totalBytes: prepared.sizeBytes,
        errorMessage: null,
        errorCode: null,
        canRetry: true,
        createdAt: now,
        updatedAt: now,
      };
      records.set(jobId, {
        job: queuedJob,
        prepared,
        executor,
      });
      pendingQueue.push(jobId);
      createdJobs.push(queuedJob);
    }

    rebuildSnapshotAndNotify();
    pumpQueue();
    return createdJobs;
  }

  /**
   * Registers an externally orchestrated multi-attachment flow (e.g. createTaskWithAttachments)
   * so QuickAdd modals and inline bars share the exact same upload state machine and UI.
   */
  function beginExternalUploadBatch(
    scopeKey: string,
    attachments: Attachment[],
    onCancelBatch: () => void
  ): {
    jobIdsByAttachmentId: Map<string, string>;
    setPhase: (
      attachmentId: string,
      phase: UploadPhase,
      error?: AttachmentError
    ) => void;
    setProgress: (attachmentId: string, progress: UploadProgressInfo) => void;
    finalizeUnsettledAsError: (err: unknown) => void;
    clearBatchJobs: () => void;
  } {
    // Clear any prior terminal jobs in this transient modal/inline scope
    for (const [id, rec] of records.entries()) {
      if (rec.job.scopeKey === scopeKey && !isActiveUploadPhase(rec.job.phase)) {
        records.delete(id);
      }
    }

    const jobIdsByAttachmentId = new Map<string, string>();
    const now = Date.now();
    attachments.forEach((att, idx) => {
      if (!att.pendingUpload) return;
      const jobId = makeJobId();
      jobIdsByAttachmentId.set(att.id, jobId);
      records.set(jobId, {
        job: {
          jobId,
          scopeKey,
          attachmentId: att.id,
          filename: att.originalName ?? att.name,
          sizeBytes: att.sizeBytes ?? att.pendingUpload.sizeBytes,
          sizeLabel: att.sizeLabel,
          kind: att.kind,
          phase: 'queued',
          progressPct: 0,
          bytesTransferred: 0,
          totalBytes: att.sizeBytes ?? att.pendingUpload.sizeBytes,
          errorMessage: null,
          errorCode: null,
          canRetry: false,
          createdAt: now + idx,
          updatedAt: now + idx,
        },
        externalCancel: onCancelBatch,
      });
    });

    rebuildSnapshotAndNotify();

    return {
      jobIdsByAttachmentId,
      setPhase(attachmentId, phase, error) {
        const jobId = jobIdsByAttachmentId.get(attachmentId);
        if (!jobId) return;
        const rec = records.get(jobId);
        if (!rec || rec.job.phase === 'canceled') return;
        updateJob(jobId, {
          phase,
          progressPct:
            phase === 'completed' || phase === 'saving_metadata'
              ? 100
              : rec.job.progressPct,
          errorCode: error ? error.code : phase === 'canceled' ? 'CANCELED' : null,
          errorMessage: error
            ? error.message
            : phase === 'canceled'
            ? 'Caricamento annullato.'
            : null,
        });
      },
      setProgress(attachmentId, progress) {
        const jobId = jobIdsByAttachmentId.get(attachmentId);
        if (!jobId) return;
        const rec = records.get(jobId);
        if (!rec || rec.job.phase === 'canceled') return;
        updateJob(jobId, {
          phase: 'uploading',
          bytesTransferred: progress.bytesTransferred,
          totalBytes: progress.totalBytes,
          progressPct: progress.progressPct,
        });
      },
      finalizeUnsettledAsError(err) {
        const mappedCode: AttachmentErrorCode =
          err instanceof AttachmentError ? err.code : 'STORAGE_UNAVAILABLE';
        const message =
          err instanceof Error
            ? err.message
            : 'Errore durante il caricamento degli allegati.';
        const isCancel = mappedCode === 'CANCELED';
        for (const jobId of jobIdsByAttachmentId.values()) {
          const rec = records.get(jobId);
          if (!rec) continue;
          if (isActiveUploadPhase(rec.job.phase)) {
            updateJob(jobId, {
              phase: isCancel ? 'canceled' : 'error',
              errorCode: mappedCode,
              errorMessage: isCancel ? 'Caricamento annullato.' : message,
            });
          }
        }
      },
      clearBatchJobs() {
        for (const jobId of jobIdsByAttachmentId.values()) {
          records.delete(jobId);
        }
        rebuildSnapshotAndNotify();
      },
    };
  }

  function cancelJob(jobId: string): boolean {
    const rec = records.get(jobId);
    if (!rec || !isActiveUploadPhase(rec.job.phase)) return false;

    const qIdx = pendingQueue.indexOf(jobId);
    if (qIdx !== -1) {
      pendingQueue.splice(qIdx, 1);
    }

    updateJob(jobId, {
      phase: 'canceled',
      errorCode: 'CANCELED',
      errorMessage: 'Caricamento annullato.',
      canRetry: Boolean(rec.prepared && rec.executor),
    });

    logAttachmentEvent({
      attachmentId: rec.job.attachmentId,
      operation: 'cancel',
      sizeBytes: rec.job.sizeBytes,
      outcome: 'blocked',
      errorCode: 'CANCELED',
      errorMessage: 'Caricamento annullato dall’utente.',
    });

    try {
      rec.abortController?.abort();
    } catch {
      // Ignore abort errors
    }
    try {
      rec.cancelHandle?.();
    } catch {
      // Ignore cancel handle errors
    }
    try {
      rec.externalCancel?.();
    } catch {
      // Ignore external cancel errors
    }

    return true;
  }

  function cancelScope(scopeKey: string): void {
    const ids = Array.from(records.values())
      .filter((r) => r.job.scopeKey === scopeKey && isActiveUploadPhase(r.job.phase))
      .map((r) => r.job.jobId);
    ids.forEach((id) => {
      cancelJob(id);
    });
  }

  function retryJob(jobId: string): boolean {
    const rec = records.get(jobId);
    if (!rec || !rec.prepared || !rec.executor) return false;
    if (isActiveUploadPhase(rec.job.phase) || rec.job.phase === 'completed') {
      return false;
    }

    // Rotate attachmentId on retry so Storage immutable create rules never collide with an orphaned blob
    const freshAttachmentId = makeAttachmentId();
    rec.prepared = {
      ...rec.prepared,
      id: freshAttachmentId,
    };

    updateJob(jobId, {
      attachmentId: freshAttachmentId,
      phase: 'queued',
      progressPct: 0,
      bytesTransferred: 0,
      totalBytes: rec.prepared.sizeBytes,
      errorMessage: null,
      errorCode: null,
      interruptedByReload: false,
    });

    if (!pendingQueue.includes(jobId)) {
      pendingQueue.push(jobId);
    }
    pumpQueue();
    return true;
  }

  function dismissJob(jobId: string): void {
    const rec = records.get(jobId);
    if (!rec) return;
    if (isActiveUploadPhase(rec.job.phase)) {
      cancelJob(jobId);
    }
    records.delete(jobId);
    rebuildSnapshotAndNotify();
  }

  function clearScope(scopeKey: string, includeActive = false): void {
    for (const [id, rec] of records.entries()) {
      if (rec.job.scopeKey !== scopeKey) continue;
      if (!includeActive && isActiveUploadPhase(rec.job.phase)) continue;
      if (includeActive && isActiveUploadPhase(rec.job.phase)) {
        cancelJob(id);
      }
      records.delete(id);
    }
    rebuildSnapshotAndNotify();
  }

  function getJobs(): UploadJob[] {
    return cachedSnapshot;
  }

  function getJobsForScope(scopeKey: string): UploadJob[] {
    return cachedSnapshot.filter((j) => j.scopeKey === scopeKey);
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  return {
    enqueueTaskFiles,
    beginExternalUploadBatch,
    cancelJob,
    cancelScope,
    retryJob,
    dismissJob,
    clearScope,
    getJobs,
    getJobsForScope,
    subscribe,
  };
}

export const attachmentUploadManager = createAttachmentUploadManager();

export function useUploadJobs(scopeKey: string | null): UploadJob[] {
  const allJobs = React.useSyncExternalStore(
    attachmentUploadManager.subscribe,
    attachmentUploadManager.getJobs,
    attachmentUploadManager.getJobs
  );

  return React.useMemo(() => {
    if (!scopeKey) return [];
    return allJobs.filter((j) => j.scopeKey === scopeKey);
  }, [allJobs, scopeKey]);
}
