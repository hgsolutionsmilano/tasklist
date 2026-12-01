import { Attachment, AttachmentKind } from '../types';

export const MAX_ATTACHMENT_SIZE_BYTES = 25 * 1024 * 1024; // 25 MB
export const FIRESTORE_INLINE_MAX_BYTES = 512 * 1024; // 512 KB raw binary -> ~699 KB Base64 Data URI
export const FIRESTORE_CHUNK_SIZE_BYTES = 512 * 1024; // 512 KB raw per chunk -> ~683 KB Base64 doc field
export const FIRESTORE_CHUNKS_MAX_BYTES = 10 * 1024 * 1024; // 10 MB max when Firebase Storage is unavailable
export const MAX_ATTACHMENT_NAME_LENGTH = 180;
export const MAX_STORAGE_NAME_LENGTH = 120;

export type AttachmentPreviewStrategy = 'new-tab' | 'image' | 'text' | 'download';

export type AttachmentErrorCode =
  | 'EMPTY_FILE'
  | 'FILE_TOO_LARGE'
  | 'FILENAME_UNSAFE'
  | 'UNSUPPORTED_FORMAT'
  | 'MIME_MISMATCH'
  | 'CORRUPTED_INTEGRITY'
  | 'UNAUTHORIZED'
  | 'SESSION_EXPIRED'
  | 'NOT_FOUND'
  | 'NETWORK_ERROR'
  | 'STORAGE_UNAVAILABLE'
  | 'QUOTA_EXCEEDED'
  | 'FIRESTORE_SAVE_FAILED'
  | 'TOO_MANY_ATTACHMENTS'
  | 'CANCELED'
  | 'NO_BINARY_DATA';

export class AttachmentError extends Error {
  readonly code: AttachmentErrorCode;
  readonly causeError?: unknown;

  constructor(code: AttachmentErrorCode, message: string, causeError?: unknown) {
    super(message);
    this.name = 'AttachmentError';
    this.code = code;
    this.causeError = causeError;
  }
}

export type AttachmentOperationName =
  | 'validate'
  | 'upload'
  | 'cancel'
  | 'download'
  | 'preview'
  | 'delete'
  | 'duplicate'
  | 'legacy-decode';

export interface AttachmentLogEntry {
  timestamp: string;
  attachmentId: string;
  operation: AttachmentOperationName;
  sizeBytes?: number;
  mimeType?: string;
  outcome: 'started' | 'success' | 'blocked' | 'error';
  errorCode?: string;
  rawCode?: string;
  errorMessage?: string;
}

const attachmentLogListeners = new Set<(entry: AttachmentLogEntry) => void>();

export function subscribeAttachmentLogs(
  listener: (entry: AttachmentLogEntry) => void
): () => void {
  attachmentLogListeners.add(listener);
  return () => {
    attachmentLogListeners.delete(listener);
  };
}

/**
 * Technical diagnostic logging for attachment lifecycle operations.
 * Strictly omits file contents, Data URIs, tokens, or user credentials.
 */
export function logAttachmentEvent(
  entry: Omit<AttachmentLogEntry, 'timestamp'>
): AttachmentLogEntry {
  const fullEntry: AttachmentLogEntry = {
    timestamp: new Date().toISOString(),
    attachmentId: entry.attachmentId,
    operation: entry.operation,
    sizeBytes: entry.sizeBytes,
    mimeType: entry.mimeType,
    outcome: entry.outcome,
    errorCode: entry.errorCode,
    ...(entry.rawCode ? { rawCode: entry.rawCode } : {}),
    errorMessage: entry.errorMessage,
  };

  if (entry.outcome === 'error') {
    console.error('[TempoList Attachment]', JSON.stringify(fullEntry));
  } else if (entry.outcome === 'blocked') {
    console.warn('[TempoList Attachment]', JSON.stringify(fullEntry));
  } else if (entry.outcome === 'success') {
    console.info('[TempoList Attachment]', JSON.stringify(fullEntry));
  }

  attachmentLogListeners.forEach((listener) => {
    try {
      listener(fullEntry);
    } catch {
      // Diagnostic listener failures must never break attachment I/O
    }
  });

  return fullEntry;
}

interface FormatSpec {
  ext: string;
  mimeType: string;
  aliases?: string[];
  kind: AttachmentKind;
  strategy: AttachmentPreviewStrategy;
  expectedSignatures: BinarySignature[];
}

export type BinarySignature =
  | 'pdf'
  | 'jpeg'
  | 'png'
  | 'gif'
  | 'webp'
  | 'zip-container'
  | 'ole2'
  | 'text'
  | 'executable'
  | 'unknown';

const BLOCKED_EXECUTABLE_EXTENSIONS = new Set([
  'exe',
  'dll',
  'bat',
  'cmd',
  'com',
  'msi',
  'scr',
  'pif',
  'cpl',
  'hta',
  'sh',
  'bash',
  'zsh',
  'ps1',
  'vbs',
  'vbe',
  'js',
  'mjs',
  'cjs',
  'jse',
  'jar',
  'app',
  'dmg',
  'pkg',
  'deb',
  'rpm',
  'html',
  'htm',
  'xhtml',
  'svg',
  'php',
  'py',
  'rb',
]);

const SUPPORTED_FORMATS: FormatSpec[] = [
  {
    ext: 'pdf',
    mimeType: 'application/pdf',
    kind: 'pdf',
    strategy: 'new-tab',
    expectedSignatures: ['pdf'],
  },
  {
    ext: 'jpg',
    mimeType: 'image/jpeg',
    aliases: ['image/jpg', 'image/pjpeg'],
    kind: 'image',
    strategy: 'image',
    expectedSignatures: ['jpeg'],
  },
  {
    ext: 'jpeg',
    mimeType: 'image/jpeg',
    aliases: ['image/jpg', 'image/pjpeg'],
    kind: 'image',
    strategy: 'image',
    expectedSignatures: ['jpeg'],
  },
  {
    ext: 'png',
    mimeType: 'image/png',
    kind: 'image',
    strategy: 'image',
    expectedSignatures: ['png'],
  },
  {
    ext: 'gif',
    mimeType: 'image/gif',
    kind: 'image',
    strategy: 'image',
    expectedSignatures: ['gif'],
  },
  {
    ext: 'webp',
    mimeType: 'image/webp',
    kind: 'image',
    strategy: 'image',
    expectedSignatures: ['webp'],
  },
  {
    ext: 'txt',
    mimeType: 'text/plain',
    aliases: ['text/plain;charset=utf-8'],
    kind: 'doc',
    strategy: 'text',
    expectedSignatures: ['text'],
  },
  {
    ext: 'csv',
    mimeType: 'text/csv',
    aliases: ['application/csv', 'application/vnd.ms-excel', 'text/plain'],
    kind: 'sheet',
    strategy: 'text',
    expectedSignatures: ['text'],
  },
  {
    ext: 'docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    kind: 'doc',
    strategy: 'download',
    expectedSignatures: ['zip-container'],
  },
  {
    ext: 'xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    kind: 'sheet',
    strategy: 'download',
    expectedSignatures: ['zip-container'],
  },
  {
    ext: 'pptx',
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    kind: 'doc',
    strategy: 'download',
    expectedSignatures: ['zip-container'],
  },
  {
    ext: 'doc',
    mimeType: 'application/msword',
    kind: 'doc',
    strategy: 'download',
    expectedSignatures: ['ole2'],
  },
  {
    ext: 'xls',
    mimeType: 'application/vnd.ms-excel',
    kind: 'sheet',
    strategy: 'download',
    expectedSignatures: ['ole2'],
  },
  {
    ext: 'ppt',
    mimeType: 'application/vnd.ms-powerpoint',
    kind: 'doc',
    strategy: 'download',
    expectedSignatures: ['ole2'],
  },
  {
    ext: 'zip',
    mimeType: 'application/zip',
    aliases: ['application/x-zip-compressed', 'multipart/x-zip'],
    kind: 'doc',
    strategy: 'download',
    expectedSignatures: ['zip-container'],
  },
  {
    ext: 'odt',
    mimeType: 'application/vnd.oasis.opendocument.text',
    kind: 'doc',
    strategy: 'download',
    expectedSignatures: ['zip-container'],
  },
  {
    ext: 'ods',
    mimeType: 'application/vnd.oasis.opendocument.spreadsheet',
    kind: 'sheet',
    strategy: 'download',
    expectedSignatures: ['zip-container'],
  },
  {
    ext: 'json',
    mimeType: 'application/json',
    aliases: ['text/json', 'text/plain'],
    kind: 'doc',
    strategy: 'text',
    expectedSignatures: ['text'],
  },
  {
    ext: 'md',
    mimeType: 'text/markdown',
    aliases: ['text/plain'],
    kind: 'doc',
    strategy: 'text',
    expectedSignatures: ['text'],
  },
  {
    ext: 'rtf',
    mimeType: 'application/rtf',
    aliases: ['text/rtf'],
    kind: 'doc',
    strategy: 'download',
    expectedSignatures: ['text'],
  },
];

const FORMAT_BY_EXT = new Map<string, FormatSpec>(
  SUPPORTED_FORMATS.map((spec) => [spec.ext, spec])
);

export function extractFileExtension(filename: string): string {
  const clean = filename.trim();
  const lastDot = clean.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === clean.length - 1) return '';
  return clean.slice(lastDot + 1).toLowerCase();
}

/**
 * Validates and sanitizes original filename against path traversal and control characters,
 * while preserving accents and spaces for display/download, and generating an ASCII-safe storage name.
 */
export function validateAndSanitizeFilename(rawName: string): {
  originalName: string;
  storageName: string;
  extension: string;
} {
  if (typeof rawName !== 'string' || rawName.trim().length === 0) {
    throw new AttachmentError(
      'FILENAME_UNSAFE',
      'Il nome del file allegato non può essere vuoto.'
    );
  }

  // Block null bytes, path separators, traversal sequences, and control characters
  if (
    rawName.includes('\0') ||
    rawName.includes('..') ||
    rawName.includes('/') ||
    rawName.includes('\\') ||
    /[\x00-\x1f\x7f]/.test(rawName)
  ) {
    throw new AttachmentError(
      'FILENAME_UNSAFE',
      'Nome file non valido: rilevati caratteri non consentiti o percorso non sicuro.'
    );
  }

  // Strip Windows reserved characters if present while keeping Unicode letters/accents/spaces
  const sanitizedOriginal = rawName
    .trim()
    .replace(/[<>:"|?*]/g, '_')
    .replace(/\s+/g, ' ');

  if (!sanitizedOriginal || sanitizedOriginal === '.' || sanitizedOriginal === '..') {
    throw new AttachmentError(
      'FILENAME_UNSAFE',
      'Il nome del file non è valido.'
    );
  }

  const originalName = sanitizedOriginal.slice(0, MAX_ATTACHMENT_NAME_LENGTH);
  const extension = extractFileExtension(originalName);

  const storageName = toSafeStorageFilename(originalName);
  return { originalName, storageName, extension };
}

export function toSafeStorageFilename(originalName: string): string {
  const ext = extractFileExtension(originalName);
  const baseWithoutExt = ext
    ? originalName.slice(0, -(ext.length + 1))
    : originalName;

  const asciiBase = baseWithoutExt
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, Math.max(12, MAX_STORAGE_NAME_LENGTH - (ext ? ext.length + 1 : 0)));

  const safeBase = asciiBase || 'allegato';
  const safeExt = ext.replace(/[^a-z0-9]/g, '');
  return safeExt ? `${safeBase}.${safeExt}` : safeBase;
}

/**
 * Inspects file magic bytes without modifying or copying the underlying buffer.
 */
export function detectBinarySignature(bytes: Uint8Array): BinarySignature {
  if (bytes.byteLength === 0) return 'unknown';

  // Executable signatures (PE/MZ, ELF, Mach-O, Shebang) must always be blocked
  if (bytes.byteLength >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) {
    return 'executable';
  }
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x7f &&
    bytes[1] === 0x45 &&
    bytes[2] === 0x4c &&
    bytes[3] === 0x46
  ) {
    return 'executable';
  }
  if (
    bytes.byteLength >= 4 &&
    ((bytes[0] === 0xfe && bytes[1] === 0xed && bytes[2] === 0xfa && (bytes[3] === 0xce || bytes[3] === 0xcf)) ||
      (bytes[0] === 0xcf && bytes[1] === 0xfa && bytes[2] === 0xed && bytes[3] === 0xfe))
  ) {
    return 'executable';
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0x23 && bytes[1] === 0x21) {
    return 'executable';
  }

  // PDF: %PDF-
  if (
    bytes.byteLength >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ) {
    return 'pdf';
  }

  // JPEG: FF D8 FF
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'png';
  }

  // GIF: GIF87a or GIF89a
  if (
    bytes.byteLength >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'gif';
  }

  // WEBP: RIFF....WEBP
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'webp';
  }

  // ZIP / OOXML / ODF containers: PK\x03\x04, PK\x05\x06, PK\x07\x08
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) ||
      (bytes[2] === 0x05 && bytes[3] === 0x06) ||
      (bytes[2] === 0x07 && bytes[3] === 0x08))
  ) {
    return 'zip-container';
  }

  // Legacy MS Office OLE2 Compound File: D0 CF 11 E0 A1 B1 1A E1
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0xd0 &&
    bytes[1] === 0xcf &&
    bytes[2] === 0x11 &&
    bytes[3] === 0xe0 &&
    bytes[4] === 0xa1 &&
    bytes[5] === 0xb1 &&
    bytes[6] === 0x1a &&
    bytes[7] === 0xe1
  ) {
    return 'ole2';
  }

  // Heuristic check for plain text (no NUL or non-whitespace binary control chars)
  const sampleLen = Math.min(bytes.byteLength, 8192);
  let looksBinary = false;
  for (let i = 0; i < sampleLen; i++) {
    const b = bytes[i];
    if (b === 0x00 || (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d)) {
      looksBinary = true;
      break;
    }
  }
  if (!looksBinary) {
    return 'text';
  }

  return 'unknown';
}

/**
 * Validates extension, real magic-byte signature, and declared MIME type.
 * Returns normalized canonical MIME type, AttachmentKind, and preview strategy.
 */
export function validateFileTypeAndBytes(
  rawName: string,
  browserDeclaredMime: string | undefined,
  bytes: Uint8Array
): {
  originalName: string;
  storageName: string;
  extension: string;
  mimeType: string;
  kind: AttachmentKind;
  strategy: AttachmentPreviewStrategy;
  signature: BinarySignature;
} {
  if (bytes.byteLength === 0) {
    throw new AttachmentError(
      'EMPTY_FILE',
      'Il file selezionato è vuoto (0 byte) e non può essere caricato.'
    );
  }
  if (bytes.byteLength > MAX_ATTACHMENT_SIZE_BYTES) {
    throw new AttachmentError(
      'FILE_TOO_LARGE',
      'Il file supera il limite massimo consentito di 25 MB.'
    );
  }

  const { originalName, storageName, extension } = validateAndSanitizeFilename(rawName);

  if (!extension || BLOCKED_EXECUTABLE_EXTENSIONS.has(extension)) {
    throw new AttachmentError(
      'UNSUPPORTED_FORMAT',
      extension
        ? `Il formato ".${extension}" non è consentito per motivi di sicurezza.`
        : 'Il file deve avere un’estensione valida.'
    );
  }

  const signature = detectBinarySignature(bytes);
  if (signature === 'executable') {
    throw new AttachmentError(
      'UNSUPPORTED_FORMAT',
      'Il contenuto del file corrisponde a un eseguibile o script non consentito.'
    );
  }

  const spec = FORMAT_BY_EXT.get(extension);
  if (!spec) {
    throw new AttachmentError(
      'UNSUPPORTED_FORMAT',
      `Formato file ".${extension}" non supportato.`
    );
  }

  if (!spec.expectedSignatures.includes(signature)) {
    throw new AttachmentError(
      'MIME_MISMATCH',
      `Il contenuto binario di "${originalName}" non corrisponde al formato .${extension} dichiarato.`
    );
  }

  // If browser supplied a concrete non-generic MIME type, ensure it doesn't contradict the verified spec
  const normalizedBrowserMime = (browserDeclaredMime ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (
    normalizedBrowserMime &&
    normalizedBrowserMime !== 'application/octet-stream' &&
    normalizedBrowserMime !== spec.mimeType &&
    !(spec.aliases?.includes(normalizedBrowserMime))
  ) {
    // Allow text/plain when browser labels .csv/.md/.json as text/plain, already in aliases.
    // Otherwise reject contradictory MIME spoofing (e.g. image/png claimed for a PDF or EXE).
    throw new AttachmentError(
      'MIME_MISMATCH',
      `MIME type dichiarato (${normalizedBrowserMime}) incoerente con il file .${extension} verificato (${spec.mimeType}).`
    );
  }

  return {
    originalName,
    storageName,
    extension,
    mimeType: spec.mimeType,
    kind: spec.kind,
    strategy: spec.strategy,
    signature,
  };
}

export function inferMimeTypeFromFilename(filename: string): string {
  const ext = extractFileExtension(filename);
  return FORMAT_BY_EXT.get(ext)?.mimeType ?? 'application/octet-stream';
}

export function getPreviewStrategy(
  mimeType: string | undefined,
  filename: string
): AttachmentPreviewStrategy {
  const cleanMime = (mimeType ?? '').split(';')[0].trim().toLowerCase();
  if (cleanMime === 'application/pdf') return 'new-tab';
  if (
    cleanMime === 'image/jpeg' ||
    cleanMime === 'image/jpg' ||
    cleanMime === 'image/png' ||
    cleanMime === 'image/gif' ||
    cleanMime === 'image/webp'
  ) {
    return 'image';
  }
  if (
    cleanMime === 'text/plain' ||
    cleanMime === 'text/csv' ||
    cleanMime === 'application/json' ||
    cleanMime === 'text/markdown'
  ) {
    return 'text';
  }
  const ext = extractFileExtension(filename);
  return FORMAT_BY_EXT.get(ext)?.strategy ?? 'download';
}

export async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
  const hashBytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < hashBytes.length; i++) {
    hex += hashBytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Losslessly encodes raw Uint8Array bytes to Base64 without any UTF-8 text conversion
 * or spread-argument stack overflow on large buffers.
 */
export function encodeBytesToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000; // 32 KB slices
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += CHUNK_SIZE) {
    const end = Math.min(offset + CHUNK_SIZE, bytes.byteLength);
    let sliceStr = '';
    for (let i = offset; i < end; i++) {
      sliceStr += String.fromCharCode(bytes[i]);
    }
    parts.push(sliceStr);
  }
  return globalThis.btoa(parts.join(''));
}

/**
 * Decodes a Base64 string into exact raw Uint8Array bytes without UTF-8 string conversion.
 */
export function decodeBase64ToBytes(base64Input: string): Uint8Array {
  const clean = base64Input.replace(/\s+/g, '');
  if (!clean || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean) || clean.length % 4 !== 0) {
    throw new AttachmentError(
      'CORRUPTED_INTEGRITY',
      'I dati Base64 dell’allegato storico non sono validi.'
    );
  }

  let binaryString: string;
  try {
    binaryString = globalThis.atob(clean);
  } catch (err) {
    throw new AttachmentError(
      'CORRUPTED_INTEGRITY',
      'Impossibile decodificare i byte Base64 dell’allegato.',
      err
    );
  }

  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes;
}

/**
 * Decodes legacy Data URI or raw Base64 attachment payloads back to exact original bytes.
 */
export function decodeLegacyPayloadToBytes(attachment: Attachment): {
  bytes: Uint8Array;
  mimeType: string;
} {
  const payload = attachment.dataUrl?.trim();
  if (!payload) {
    throw new AttachmentError(
      'NO_BINARY_DATA',
      'Questo allegato non contiene dati binari archiviati.'
    );
  }

  if (payload.startsWith('data:')) {
    const commaIdx = payload.indexOf(',');
    if (commaIdx === -1) {
      throw new AttachmentError(
        'CORRUPTED_INTEGRITY',
        'Data URI allegato malformato.'
      );
    }
    const header = payload.slice(5, commaIdx);
    const body = payload.slice(commaIdx + 1);
    const isBase64 = /;base64/i.test(header);
    const headerMime = header.split(';')[0]?.trim().toLowerCase();
    const resolvedMime =
      headerMime ||
      attachment.mimeType ||
      inferMimeTypeFromFilename(attachment.originalName ?? attachment.name);

    const bytes = isBase64
      ? decodeBase64ToBytes(body)
      : new TextEncoder().encode(decodeURIComponent(body));

    if (bytes.byteLength === 0) {
      throw new AttachmentError('EMPTY_FILE', 'Il file decodificato risulta vuoto.');
    }
    return { bytes, mimeType: resolvedMime };
  }

  // Raw Base64 legacy string without "data:" prefix
  const bytes = decodeBase64ToBytes(payload);
  if (bytes.byteLength === 0) {
    throw new AttachmentError('EMPTY_FILE', 'Il file decodificato risulta vuoto.');
  }
  return {
    bytes,
    mimeType:
      attachment.mimeType ||
      inferMimeTypeFromFilename(attachment.originalName ?? attachment.name),
  };
}

export function attachmentHasBinarySource(attachment: Attachment): boolean {
  return Boolean(
    attachment.pendingUpload ||
      attachment.storagePath ||
      (attachment.storageMode === 'firestore-chunks' &&
        typeof attachment.chunkCount === 'number' &&
        attachment.chunkCount > 0) ||
      (attachment.dataUrl && attachment.dataUrl.trim().length > 0)
  );
}

export function extractFirebaseErrorCode(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') return code.toLowerCase();
  }
  const msg = err instanceof Error ? err.message : String(err);
  const match = msg.match(/\b(storage|firestore|auth)\/[a-z0-9-]+\b/i);
  if (match) return match[0].toLowerCase();
  if (msg.toLowerCase().includes('permission-denied') || msg.toLowerCase().includes('missing or insufficient permissions')) {
    return 'permission-denied';
  }
  if (msg.toLowerCase().includes('unavailable')) {
    return 'unavailable';
  }
  return '';
}

export function mapFirestoreAttachmentError(
  err: unknown,
  filename?: string
): AttachmentError {
  if (err instanceof AttachmentError) return err;
  const code = extractFirebaseErrorCode(err);
  const rawMessage = err instanceof Error ? err.message : String(err);
  const lower = `${code} ${rawMessage}`.toLowerCase();
  const label = filename ? `"${filename}"` : 'dell’allegato';

  if (lower.includes('unauthenticated') || lower.includes('auth/user-token-expired') || lower.includes('auth/id-token-expired')) {
    return new AttachmentError(
      'SESSION_EXPIRED',
      'Sessione scaduta. Effettua nuovamente l’accesso per salvare l’allegato.',
      err
    );
  }
  if (lower.includes('permission-denied') || lower.includes('missing or insufficient permissions')) {
    return new AttachmentError(
      'UNAUTHORIZED',
      `Permesso negato su Firestore durante il salvataggio dei metadati ${label}.`,
      err
    );
  }
  if (lower.includes('resource-exhausted') || lower.includes('quota')) {
    return new AttachmentError(
      'QUOTA_EXCEEDED',
      'Quota Firestore superata durante il salvataggio delle informazioni dell’allegato.',
      err
    );
  }
  if (
    lower.includes('unavailable') ||
    lower.includes('deadline-exceeded') ||
    lower.includes('offline') ||
    lower.includes('network') ||
    lower.includes('failed to fetch')
  ) {
    return new AttachmentError(
      'NETWORK_ERROR',
      `Connessione assente o instabile: impossibile salvare i metadati ${label} su Firestore.`,
      err
    );
  }
  if (lower.includes('not-found')) {
    return new AttachmentError(
      'NOT_FOUND',
      'L’attività di destinazione non esiste più su Firestore.',
      err
    );
  }

  return new AttachmentError(
    'FIRESTORE_SAVE_FAILED',
    `File caricato ma salvataggio informazioni ${label} su Firestore non riuscito. Nessun allegato incompleto è stato salvato.`,
    err
  );
}

