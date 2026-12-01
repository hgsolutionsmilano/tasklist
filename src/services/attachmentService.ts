import {
  collection,
  getDocs,
  query,
  where,
} from 'firebase/firestore';
import {
  deleteObject,
  getBytes,
  getDownloadURL,
  getMetadata,
  ref,
  uploadBytesResumable,
  UploadTaskSnapshot,
} from 'firebase/storage';
import { auth, db, storage } from '../firebase';
import { Attachment, PreparedAttachment } from '../types';
import {
  AttachmentError,
  attachmentHasBinarySource,
  AttachmentPreviewStrategy,
  buildContentDispositionAttachment,
  computeSha256Hex,
  decodeBase64ToBytes,
  decodeLegacyPayloadToBytes,
  encodeBytesToBase64,
  extractFirebaseErrorCode,
  FIRESTORE_CHUNK_SIZE_BYTES,
  FIRESTORE_CHUNKS_MAX_BYTES,
  FIRESTORE_INLINE_MAX_BYTES,
  getPreviewStrategy,
  inferKindFromMimeAndName,
  inferMimeTypeFromFilename,
  logAttachmentEvent,
  mapFirestoreAttachmentError,
  reconcileRetrievedAttachmentFormat,
  validateAndSanitizeFilename,
  validateFileTypeAndBytes,
} from '../utils/attachmentUtils';
import { formatFileSize } from '../utils/taskHelpers';

export interface StorageObjectMetadata {
  size: number;
  contentType?: string;
  contentDisposition?: string;
  customMetadata?: Record<string, string>;
  downloadUrl?: string;
}

export interface UploadProgressInfo {
  bytesTransferred: number;
  totalBytes: number;
  /** Real percentage 0-100 when totalBytes > 0, or null when progress is indeterminate */
  progressPct: number | null;
  state: 'running' | 'paused';
}

export interface UploadControlOptions {
  onProgress?: (progress: UploadProgressInfo) => void;
  signal?: AbortSignal;
  onCancelHandle?: (cancel: () => void) => void;
}

export interface StorageDriver {
  uploadBytes(
    path: string,
    bytes: Uint8Array,
    metadata: {
      contentType: string;
      contentDisposition?: string;
      customMetadata?: Record<string, string>;
    },
    options?: UploadControlOptions
  ): Promise<StorageObjectMetadata>;
  getBytes(path: string): Promise<Uint8Array>;
  getMetadata(path: string): Promise<StorageObjectMetadata>;
  getDownloadUrl?(path: string): Promise<string>;
  deleteObject(path: string): Promise<void>;
}

const VALID_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

const storageBucketAvailabilityCache = new Map<string, boolean>();

export function resetStorageBucketAvailabilityCache(): void {
  storageBucketAvailabilityCache.clear();
}

/**
 * Probes whether the configured Firebase Storage bucket actually exists (returns HTTP != 404).
 * Caches definite results (404 -> false, 200/401/403 -> true) for the session to avoid
 * waiting 25 seconds for uploadBytesResumable retry exhaustion on unprovisioned projects.
 */
export async function checkStorageBucketAvailable(
  bucketName: string | undefined = storage.app.options.storageBucket,
  fetchFn: typeof fetch | undefined = typeof globalThis.fetch === 'function'
    ? globalThis.fetch.bind(globalThis)
    : undefined
): Promise<boolean> {
  if (!bucketName) return false;
  const cached = storageBucketAvailabilityCache.get(bucketName);
  if (cached !== undefined) {
    return cached;
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new AttachmentError(
      'NETWORK_ERROR',
      'Connessione Internet assente: impossibile verificare lo stato dell’archivio allegati.'
    );
  }
  if (!fetchFn) {
    return true;
  }

  const controller =
    typeof AbortController !== 'undefined' ? new AbortController() : undefined;
  const timer =
    controller && typeof globalThis.setTimeout === 'function'
      ? globalThis.setTimeout(() => controller.abort(), 4500)
      : undefined;

  try {
    const endpoint = `https://firebasestorage.googleapis.com/v0/b/${encodeURIComponent(
      bucketName
    )}/o?maxResults=1`;
    const response = await fetchFn(endpoint, {
      method: 'GET',
      signal: controller?.signal,
    });
    if (response.status === 404) {
      storageBucketAvailabilityCache.set(bucketName, false);
      return false;
    }
    if (response.ok || response.status === 401 || response.status === 403) {
      storageBucketAvailabilityCache.set(bucketName, true);
      return true;
    }
    return true;
  } catch {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw new AttachmentError(
        'NETWORK_ERROR',
        'Connessione Internet assente: impossibile caricare l’allegato.'
      );
    }
    return true;
  } finally {
    if (timer !== undefined) {
      globalThis.clearTimeout(timer);
    }
  }
}

export interface FirestoreChunkRecord {
  id: string;
  index: number;
  dataBase64: string;
  byteLength: number;
}

export interface FirestoreBinaryStore {
  readAttachmentChunks(
    uid: string,
    taskId: string,
    attachmentId: string
  ): Promise<FirestoreChunkRecord[]>;
}

export const defaultFirestoreBinaryStore: FirestoreBinaryStore = {
  async readAttachmentChunks(uid, taskId, attachmentId) {
    const snap = await getDocs(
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
    return snap.docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        index: Number(data.index ?? 0),
        dataBase64: String(data.dataBase64 ?? ''),
        byteLength: Number(data.byteLength ?? 0),
      };
    });
  },
};

export function buildFirestoreInlineAttachment(
  uid: string,
  taskId: string,
  prepared: PreparedAttachment
): Attachment {
  if (prepared.bytes.byteLength > FIRESTORE_INLINE_MAX_BYTES) {
    throw new AttachmentError(
      'FILE_TOO_LARGE',
      'File troppo grande per l’archiviazione inline su Firestore.'
    );
  }
  const base64 = encodeBytesToBase64(prepared.bytes);
  const dataUrl = `data:${prepared.mimeType};base64,${base64}`;
  return {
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
    storageMode: 'firestore-inline',
    sha256: prepared.sha256,
    dataUrl,
    uploadedAt: new Date().toISOString(),
  };
}

export function splitBytesForFirestoreChunks(
  bytes: Uint8Array
): Array<{ chunkId: string; index: number; dataBase64: string; byteLength: number }> {
  if (bytes.byteLength === 0) {
    throw new AttachmentError('EMPTY_FILE', 'Il file selezionato è vuoto.');
  }
  if (bytes.byteLength > FIRESTORE_CHUNKS_MAX_BYTES) {
    throw new AttachmentError(
      'FILE_TOO_LARGE',
      'Firebase Storage non è attivo su questo progetto: gli allegati salvati su Firestore supportano fino a 10 MB per file.'
    );
  }

  const chunks: Array<{
    chunkId: string;
    index: number;
    dataBase64: string;
    byteLength: number;
  }> = [];
  let index = 0;
  for (let offset = 0; offset < bytes.byteLength; offset += FIRESTORE_CHUNK_SIZE_BYTES) {
    const slice = bytes.subarray(
      offset,
      Math.min(offset + FIRESTORE_CHUNK_SIZE_BYTES, bytes.byteLength)
    );
    chunks.push({
      chunkId: `chunk_${String(index).padStart(4, '0')}`,
      index,
      dataBase64: encodeBytesToBase64(slice),
      byteLength: slice.byteLength,
    });
    index += 1;
  }
  return chunks;
}

export function makeAttachmentId(): string {
  const rand =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : Math.random().toString(36).slice(2, 10);
  return `att-${Date.now()}-${rand}`.slice(0, 128);
}

export function buildStorageObjectPath(
  uid: string,
  taskId: string,
  attachmentId: string,
  storageName: string
): string {
  if (!VALID_ID_REGEX.test(uid) || !VALID_ID_REGEX.test(taskId) || !VALID_ID_REGEX.test(attachmentId)) {
    throw new AttachmentError(
      'UNAUTHORIZED',
      'Identificativi non validi per l’archiviazione sicura dell’allegato.'
    );
  }
  if (!storageName || storageName.includes('/') || storageName.includes('..')) {
    throw new AttachmentError(
      'FILENAME_UNSAFE',
      'Nome di archiviazione non valido.'
    );
  }
  return `users/${uid}/tasks/${taskId}/attachments/${attachmentId}/${storageName}`;
}

export const firebaseStorageDriver: StorageDriver = {
  uploadBytes(path, bytes, metadata, options) {
    if (options?.signal?.aborted) {
      return Promise.reject(
        new AttachmentError('CANCELED', 'Caricamento allegato annullato.')
      );
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return Promise.reject(
        new AttachmentError(
          'NETWORK_ERROR',
          'Connessione Internet assente: impossibile caricare l’allegato.'
        )
      );
    }

    const storageRef = ref(storage, path);
    const uploadTask = uploadBytesResumable(storageRef, bytes, {
      contentType: metadata.contentType,
      ...(metadata.contentDisposition
        ? { contentDisposition: metadata.contentDisposition }
        : {}),
      customMetadata: metadata.customMetadata,
    });

    return new Promise<StorageObjectMetadata>((resolve, reject) => {
      let settled = false;
      let canceledByClient = false;
      let offlineAborted = false;
      let unsubscribeTask: (() => void) | null = null;

      const handleAbort = () => {
        if (settled) return;
        canceledByClient = true;
        const canceledNow = uploadTask.cancel();
        if (!canceledNow) {
          rejectOnce(
            new AttachmentError('CANCELED', 'Caricamento allegato annullato.')
          );
        }
      };

      const handleOffline = () => {
        if (settled) return;
        offlineAborted = true;
        uploadTask.cancel();
        rejectOnce(
          new AttachmentError(
            'NETWORK_ERROR',
            'Connessione di rete interrotta durante il caricamento dell’allegato.'
          )
        );
      };

      const cleanup = () => {
        if (unsubscribeTask) {
          try {
            unsubscribeTask();
          } catch {
            // Ignore unsubscribe error
          }
          unsubscribeTask = null;
        }
        options?.signal?.removeEventListener('abort', handleAbort);
        if (typeof window !== 'undefined') {
          window.removeEventListener('offline', handleOffline);
        }
      };

      const resolveOnce = (value: StorageObjectMetadata) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };

      const rejectOnce = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      options?.onCancelHandle?.(handleAbort);
      if (options?.signal) {
        if (options.signal.aborted) {
          handleAbort();
          return;
        }
        options.signal.addEventListener('abort', handleAbort, { once: true });
      }
      if (typeof window !== 'undefined') {
        window.addEventListener('offline', handleOffline);
      }

      unsubscribeTask = uploadTask.on(
        'state_changed',
        (snapshot: UploadTaskSnapshot) => {
          if (settled) return;
          const totalBytes = snapshot.totalBytes || bytes.byteLength;
          const progressPct =
            totalBytes > 0
              ? Math.min(
                  100,
                  Math.round((snapshot.bytesTransferred / totalBytes) * 100)
                )
              : null;

          options?.onProgress?.({
            bytesTransferred: snapshot.bytesTransferred,
            totalBytes,
            progressPct,
            state: snapshot.state === 'paused' ? 'paused' : 'running',
          });

          if (
            snapshot.state === 'paused' &&
            typeof navigator !== 'undefined' &&
            navigator.onLine === false
          ) {
            handleOffline();
          }
        },
        (error) => {
          if (offlineAborted) {
            rejectOnce(
              new AttachmentError(
                'NETWORK_ERROR',
                'Connessione di rete interrotta durante il caricamento dell’allegato.',
                error
              )
            );
            return;
          }
          if (canceledByClient || options?.signal?.aborted) {
            rejectOnce(
              new AttachmentError(
                'CANCELED',
                'Caricamento allegato annullato.',
                error
              )
            );
            return;
          }
          rejectOnce(error);
        },
        () => {
          void (async () => {
            if (canceledByClient || options?.signal?.aborted) {
              await deleteObject(storageRef).catch(() => undefined);
              rejectOnce(
                new AttachmentError('CANCELED', 'Caricamento allegato annullato.')
              );
              return;
            }
            try {
              const [meta, downloadUrl] = await Promise.all([
                getMetadata(storageRef),
                getDownloadURL(storageRef),
              ]);
              resolveOnce({
                size: meta.size,
                contentType: meta.contentType,
                contentDisposition: meta.contentDisposition,
                customMetadata: meta.customMetadata,
                downloadUrl,
              });
            } catch (verifyErr) {
              rejectOnce(verifyErr);
            }
          })();
        }
      );
    });
  },
  async getBytes(path) {
    const storageRef = ref(storage, path);
    const buffer = await getBytes(storageRef);
    return new Uint8Array(buffer);
  },
  async getMetadata(path) {
    const storageRef = ref(storage, path);
    const meta = await getMetadata(storageRef);
    return {
      size: meta.size,
      contentType: meta.contentType,
      contentDisposition: meta.contentDisposition,
      customMetadata: meta.customMetadata,
    };
  },
  async getDownloadUrl(path) {
    const storageRef = ref(storage, path);
    return getDownloadURL(storageRef);
  },
  async deleteObject(path) {
    const storageRef = ref(storage, path);
    await deleteObject(storageRef);
  },
};

export function mapStorageError(
  err: unknown,
  fallbackMessage: string
): AttachmentError {
  if (err instanceof AttachmentError) return err;

  const rawCode = extractFirebaseErrorCode(err);
  const rawMessage = err instanceof Error ? err.message : String(err);
  const lower = `${rawCode} ${rawMessage}`.toLowerCase();

  if (lower.includes('storage/canceled') || lower.includes('abort')) {
    return new AttachmentError(
      'CANCELED',
      'Caricamento allegato annullato.',
      err
    );
  }
  if (
    lower.includes('storage/unauthenticated') ||
    lower.includes('auth/user-token-expired') ||
    lower.includes('auth/id-token-expired')
  ) {
    return new AttachmentError(
      'SESSION_EXPIRED',
      'Sessione scaduta. Effettua nuovamente il login con Google prima di caricare allegati.',
      err
    );
  }
  if (
    lower.includes('storage/unauthorized') ||
    lower.includes('permission')
  ) {
    return new AttachmentError(
      'UNAUTHORIZED',
      'Accesso non autorizzato all’archivio allegati. Verifica il login o le regole di Firebase Storage.',
      err
    );
  }
  if (lower.includes('storage/quota-exceeded')) {
    return new AttachmentError(
      'QUOTA_EXCEEDED',
      'Spazio disponibile su Firebase Storage esaurito. Libera spazio o verifica il piano del progetto.',
      err
    );
  }
  if (lower.includes('storage/object-not-found') || lower.includes('not-found')) {
    return new AttachmentError(
      'NOT_FOUND',
      'Il file allegato non è più presente nell’archivio.',
      err
    );
  }
  if (
    lower.includes('storage/bucket-not-found') ||
    lower.includes('storage/project-not-found') ||
    lower.includes('no-default-bucket') ||
    lower.includes('bucket not found')
  ) {
    return new AttachmentError(
      'STORAGE_UNAVAILABLE',
      'Bucket Firebase Storage non configurato o non attivo nel progetto Firebase.',
      err
    );
  }
  if (
    lower.includes('storage/retry-limit-exceeded') ||
    lower.includes('network') ||
    lower.includes('failed to fetch') ||
    lower.includes('offline')
  ) {
    return new AttachmentError(
      'NETWORK_ERROR',
      'Errore di rete o timeout durante il trasferimento dell’allegato. Verifica la connessione e riprova.',
      err
    );
  }
  if (lower.includes('storage/unknown')) {
    return new AttachmentError(
      'STORAGE_UNAVAILABLE',
      'Errore imprevisto di Firebase Storage durante il caricamento. Riprova tra poco.',
      err
    );
  }

  return new AttachmentError('STORAGE_UNAVAILABLE', fallbackMessage, err);
}

/**
 * Reads exact binary bytes via File.arrayBuffer() without any string/Base64 conversion,
 * validates format, magic bytes, filename safety, size limits, and computes SHA-256.
 */
export async function prepareAttachmentFile(
  file: Pick<File, 'name' | 'size' | 'type' | 'arrayBuffer'>
): Promise<PreparedAttachment> {
  const attId = makeAttachmentId();
  let buffer: ArrayBuffer;
  try {
    buffer = await file.arrayBuffer();
  } catch (err) {
    logAttachmentEvent({
      attachmentId: attId,
      operation: 'validate',
      sizeBytes: file.size,
      mimeType: file.type,
      outcome: 'error',
      errorCode: 'CORRUPTED_INTEGRITY',
      errorMessage: 'Impossibile leggere i byte del file selezionato.',
    });
    throw new AttachmentError(
      'CORRUPTED_INTEGRITY',
      'Impossibile leggere il file selezionato.',
      err
    );
  }

  const bytes = new Uint8Array(buffer);

  try {
    if (bytes.byteLength !== file.size && file.size > 0) {
      throw new AttachmentError(
        'CORRUPTED_INTEGRITY',
        'Lettura incompleta del file: la dimensione dei byte non corrisponde.'
      );
    }

    const validated = validateFileTypeAndBytes(file.name, file.type, bytes);
    const sha256 = await computeSha256Hex(bytes);

    logAttachmentEvent({
      attachmentId: attId,
      operation: 'validate',
      sizeBytes: bytes.byteLength,
      mimeType: validated.mimeType,
      outcome: 'success',
    });

    return {
      id: attId,
      bytes,
      originalName: validated.originalName,
      storageName: validated.storageName,
      mimeType: validated.mimeType,
      sizeBytes: bytes.byteLength,
      sizeLabel: formatFileSize(bytes.byteLength),
      kind: validated.kind,
      sha256,
    };
  } catch (err) {
    const attErr =
      err instanceof AttachmentError
        ? err
        : new AttachmentError('CORRUPTED_INTEGRITY', String(err), err);
    logAttachmentEvent({
      attachmentId: attId,
      operation: 'validate',
      sizeBytes: bytes.byteLength,
      mimeType: file.type || undefined,
      outcome: 'blocked',
      errorCode: attErr.code,
      errorMessage: attErr.message,
    });
    throw attErr;
  }
}

/**
 * Uploads exact binary bytes to Firebase Storage using resumable upload, tracks real
 * byte progress & cancellation, and verifies completion before returning Firestore metadata.
 */
export async function uploadPreparedAttachment(
  uid: string,
  taskId: string,
  prepared: PreparedAttachment,
  driver: StorageDriver = firebaseStorageDriver,
  options?: UploadControlOptions
): Promise<Attachment> {
  if (!uid || !VALID_ID_REGEX.test(uid)) {
    throw new AttachmentError(
      'UNAUTHORIZED',
      'Utente non autenticato o non autorizzato al caricamento.'
    );
  }

  if (driver === firebaseStorageDriver) {
    const currentUser = auth.currentUser;
    if (!currentUser || currentUser.uid !== uid) {
      throw new AttachmentError(
        'SESSION_EXPIRED',
        'Sessione scaduta. Effettua nuovamente il login con Google.'
      );
    }
    if (!currentUser.emailVerified) {
      throw new AttachmentError(
        'UNAUTHORIZED',
        'Account email non verificato: impossibile caricare allegati.'
      );
    }
  }

  if (options?.signal?.aborted) {
    throw new AttachmentError('CANCELED', 'Caricamento allegato annullato.');
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new AttachmentError(
      'NETWORK_ERROR',
      'Connessione Internet assente: impossibile caricare l’allegato.'
    );
  }

  const storagePath = buildStorageObjectPath(
    uid,
    taskId,
    prepared.id,
    prepared.storageName
  );

  const contentDisposition = buildContentDispositionAttachment(
    prepared.originalName,
    prepared.storageName
  );

  try {
    const uploadedMeta = await driver.uploadBytes(
      storagePath,
      prepared.bytes,
      {
        contentType: prepared.mimeType,
        contentDisposition,
        customMetadata: {
          ownerUid: uid,
          taskId,
          attachmentId: prepared.id,
          originalName: prepared.originalName,
          sha256: prepared.sha256,
        },
      },
      options
    );

    if (options?.signal?.aborted) {
      await driver.deleteObject(storagePath).catch(() => undefined);
      throw new AttachmentError('CANCELED', 'Caricamento allegato annullato.');
    }

    // Verify completed upload size against local byte count
    const verifiedMeta =
      uploadedMeta.size === prepared.sizeBytes
        ? uploadedMeta
        : await driver.getMetadata(storagePath);

    if (verifiedMeta.size !== prepared.sizeBytes) {
      // Clean up partial/corrupted upload
      await driver.deleteObject(storagePath).catch(() => undefined);
      throw new AttachmentError(
        'CORRUPTED_INTEGRITY',
        'Verifica caricamento fallita: dimensione su Storage non coerente.'
      );
    }

    const uploadedAt = new Date().toISOString();

    logAttachmentEvent({
      attachmentId: prepared.id,
      operation: 'upload',
      sizeBytes: prepared.sizeBytes,
      mimeType: prepared.mimeType,
      outcome: 'success',
    });

    return {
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
      storagePath,
      storageMode: 'storage',
      sha256: prepared.sha256,
      uploadedAt,
    };
  } catch (err) {
    const rawCode = extractFirebaseErrorCode(err) || undefined;
    const mapped = mapStorageError(
      err,
      `Impossibile caricare l’allegato "${prepared.originalName}".`
    );
    logAttachmentEvent({
      attachmentId: prepared.id,
      operation: mapped.code === 'CANCELED' ? 'cancel' : 'upload',
      sizeBytes: prepared.sizeBytes,
      mimeType: prepared.mimeType,
      outcome: mapped.code === 'CANCELED' ? 'blocked' : 'error',
      errorCode: mapped.code,
      rawCode,
      errorMessage: mapped.message,
    });
    throw mapped;
  }
}

export async function deleteAttachmentBinary(
  uid: string,
  attachmentId: string,
  storagePath?: string | null,
  driver: StorageDriver = firebaseStorageDriver
): Promise<void> {
  if (!storagePath) return;
  if (!uid || !storagePath.startsWith(`users/${uid}/tasks/`)) {
    const err = new AttachmentError(
      'UNAUTHORIZED',
      'Permesso negato per l’eliminazione del file allegato.'
    );
    logAttachmentEvent({
      attachmentId,
      operation: 'delete',
      outcome: 'blocked',
      errorCode: err.code,
      errorMessage: err.message,
    });
    throw err;
  }

  try {
    await driver.deleteObject(storagePath);
    logAttachmentEvent({
      attachmentId,
      operation: 'delete',
      outcome: 'success',
    });
  } catch (err) {
    const mapped = mapStorageError(err, 'Errore eliminazione file su Storage.');
    if (mapped.code === 'NOT_FOUND') {
      // File already missing on Storage: allow metadata deletion to proceed cleanly
      return;
    }
    logAttachmentEvent({
      attachmentId,
      operation: 'delete',
      outcome: 'error',
      errorCode: mapped.code,
      errorMessage: mapped.message,
    });
    throw mapped;
  }
}

export interface RetrievedAttachmentBinary {
  bytes: Uint8Array;
  mimeType: string;
  originalName: string;
  sizeBytes: number;
  sha256: string;
  source: 'memory' | 'storage' | 'firestore-chunks' | 'legacy-data-uri';
}

/**
 * Retrieves exact original binary bytes for an attachment, enforcing ownership,
 * storage path confinement, non-empty verification, and SHA-256 integrity checks.
 * Supports Firebase Storage, Firestore chunked subcollections, and inline/legacy Data URIs.
 */
export async function fetchAttachmentBytes(
  attachment: Attachment,
  currentUid: string,
  driver: StorageDriver = firebaseStorageDriver,
  chunkStore: FirestoreBinaryStore = defaultFirestoreBinaryStore
): Promise<RetrievedAttachmentBinary> {
  if (!currentUid || !VALID_ID_REGEX.test(currentUid)) {
    throw new AttachmentError(
      'UNAUTHORIZED',
      'Sessione utente non valida per accedere all’allegato.'
    );
  }

  if (attachment.uid && attachment.uid !== currentUid) {
    const err = new AttachmentError(
      'UNAUTHORIZED',
      'Non hai i permessi per accedere a questo allegato.'
    );
    logAttachmentEvent({
      attachmentId: attachment.id,
      operation: 'download',
      sizeBytes: attachment.sizeBytes,
      mimeType: attachment.mimeType,
      outcome: 'blocked',
      errorCode: err.code,
      errorMessage: err.message,
    });
    throw err;
  }

  const rawDisplayName = attachment.originalName ?? attachment.name;
  const { originalName } = validateAndSanitizeFilename(rawDisplayName);

  // 1. Transient in-memory bytes (e.g. previewing before task save)
  if (attachment.pendingUpload) {
    const bytes = attachment.pendingUpload.bytes;
    if (bytes.byteLength === 0) {
      throw new AttachmentError('EMPTY_FILE', 'Il file allegato è vuoto.');
    }
    const reconciled = reconcileRetrievedAttachmentFormat({
      attachmentId: attachment.id,
      originalName: attachment.pendingUpload.originalName,
      declaredMime: attachment.pendingUpload.mimeType,
      bytes,
    });
    return {
      bytes,
      mimeType: reconciled.mimeType,
      originalName: reconciled.filename,
      sizeBytes: bytes.byteLength,
      sha256: attachment.pendingUpload.sha256,
      source: 'memory',
    };
  }

  // 2. Primary path: Firebase Storage binary retrieval
  if (attachment.storagePath) {
    const expectedPrefix =
      attachment.sharedStorageRef &&
      attachment.sourceTaskId &&
      attachment.sourceAttachmentId
        ? `users/${currentUid}/tasks/${attachment.sourceTaskId}/attachments/${attachment.sourceAttachmentId}/`
        : attachment.taskId
        ? `users/${currentUid}/tasks/${attachment.taskId}/attachments/${attachment.id}/`
        : `users/${currentUid}/tasks/`;

    if (
      !attachment.storagePath.startsWith(expectedPrefix) ||
      attachment.storagePath.includes('..')
    ) {
      const err = new AttachmentError(
        'UNAUTHORIZED',
        'Riferimento di archiviazione allegato non coerente con il proprietario.'
      );
      logAttachmentEvent({
        attachmentId: attachment.id,
        operation: 'download',
        sizeBytes: attachment.sizeBytes,
        mimeType: attachment.mimeType,
        outcome: 'blocked',
        errorCode: err.code,
        errorMessage: err.message,
      });
      throw err;
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      const offlineErr = new AttachmentError(
        'NETWORK_ERROR',
        'Connessione Internet assente: impossibile scaricare l’allegato. Verifica la connessione e riprova.'
      );
      logAttachmentEvent({
        attachmentId: attachment.id,
        operation: 'download',
        sizeBytes: attachment.sizeBytes,
        mimeType: attachment.mimeType,
        outcome: 'error',
        errorCode: offlineErr.code,
        errorMessage: offlineErr.message,
      });
      throw offlineErr;
    }

    try {
      const [remoteMeta, bytes] = await Promise.all([
        driver.getMetadata(attachment.storagePath),
        driver.getBytes(attachment.storagePath),
      ]);

      if (bytes.byteLength === 0) {
        throw new AttachmentError(
          'EMPTY_FILE',
          'Il file scaricato da Storage risulta vuoto (0 byte).'
        );
      }

      if (
        typeof attachment.sizeBytes === 'number' &&
        attachment.sizeBytes > 0 &&
        bytes.byteLength !== attachment.sizeBytes
      ) {
        throw new AttachmentError(
          'CORRUPTED_INTEGRITY',
          'La dimensione del file scaricato non corrisponde ai metadati su Firestore.'
        );
      }

      if (remoteMeta.size > 0 && remoteMeta.size !== bytes.byteLength) {
        throw new AttachmentError(
          'CORRUPTED_INTEGRITY',
          'Il file scaricato è incompleto rispetto ai metadati Storage.'
        );
      }

      const actualSha256 = await computeSha256Hex(bytes);
      const expectedSha256 =
        attachment.sha256 ?? remoteMeta.customMetadata?.sha256;
      if (expectedSha256 && actualSha256 !== expectedSha256) {
        throw new AttachmentError(
          'CORRUPTED_INTEGRITY',
          'Controllo SHA-256 fallito: il contenuto del file risulta alterato o corrotto.'
        );
      }

      const candidateName =
        remoteMeta.customMetadata?.originalName
          ? validateAndSanitizeFilename(remoteMeta.customMetadata.originalName).originalName
          : originalName;
      const preferredName =
        attachment.originalName || attachment.name ? originalName : candidateName;
      const rawDeclaredMime =
        attachment.mimeType ||
        remoteMeta.contentType ||
        inferMimeTypeFromFilename(preferredName);
      const reconciled = reconcileRetrievedAttachmentFormat({
        attachmentId: attachment.id,
        originalName: preferredName,
        declaredMime: rawDeclaredMime,
        bytes,
      });

      return {
        bytes,
        mimeType: reconciled.mimeType,
        originalName: reconciled.filename,
        sizeBytes: bytes.byteLength,
        sha256: actualSha256,
        source: 'storage',
      };
    } catch (err) {
      const rawCode = extractFirebaseErrorCode(err) || undefined;
      const mapped = mapStorageError(
        err,
        `Impossibile recuperare il file "${originalName}".`
      );
      logAttachmentEvent({
        attachmentId: attachment.id,
        operation: 'download',
        sizeBytes: attachment.sizeBytes,
        mimeType: attachment.mimeType,
        outcome: 'error',
        errorCode: mapped.code,
        rawCode,
        errorMessage: mapped.message,
      });
      throw mapped;
    }
  }

  // 2b. Firestore chunked subcollection binary retrieval
  if (
    attachment.storageMode === 'firestore-chunks' &&
    typeof attachment.chunkCount === 'number' &&
    attachment.chunkCount > 0
  ) {
    const sourceTaskId =
      attachment.sharedStorageRef && attachment.sourceTaskId
        ? attachment.sourceTaskId
        : attachment.taskId;
    const sourceAttachmentId =
      attachment.sharedStorageRef && attachment.sourceAttachmentId
        ? attachment.sourceAttachmentId
        : attachment.id;

    if (!sourceTaskId || !sourceAttachmentId) {
      throw new AttachmentError(
        'NOT_FOUND',
        'Riferimento ai frammenti binari dell’allegato mancante.'
      );
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      const offlineErr = new AttachmentError(
        'NETWORK_ERROR',
        'Connessione Internet assente: impossibile scaricare l’allegato. Verifica la connessione e riprova.'
      );
      logAttachmentEvent({
        attachmentId: attachment.id,
        operation: 'download',
        sizeBytes: attachment.sizeBytes,
        mimeType: attachment.mimeType,
        outcome: 'error',
        errorCode: offlineErr.code,
        errorMessage: offlineErr.message,
      });
      throw offlineErr;
    }

    let chunks: FirestoreChunkRecord[];
    try {
      chunks = await chunkStore.readAttachmentChunks(
        currentUid,
        sourceTaskId,
        sourceAttachmentId
      );
    } catch (err) {
      const mapped = mapFirestoreAttachmentError(err, originalName);
      logAttachmentEvent({
        attachmentId: attachment.id,
        operation: 'download',
        sizeBytes: attachment.sizeBytes,
        mimeType: attachment.mimeType,
        outcome: 'error',
        errorCode: mapped.code,
        rawCode: extractFirebaseErrorCode(err) || undefined,
        errorMessage: mapped.message,
      });
      throw mapped;
    }
    if (chunks.length !== attachment.chunkCount) {
      throw new AttachmentError(
        'CORRUPTED_INTEGRITY',
        `Frammenti allegato incompleti (${chunks.length}/${attachment.chunkCount}).`
      );
    }

    chunks.sort((a, b) => a.index - b.index);
    const decodedParts: Uint8Array[] = [];
    let totalBytes = 0;

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      if (chunk.index !== i) {
        throw new AttachmentError(
          'CORRUPTED_INTEGRITY',
          'Ordine dei frammenti dell’allegato non valido.'
        );
      }
      const partBytes = decodeBase64ToBytes(chunk.dataBase64);
      if (partBytes.byteLength !== chunk.byteLength) {
        throw new AttachmentError(
          'CORRUPTED_INTEGRITY',
          'Dimensione di un frammento dell’allegato non coerente.'
        );
      }
      decodedParts.push(partBytes);
      totalBytes += partBytes.byteLength;
    }

    if (totalBytes === 0) {
      throw new AttachmentError('EMPTY_FILE', 'Il file ricostruito risulta vuoto.');
    }
    if (
      typeof attachment.sizeBytes === 'number' &&
      attachment.sizeBytes > 0 &&
      totalBytes !== attachment.sizeBytes
    ) {
      throw new AttachmentError(
        'CORRUPTED_INTEGRITY',
        'La dimensione del file ricostruito non corrisponde ai metadati su Firestore.'
      );
    }

    const assembled = new Uint8Array(totalBytes);
    let offset = 0;
    for (const part of decodedParts) {
      assembled.set(part, offset);
      offset += part.byteLength;
    }

    const actualSha256 = await computeSha256Hex(assembled);
    if (attachment.sha256 && actualSha256 !== attachment.sha256) {
      throw new AttachmentError(
        'CORRUPTED_INTEGRITY',
        'Controllo SHA-256 fallito: il contenuto del file ricostruito risulta alterato.'
      );
    }

    const reconciled = reconcileRetrievedAttachmentFormat({
      attachmentId: attachment.id,
      originalName,
      declaredMime:
        attachment.mimeType || inferMimeTypeFromFilename(originalName),
      bytes: assembled,
    });

    return {
      bytes: assembled,
      mimeType: reconciled.mimeType,
      originalName: reconciled.filename,
      sizeBytes: assembled.byteLength,
      sha256: actualSha256,
      source: 'firestore-chunks',
    };
  }

  // 3. Inline Firestore binary Data URI & backwards compatibility with legacy Base64 payloads
  if (attachment.dataUrl && attachment.dataUrl.trim().length > 0) {
    try {
      const { bytes, mimeType } = decodeLegacyPayloadToBytes(attachment);
      if (
        typeof attachment.sizeBytes === 'number' &&
        attachment.sizeBytes > 0 &&
        bytes.byteLength !== attachment.sizeBytes
      ) {
        throw new AttachmentError(
          'CORRUPTED_INTEGRITY',
          'La dimensione del file storico decodificato non corrisponde ai metadati.'
        );
      }
      const actualSha256 = await computeSha256Hex(bytes);
      if (attachment.sha256 && actualSha256 !== attachment.sha256) {
        throw new AttachmentError(
          'CORRUPTED_INTEGRITY',
          'Controllo SHA-256 fallito sull’allegato storico.'
        );
      }

      const reconciled = reconcileRetrievedAttachmentFormat({
        attachmentId: attachment.id,
        originalName,
        declaredMime: mimeType,
        bytes,
      });

      logAttachmentEvent({
        attachmentId: attachment.id,
        operation: 'legacy-decode',
        sizeBytes: bytes.byteLength,
        mimeType: reconciled.mimeType,
        outcome: 'success',
      });

      return {
        bytes,
        mimeType: reconciled.mimeType,
        originalName: reconciled.filename,
        sizeBytes: bytes.byteLength,
        sha256: actualSha256,
        source: 'legacy-data-uri',
      };
    } catch (err) {
      const mapped =
        err instanceof AttachmentError
          ? err
          : new AttachmentError('CORRUPTED_INTEGRITY', String(err), err);
      logAttachmentEvent({
        attachmentId: attachment.id,
        operation: 'legacy-decode',
        sizeBytes: attachment.sizeBytes,
        mimeType: attachment.mimeType,
        outcome: 'error',
        errorCode: mapped.code,
        errorMessage: mapped.message,
      });
      throw mapped;
    }
  }

  // 4. Historical metadata-only seed attachment (no binary content exists)
  const noBinaryErr = new AttachmentError(
    'NO_BINARY_DATA',
    'Questo allegato dimostrativo contiene solo un’anteprima testuale e nessun file binario originale.'
  );
  logAttachmentEvent({
    attachmentId: attachment.id,
    operation: 'download',
    sizeBytes: attachment.sizeBytes,
    mimeType: attachment.mimeType,
    outcome: 'blocked',
    errorCode: noBinaryErr.code,
    errorMessage: noBinaryErr.message,
  });
  throw noBinaryErr;
}

export function createExactBlob(bytes: Uint8Array, mimeType: string): Blob {
  if (bytes.byteLength === 0) {
    throw new AttachmentError('EMPTY_FILE', 'Impossibile creare un file vuoto.');
  }
  const safeCopy = new Uint8Array(bytes.byteLength);
  safeCopy.set(bytes);
  return new Blob([safeCopy.buffer], {
    type: mimeType || 'application/octet-stream',
  });
}

export function triggerBlobDownload(
  blob: Blob,
  filename: string
): void {
  if (blob.size === 0) {
    throw new AttachmentError('EMPTY_FILE', 'Il file da scaricare è vuoto.');
  }
  const { originalName: safeFilename } = validateAndSanitizeFilename(filename);
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = safeFilename;
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);

  // Release temporary object URL after the browser completes reading the Blob
  window.setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 10000);
}

/**
 * Centralized, reusable attachment download function.
 * Recovers exact original bytes, verifies non-empty + integrity, builds Blob with
 * accurate MIME type, downloads with original filename, and revokes Object URL safely.
 */
export async function downloadAttachment(
  attachment: Attachment,
  currentUid: string,
  driver: StorageDriver = firebaseStorageDriver
): Promise<RetrievedAttachmentBinary> {
  const retrieved = await fetchAttachmentBytes(attachment, currentUid, driver);
  const blob = createExactBlob(retrieved.bytes, retrieved.mimeType);
  triggerBlobDownload(blob, retrieved.originalName);

  logAttachmentEvent({
    attachmentId: attachment.id,
    operation: 'download',
    sizeBytes: retrieved.sizeBytes,
    mimeType: retrieved.mimeType,
    outcome: 'success',
  });

  return retrieved;
}

/**
 * Safe export of textual demo summary as a .txt file (never disguised as .pdf/.xlsx).
 */
export function downloadDemoPreviewAsText(attachment: Attachment): void {
  const text =
    attachment.previewText ??
    `${attachment.originalName ?? attachment.name} (${attachment.sizeLabel})`;
  const bytes = new TextEncoder().encode(text);
  const blob = createExactBlob(bytes, 'text/plain;charset=utf-8');
  const baseName = (attachment.originalName ?? attachment.name).replace(
    /\.[^.]+$/,
    ''
  );
  triggerBlobDownload(blob, `${baseName}_anteprima.txt`);
}

export interface AttachmentPreviewData {
  strategy: AttachmentPreviewStrategy;
  mimeType: string;
  originalName: string;
  sizeBytes: number;
  sha256?: string;
  objectUrl?: string;
  textContent?: string;
  isDemoPreviewOnly: boolean;
  cleanup: () => void;
}

/**
 * Prepares distinct preview/open data without ever mutating original file bytes.
 */
export async function loadAttachmentPreview(
  attachment: Attachment,
  currentUid: string,
  driver: StorageDriver = firebaseStorageDriver
): Promise<AttachmentPreviewData> {
  const displayName = attachment.originalName ?? attachment.name;

  if (!attachmentHasBinarySource(attachment)) {
    const mimeType = attachment.mimeType ?? inferMimeTypeFromFilename(displayName);
    logAttachmentEvent({
      attachmentId: attachment.id,
      operation: 'preview',
      sizeBytes: attachment.sizeBytes ?? 0,
      mimeType,
      outcome: 'success',
    });
    return {
      strategy: 'text',
      mimeType,
      originalName: displayName,
      sizeBytes: attachment.sizeBytes ?? 0,
      textContent:
        attachment.previewText ??
        'Anteprima testuale dimostrativa. Nessun file binario locale caricato.',
      isDemoPreviewOnly: true,
      cleanup: () => undefined,
    };
  }

  try {
    const retrieved = await fetchAttachmentBytes(attachment, currentUid, driver);
    const strategy = getPreviewStrategy(retrieved.mimeType, retrieved.originalName);

    if (strategy === 'text') {
      const textContent = new TextDecoder('utf-8', { fatal: false }).decode(
        retrieved.bytes
      );
      logAttachmentEvent({
        attachmentId: attachment.id,
        operation: 'preview',
        sizeBytes: retrieved.sizeBytes,
        mimeType: retrieved.mimeType,
        outcome: 'success',
      });
      return {
        strategy,
        mimeType: retrieved.mimeType,
        originalName: retrieved.originalName,
        sizeBytes: retrieved.sizeBytes,
        sha256: retrieved.sha256,
        textContent,
        isDemoPreviewOnly: false,
        cleanup: () => undefined,
      };
    }

    if (strategy === 'image' || strategy === 'new-tab') {
      const blob = createExactBlob(retrieved.bytes, retrieved.mimeType);
      const objectUrl = URL.createObjectURL(blob);
      logAttachmentEvent({
        attachmentId: attachment.id,
        operation: 'preview',
        sizeBytes: retrieved.sizeBytes,
        mimeType: retrieved.mimeType,
        outcome: 'success',
      });
      return {
        strategy,
        mimeType: retrieved.mimeType,
        originalName: retrieved.originalName,
        sizeBytes: retrieved.sizeBytes,
        sha256: retrieved.sha256,
        objectUrl,
        isDemoPreviewOnly: false,
        cleanup: () => URL.revokeObjectURL(objectUrl),
      };
    }

    // Binary non-previewable format (DOCX, XLSX, PPTX, ZIP, etc.)
    logAttachmentEvent({
      attachmentId: attachment.id,
      operation: 'preview',
      sizeBytes: retrieved.sizeBytes,
      mimeType: retrieved.mimeType,
      outcome: 'success',
    });
    return {
      strategy: 'download',
      mimeType: retrieved.mimeType,
      originalName: retrieved.originalName,
      sizeBytes: retrieved.sizeBytes,
      sha256: retrieved.sha256,
      isDemoPreviewOnly: false,
      cleanup: () => undefined,
    };
  } catch (err) {
    if (err instanceof AttachmentError && err.code === 'NO_BINARY_DATA') {
      return {
        strategy: 'text',
        mimeType: attachment.mimeType ?? inferMimeTypeFromFilename(displayName),
        originalName: displayName,
        sizeBytes: attachment.sizeBytes ?? 0,
        textContent:
          attachment.previewText ??
          'Anteprima testuale dimostrativa. Nessun file binario locale caricato.',
        isDemoPreviewOnly: true,
        cleanup: () => undefined,
      };
    }
    throw err;
  }
}

/**
 * Prepares independent binary copies when duplicating a task with Storage/legacy attachments.
 */
export async function cloneAttachmentForDuplication(
  attachment: Attachment,
  currentUid: string,
  driver: StorageDriver = firebaseStorageDriver
): Promise<{ prepared?: PreparedAttachment; metadataOnly?: Attachment }> {
  try {
    const retrieved = await fetchAttachmentBytes(attachment, currentUid, driver);
    const { originalName, storageName } = validateAndSanitizeFilename(
      retrieved.originalName
    );
    return {
      prepared: {
        id: makeAttachmentId(),
        bytes: retrieved.bytes,
        originalName,
        storageName,
        mimeType: retrieved.mimeType,
        sizeBytes: retrieved.sizeBytes,
        sizeLabel: formatFileSize(retrieved.sizeBytes),
        kind: inferKindFromMimeAndName(retrieved.mimeType, originalName),
        sha256: retrieved.sha256,
      },
    };
  } catch (err) {
    if (err instanceof AttachmentError && err.code === 'NO_BINARY_DATA') {
      return {
        metadataOnly: {
          ...attachment,
          id: makeAttachmentId(),
        },
      };
    }
    throw err;
  }
}
