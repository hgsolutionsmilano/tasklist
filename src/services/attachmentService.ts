import {
  deleteObject,
  getBytes,
  getMetadata,
  ref,
  uploadBytes,
} from 'firebase/storage';
import { storage } from '../firebase';
import { Attachment, PreparedAttachment } from '../types';
import {
  AttachmentError,
  attachmentHasBinarySource,
  AttachmentPreviewStrategy,
  computeSha256Hex,
  decodeLegacyPayloadToBytes,
  getPreviewStrategy,
  inferMimeTypeFromFilename,
  logAttachmentEvent,
  validateAndSanitizeFilename,
  validateFileTypeAndBytes,
} from '../utils/attachmentUtils';
import { formatFileSize } from '../utils/taskHelpers';

export interface StorageObjectMetadata {
  size: number;
  contentType?: string;
  customMetadata?: Record<string, string>;
}

export interface StorageDriver {
  uploadBytes(
    path: string,
    bytes: Uint8Array,
    metadata: {
      contentType: string;
      customMetadata?: Record<string, string>;
    }
  ): Promise<StorageObjectMetadata>;
  getBytes(path: string): Promise<Uint8Array>;
  getMetadata(path: string): Promise<StorageObjectMetadata>;
  deleteObject(path: string): Promise<void>;
}

const VALID_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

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
  async uploadBytes(path, bytes, metadata) {
    const storageRef = ref(storage, path);
    const result = await uploadBytes(storageRef, bytes, {
      contentType: metadata.contentType,
      customMetadata: metadata.customMetadata,
    });
    return {
      size: result.metadata.size,
      contentType: result.metadata.contentType,
      customMetadata: result.metadata.customMetadata,
    };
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
      customMetadata: meta.customMetadata,
    };
  },
  async deleteObject(path) {
    const storageRef = ref(storage, path);
    await deleteObject(storageRef);
  },
};

function mapStorageError(
  err: unknown,
  fallbackMessage: string
): AttachmentError {
  if (err instanceof AttachmentError) return err;

  const rawCode =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code ?? '')
      : '';
  const rawMessage = err instanceof Error ? err.message : String(err);
  const lower = `${rawCode} ${rawMessage}`.toLowerCase();

  if (
    lower.includes('storage/unauthorized') ||
    lower.includes('storage/unauthenticated') ||
    lower.includes('permission')
  ) {
    return new AttachmentError(
      'UNAUTHORIZED',
      'Accesso non autorizzato all’archivio allegati. Verifica il login o le regole di Firebase Storage.',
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
    lower.includes('no-default-bucket')
  ) {
    return new AttachmentError(
      'STORAGE_UNAVAILABLE',
      'Bucket Firebase Storage non configurato o non attivo nel progetto Firebase.',
      err
    );
  }
  if (
    lower.includes('storage/retry-limit-exceeded') ||
    lower.includes('storage/canceled') ||
    lower.includes('network') ||
    lower.includes('failed to fetch') ||
    lower.includes('offline')
  ) {
    return new AttachmentError(
      'NETWORK_ERROR',
      'Errore di rete durante il trasferimento dell’allegato. Riprova tra poco.',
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
 * Uploads exact binary bytes to Firebase Storage and verifies upload completion
 * before returning the Firestore-ready Attachment metadata object.
 */
export async function uploadPreparedAttachment(
  uid: string,
  taskId: string,
  prepared: PreparedAttachment,
  driver: StorageDriver = firebaseStorageDriver
): Promise<Attachment> {
  if (!uid || !VALID_ID_REGEX.test(uid)) {
    throw new AttachmentError(
      'UNAUTHORIZED',
      'Utente non autenticato o non autorizzato al caricamento.'
    );
  }

  const storagePath = buildStorageObjectPath(
    uid,
    taskId,
    prepared.id,
    prepared.storageName
  );

  try {
    const uploadedMeta = await driver.uploadBytes(storagePath, prepared.bytes, {
      contentType: prepared.mimeType,
      customMetadata: {
        ownerUid: uid,
        taskId,
        attachmentId: prepared.id,
        originalName: prepared.originalName,
        sha256: prepared.sha256,
      },
    });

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
      sha256: prepared.sha256,
      uploadedAt,
    };
  } catch (err) {
    const mapped = mapStorageError(
      err,
      `Impossibile caricare l’allegato "${prepared.originalName}".`
    );
    logAttachmentEvent({
      attachmentId: prepared.id,
      operation: 'upload',
      sizeBytes: prepared.sizeBytes,
      mimeType: prepared.mimeType,
      outcome: 'error',
      errorCode: mapped.code,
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
  source: 'memory' | 'storage' | 'legacy-data-uri';
}

/**
 * Retrieves exact original binary bytes for an attachment, enforcing ownership,
 * storage path confinement, non-empty verification, and SHA-256 integrity checks.
 * Preserves full backwards compatibility with legacy Base64 / Data URI attachments.
 */
export async function fetchAttachmentBytes(
  attachment: Attachment,
  currentUid: string,
  driver: StorageDriver = firebaseStorageDriver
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
    return {
      bytes,
      mimeType: attachment.pendingUpload.mimeType,
      originalName: attachment.pendingUpload.originalName,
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

      const resolvedMime =
        attachment.mimeType ||
        remoteMeta.contentType ||
        inferMimeTypeFromFilename(originalName);

      return {
        bytes,
        mimeType: resolvedMime,
        originalName,
        sizeBytes: bytes.byteLength,
        sha256: actualSha256,
        source: 'storage',
      };
    } catch (err) {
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
        errorMessage: mapped.message,
      });
      throw mapped;
    }
  }

  // 3. Backwards compatibility: legacy Firestore Base64 / Data URI attachments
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

      logAttachmentEvent({
        attachmentId: attachment.id,
        operation: 'legacy-decode',
        sizeBytes: bytes.byteLength,
        mimeType,
        outcome: 'success',
      });

      return {
        bytes,
        mimeType,
        originalName,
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
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);

  // Release temporary object URL after the browser initiates the download
  window.setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 1500);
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
        kind: attachment.kind,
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
