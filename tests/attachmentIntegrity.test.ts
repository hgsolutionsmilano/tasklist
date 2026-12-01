import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cloneAttachmentForDuplication,
  deleteAttachmentBinary,
  downloadAttachment,
  fetchAttachmentBytes,
  loadAttachmentPreview,
  prepareAttachmentFile,
  StorageDriver,
  StorageObjectMetadata,
  uploadPreparedAttachment,
} from '../src/services/attachmentService';
import { Attachment } from '../src/types';
import {
  AttachmentError,
  AttachmentLogEntry,
  computeSha256Hex,
  getPreviewStrategy,
  MAX_ATTACHMENT_SIZE_BYTES,
  subscribeAttachmentLogs,
} from '../src/utils/attachmentUtils';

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

function createInMemoryStorageDriver(): {
  driver: StorageDriver;
  objects: Map<string, { bytes: Uint8Array; meta: StorageObjectMetadata }>;
} {
  const objects = new Map<string, { bytes: Uint8Array; meta: StorageObjectMetadata }>();
  const driver: StorageDriver = {
    async uploadBytes(path, bytes, metadata) {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const meta: StorageObjectMetadata = {
        size: copy.byteLength,
        contentType: metadata.contentType,
        contentDisposition: metadata.contentDisposition,
        customMetadata: metadata.customMetadata,
      };
      objects.set(path, { bytes: copy, meta });
      return meta;
    },
    async getBytes(path) {
      const item = objects.get(path);
      if (!item) {
        const err = new Error('storage/object-not-found') as Error & { code: string };
        err.code = 'storage/object-not-found';
        throw err;
      }
      const copy = new Uint8Array(item.bytes.byteLength);
      copy.set(item.bytes);
      return copy;
    },
    async getMetadata(path) {
      const item = objects.get(path);
      if (!item) {
        const err = new Error('storage/object-not-found') as Error & { code: string };
        err.code = 'storage/object-not-found';
        throw err;
      }
      return item.meta;
    },
    async deleteObject(path) {
      if (!objects.has(path)) {
        const err = new Error('storage/object-not-found') as Error & { code: string };
        err.code = 'storage/object-not-found';
        throw err;
      }
      objects.delete(path);
    },
  };
  return { driver, objects };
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

function bytesFromAscii(str: string): Uint8Array {
  return new TextEncoder().encode(str);
}

// Binary fixtures with real magic bytes and arbitrary binary payloads (including 0x00, 0x80..0xFF)
const BINARY_TAIL = new Uint8Array([
  0x00, 0x01, 0x7f, 0x80, 0x99, 0xab, 0xcd, 0xef, 0xff, 0x0d, 0x0a, 0x42,
]);

const FIXTURES: Array<{
  label: string;
  filename: string;
  browserMime: string;
  expectedMime: string;
  expectedStrategy: 'new-tab' | 'image' | 'text' | 'download';
  bytes: Uint8Array;
}> = [
  {
    label: 'PDF',
    filename: 'Fattura_Novembre.pdf',
    browserMime: 'application/pdf',
    expectedMime: 'application/pdf',
    expectedStrategy: 'new-tab',
    bytes: concatBytes(bytesFromAscii('%PDF-1.7\n%'), BINARY_TAIL, bytesFromAscii('\n%%EOF')),
  },
  {
    label: 'JPG',
    filename: 'Ricevuta_Foto.jpg',
    browserMime: 'image/jpeg',
    expectedMime: 'image/jpeg',
    expectedStrategy: 'image',
    bytes: concatBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), BINARY_TAIL, new Uint8Array([0xff, 0xd9])),
  },
  {
    label: 'PNG',
    filename: 'Grafico_KPI.png',
    browserMime: 'image/png',
    expectedMime: 'image/png',
    expectedStrategy: 'image',
    bytes: concatBytes(
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      BINARY_TAIL
    ),
  },
  {
    label: 'GIF',
    filename: 'Animazione.gif',
    browserMime: 'image/gif',
    expectedMime: 'image/gif',
    expectedStrategy: 'image',
    bytes: concatBytes(bytesFromAscii('GIF89a'), BINARY_TAIL),
  },
  {
    label: 'WEBP',
    filename: 'Anteprima.webp',
    browserMime: 'image/webp',
    expectedMime: 'image/webp',
    expectedStrategy: 'image',
    bytes: concatBytes(
      bytesFromAscii('RIFF'),
      new Uint8Array([0x24, 0x00, 0x00, 0x00]),
      bytesFromAscii('WEBP'),
      BINARY_TAIL
    ),
  },
  {
    label: 'DOCX (empty browser MIME)',
    filename: 'Contratto_Consulenza.docx',
    browserMime: '',
    expectedMime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    expectedStrategy: 'download',
    bytes: concatBytes(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), BINARY_TAIL),
  },
  {
    label: 'XLSX (octet-stream browser MIME)',
    filename: 'Budget_2026.xlsx',
    browserMime: 'application/octet-stream',
    expectedMime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    expectedStrategy: 'download',
    bytes: concatBytes(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), BINARY_TAIL),
  },
  {
    label: 'ZIP',
    filename: 'Archivio_Documenti.zip',
    browserMime: 'application/x-zip-compressed',
    expectedMime: 'application/zip',
    expectedStrategy: 'download',
    bytes: concatBytes(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), BINARY_TAIL),
  },
  {
    label: 'TXT',
    filename: 'Appunti_Riunione.txt',
    browserMime: 'text/plain',
    expectedMime: 'text/plain',
    expectedStrategy: 'text',
    bytes: new TextEncoder().encode('Verbale riunione Q4 — Priorità: attività ricorrenti & allegati € 1.250,00.\n'),
  },
  {
    label: 'CSV',
    filename: 'Spese_Mensili.csv',
    browserMime: 'application/vnd.ms-excel',
    expectedMime: 'text/csv',
    expectedStrategy: 'text',
    bytes: new TextEncoder().encode('Voce;Importo;Note\nAffitto;1250,00;Attività mensile èàìòù\n'),
  },
];

test('SHA-256 byte-for-byte integrity roundtrip across all supported formats', async () => {
  const { driver } = createInMemoryStorageDriver();
  const uid = 'user-uid-123';
  const taskId = 'task-abc-1';

  for (const fx of FIXTURES) {
    const originalHash = await computeSha256Hex(fx.bytes);
    const file = makeMockFile(fx.filename, fx.bytes, fx.browserMime);

    const prepared = await prepareAttachmentFile(file);
    assert.equal(prepared.sha256, originalHash, `${fx.label}: prepared sha256 mismatch`);
    assert.equal(prepared.sizeBytes, fx.bytes.byteLength, `${fx.label}: size mismatch`);
    assert.equal(prepared.mimeType, fx.expectedMime, `${fx.label}: MIME mismatch`);
    assert.equal(prepared.originalName, fx.filename, `${fx.label}: name mismatch`);

    const storedMetadata = await uploadPreparedAttachment(uid, taskId, prepared, driver);
    assert.ok(
      storedMetadata.storagePath?.startsWith(`users/${uid}/tasks/${taskId}/attachments/${prepared.id}/`),
      `${fx.label}: unexpected storagePath`
    );

    const retrieved = await fetchAttachmentBytes(storedMetadata, uid, driver);
    const retrievedHash = await computeSha256Hex(retrieved.bytes);

    assert.equal(retrievedHash, originalHash, `${fx.label}: downloaded SHA-256 mismatch`);
    assert.equal(retrieved.sizeBytes, fx.bytes.byteLength, `${fx.label}: downloaded size mismatch`);
    assert.equal(retrieved.mimeType, fx.expectedMime, `${fx.label}: downloaded MIME mismatch`);
    assert.equal(retrieved.originalName, fx.filename, `${fx.label}: downloaded filename mismatch`);
    assert.equal(
      Buffer.compare(Buffer.from(retrieved.bytes), Buffer.from(fx.bytes)),
      0,
      `${fx.label}: raw byte buffer differs`
    );
    assert.equal(
      getPreviewStrategy(retrieved.mimeType, retrieved.originalName),
      fx.expectedStrategy,
      `${fx.label}: preview strategy mismatch`
    );
  }
});

test('Preserves accented characters and spaces in original filename while using ASCII-safe storageName', async () => {
  const { driver } = createInMemoryStorageDriver();
  const pdfBytes = concatBytes(bytesFromAscii('%PDF-1.4\n'), BINARY_TAIL);
  const originalHash = await computeSha256Hex(pdfBytes);

  const specialNames = [
    'Relazione attività Q4 èàìòù.pdf',
    'Budget Finale 2026 (versione definitiva).pdf',
  ];

  for (const name of specialNames) {
    const prepared = await prepareAttachmentFile(makeMockFile(name, pdfBytes, 'application/pdf'));
    assert.equal(prepared.originalName, name);
    assert.match(prepared.storageName, /^[a-zA-Z0-9._-]+$/);
    assert.ok(prepared.storageName.endsWith('.pdf'));

    const meta = await uploadPreparedAttachment('uid1', 'task1', prepared, driver);
    const retrieved = await fetchAttachmentBytes(meta, 'uid1', driver);
    assert.equal(retrieved.originalName, name);
    assert.equal(await computeSha256Hex(retrieved.bytes), originalHash);
  }
});

test('Distinct open/preview vs download does not alter TXT/CSV original bytes', async () => {
  const { driver } = createInMemoryStorageDriver();
  const csvBytes = new TextEncoder().encode('Data;Descrizione;Totale\r\n2026-12-01;Caffè;2,50\r\n');
  const expectedHash = await computeSha256Hex(csvBytes);

  const prepared = await prepareAttachmentFile(makeMockFile('spese.csv', csvBytes, 'text/csv'));
  const meta = await uploadPreparedAttachment('uid1', 'task1', prepared, driver);

  const preview = await loadAttachmentPreview(meta, 'uid1', driver);
  assert.equal(preview.strategy, 'text');
  assert.equal(preview.isDemoPreviewOnly, false);
  assert.ok(preview.textContent?.includes('Caffè'));
  preview.cleanup();

  // Original bytes on Storage remain byte-for-byte identical (including CRLF)
  const retrieved = await fetchAttachmentBytes(meta, 'uid1', driver);
  assert.equal(await computeSha256Hex(retrieved.bytes), expectedHash);
});

test('Rejects empty files, oversized files (>25MB), unsafe filenames, and spoofed/executable files', async () => {
  // Empty 0-byte file
  await assert.rejects(
    () => prepareAttachmentFile(makeMockFile('vuoto.pdf', new Uint8Array(0), 'application/pdf')),
    (err: unknown) => err instanceof AttachmentError && err.code === 'EMPTY_FILE'
  );

  // Oversized file (> 25 MB) without allocating a full 26MB string; sparse Uint8Array works cleanly
  const oversized = new Uint8Array(MAX_ATTACHMENT_SIZE_BYTES + 1);
  oversized.set(bytesFromAscii('%PDF-1.7'), 0);
  await assert.rejects(
    () => prepareAttachmentFile(makeMockFile('enorme.pdf', oversized, 'application/pdf')),
    (err: unknown) => err instanceof AttachmentError && err.code === 'FILE_TOO_LARGE'
  );

  // Path traversal & null byte filenames
  const pdfBytes = bytesFromAscii('%PDF-1.7\nok');
  for (const unsafeName of ['../../etc/passwd.pdf', 'dir\\evil.pdf', 'bad\0file.pdf']) {
    await assert.rejects(
      () => prepareAttachmentFile(makeMockFile(unsafeName, pdfBytes, 'application/pdf')),
      (err: unknown) => err instanceof AttachmentError && err.code === 'FILENAME_UNSAFE'
    );
  }

  // Executable disguised as PDF (MZ header)
  const exeBytes = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]);
  await assert.rejects(
    () => prepareAttachmentFile(makeMockFile('fattura.pdf', exeBytes, 'application/pdf')),
    (err: unknown) => err instanceof AttachmentError && err.code === 'UNSUPPORTED_FORMAT'
  );

  // PDF disguised with .png extension
  await assert.rejects(
    () => prepareAttachmentFile(makeMockFile('finta_immagine.png', pdfBytes, 'image/png')),
    (err: unknown) => err instanceof AttachmentError && err.code === 'MIME_MISMATCH'
  );

  // Contradictory browser MIME
  await assert.rejects(
    () => prepareAttachmentFile(makeMockFile('documento.pdf', pdfBytes, 'image/jpeg')),
    (err: unknown) => err instanceof AttachmentError && err.code === 'MIME_MISMATCH'
  );
});

test('Handles network errors, missing files, corrupted bytes, and unauthorized users safely', async () => {
  const { driver, objects } = createInMemoryStorageDriver();
  const pdfBytes = concatBytes(bytesFromAscii('%PDF-1.7\n'), BINARY_TAIL);
  const prepared = await prepareAttachmentFile(makeMockFile('doc.pdf', pdfBytes, 'application/pdf'));
  const stored = await uploadPreparedAttachment('ownerA', 'task1', prepared, driver);

  // 1. Cross-user unauthorized read blocked
  await assert.rejects(
    () => fetchAttachmentBytes(stored, 'attackerB', driver),
    (err: unknown) => err instanceof AttachmentError && err.code === 'UNAUTHORIZED'
  );

  // 2. Tampered storagePath mismatch blocked
  await assert.rejects(
    () =>
      fetchAttachmentBytes(
        {
          ...stored,
          uid: 'attackerB',
          storagePath: 'users/ownerA/tasks/task1/attachments/att1/doc.pdf',
        },
        'attackerB',
        driver
      ),
    (err: unknown) => err instanceof AttachmentError && err.code === 'UNAUTHORIZED'
  );

  // 3. Corrupted Storage byte detected via SHA-256 verification
  const storedObj = objects.get(stored.storagePath!)!;
  storedObj.bytes[storedObj.bytes.length - 1] ^= 0xff;
  await assert.rejects(
    () => fetchAttachmentBytes(stored, 'ownerA', driver),
    (err: unknown) => err instanceof AttachmentError && err.code === 'CORRUPTED_INTEGRITY'
  );

  // 4. Missing file on Storage
  await deleteAttachmentBinary('ownerA', stored.id, stored.storagePath, driver);
  await assert.rejects(
    () => fetchAttachmentBytes(stored, 'ownerA', driver),
    (err: unknown) => err instanceof AttachmentError && err.code === 'NOT_FOUND'
  );

  // 5. Network failure on upload
  const failingDriver: StorageDriver = {
    ...driver,
    async uploadBytes() {
      const err = new Error('storage/retry-limit-exceeded') as Error & { code: string };
      err.code = 'storage/retry-limit-exceeded';
      throw err;
    },
  };
  await assert.rejects(
    () => uploadPreparedAttachment('ownerA', 'task1', prepared, failingDriver),
    (err: unknown) => err instanceof AttachmentError && err.code === 'NETWORK_ERROR'
  );
});

test('Backwards compatibility: decodes legacy Base64 Data URI, pure Base64, and handles metadata-only seed attachments', async () => {
  const originalBytes = concatBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), BINARY_TAIL);
  const expectedHash = await computeSha256Hex(originalBytes);
  const b64 = Buffer.from(originalBytes).toString('base64');

  // Legacy Data URI
  const legacyDataUriAtt: Attachment = {
    id: 'legacy-1',
    uid: 'ownerA',
    name: 'old_image.png',
    sizeBytes: originalBytes.byteLength,
    sizeLabel: '1 KB',
    kind: 'image',
    dataUrl: `data:image/png;base64,${b64}`,
  };
  const decoded1 = await fetchAttachmentBytes(legacyDataUriAtt, 'ownerA');
  assert.equal(decoded1.source, 'legacy-data-uri');
  assert.equal(await computeSha256Hex(decoded1.bytes), expectedHash);
  assert.equal(decoded1.mimeType, 'image/png');

  // Legacy pure Base64 (no data: prefix)
  const legacyRawBase64Att: Attachment = {
    id: 'legacy-2',
    uid: 'ownerA',
    name: 'old_raw.png',
    sizeBytes: originalBytes.byteLength,
    sizeLabel: '1 KB',
    kind: 'image',
    dataUrl: b64,
  };
  const decoded2 = await fetchAttachmentBytes(legacyRawBase64Att, 'ownerA');
  assert.equal(await computeSha256Hex(decoded2.bytes), expectedHash);

  // Legacy metadata-only seed item: rejects fake binary download, renders clean preview note
  const seedAtt: Attachment = {
    id: 'att-f1',
    uid: 'ownerA',
    name: 'Fattura_Nov2026_042.pdf',
    sizeLabel: '480 KB',
    kind: 'pdf',
    previewText: 'Fattura n. 042/2026 — Anteprima dimostrativa.',
  };
  await assert.rejects(
    () => fetchAttachmentBytes(seedAtt, 'ownerA'),
    (err: unknown) => err instanceof AttachmentError && err.code === 'NO_BINARY_DATA'
  );
  const preview = await loadAttachmentPreview(seedAtt, 'ownerA');
  assert.equal(preview.isDemoPreviewOnly, true);
  assert.ok(preview.textContent?.includes('Fattura n. 042/2026'));
});

test('Task duplication clones Storage binary bytes independently without corruption', async () => {
  const { driver } = createInMemoryStorageDriver();
  const xlsxBytes = concatBytes(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), BINARY_TAIL);
  const expectedHash = await computeSha256Hex(xlsxBytes);

  const prepared = await prepareAttachmentFile(makeMockFile('Budget Q4.xlsx', xlsxBytes));
  const original = await uploadPreparedAttachment('uid1', 'task-orig', prepared, driver);

  const cloned = await cloneAttachmentForDuplication(original, 'uid1', driver);
  assert.ok(cloned.prepared);
  assert.notEqual(cloned.prepared!.id, original.id);

  const reuploaded = await uploadPreparedAttachment('uid1', 'task-copy', cloned.prepared!, driver);
  // Delete original binary; duplicated task binary must remain intact!
  await deleteAttachmentBinary('uid1', original.id, original.storagePath, driver);

  const retrievedCopy = await fetchAttachmentBytes(reuploaded, 'uid1', driver);
  assert.equal(await computeSha256Hex(retrievedCopy.bytes), expectedHash);
});

test('Diagnostic logging records metadata only and never logs file bytes or sensitive secrets', async () => {
  const logs: AttachmentLogEntry[] = [];
  const unsub = subscribeAttachmentLogs((entry) => logs.push(entry));
  try {
    const secretPayloadText = 'CONFIDENTIAL_TOKEN_DO_NOT_LOG_12345';
    const txtBytes = new TextEncoder().encode(secretPayloadText);
    await prepareAttachmentFile(makeMockFile('note.txt', txtBytes, 'text/plain'));
    assert.ok(logs.length > 0);
    const serialized = JSON.stringify(logs);
    assert.equal(serialized.includes(secretPayloadText), false);
    assert.ok(logs[0].attachmentId);
    assert.equal(logs[0].operation, 'validate');
    assert.equal(logs[0].sizeBytes, txtBytes.byteLength);
    assert.equal(logs[0].mimeType, 'text/plain');
    assert.equal(logs[0].outcome, 'success');
  } finally {
    unsub();
  }
});

function installMockBrowserDownloadHarness() {
  const capturedDownloads: Array<{
    filename: string;
    blob: Blob;
    objectUrl: string;
  }> = [];
  const blobByUrl = new Map<string, Blob>();
  let urlCounter = 0;

  const prevDocument = (globalThis as Record<string, unknown>).document;
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevCreateObjectURL = URL.createObjectURL;
  const prevRevokeObjectURL = URL.revokeObjectURL;

  URL.createObjectURL = ((blob: Blob) => {
    urlCounter += 1;
    const url = `blob:test-download-${urlCounter}`;
    blobByUrl.set(url, blob);
    return url;
  }) as typeof URL.createObjectURL;

  URL.revokeObjectURL = ((url: string) => {
    blobByUrl.delete(url);
  }) as typeof URL.revokeObjectURL;

  (globalThis as Record<string, unknown>).window = {
    setTimeout: (() => 1) as unknown as typeof window.setTimeout,
  };

  (globalThis as Record<string, unknown>).document = {
    body: {
      appendChild: () => undefined,
      removeChild: () => undefined,
    },
    createElement: (tag: string) => {
      if (tag !== 'a') throw new Error(`Unexpected tag ${tag}`);
      const anchor = {
        href: '',
        download: '',
        rel: '',
        style: { display: '' },
        click() {
          const blob = blobByUrl.get(this.href);
          if (!blob) throw new Error('Missing Blob for download URL');
          capturedDownloads.push({
            filename: this.download,
            blob,
            objectUrl: this.href,
          });
        },
      };
      return anchor;
    },
  };

  return {
    capturedDownloads,
    restore() {
      URL.createObjectURL = prevCreateObjectURL;
      URL.revokeObjectURL = prevRevokeObjectURL;
      if (prevDocument === undefined) {
        delete (globalThis as Record<string, unknown>).document;
      } else {
        (globalThis as Record<string, unknown>).document = prevDocument;
      }
      if (prevWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = prevWindow;
      }
    },
  };
}

test('PDF & multi-format downloadAction preserves exact extension (.pdf, never .txt), MIME, Content-Disposition, and SHA-256', async () => {
  const { driver, objects } = createInMemoryStorageDriver();
  const harness = installMockBrowserDownloadHarness();

  try {
    const targetFormats = [
      {
        filename: 'Documento attività Q4 (èàìòù).pdf',
        browserMime: 'application/pdf',
        expectedMime: 'application/pdf',
        expectedExt: '.pdf',
        bytes: concatBytes(
          bytesFromAscii('%PDF-1.7\n%'),
          BINARY_TAIL,
          bytesFromAscii('\n%%EOF')
        ),
      },
      {
        filename: 'Scansione_Fattura.PDF',
        browserMime: 'text/plain', // Browser mislabeling a real %PDF- file
        expectedMime: 'application/pdf',
        expectedExt: '.PDF',
        bytes: concatBytes(
          new Uint8Array([0xef, 0xbb, 0xbf]), // UTF-8 BOM before %PDF-
          bytesFromAscii('%PDF-1.5\n'),
          BINARY_TAIL
        ),
      },
      {
        filename: 'Foto_Ricevuta.jpg',
        browserMime: 'image/jpeg',
        expectedMime: 'image/jpeg',
        expectedExt: '.jpg',
        bytes: concatBytes(
          new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
          BINARY_TAIL,
          new Uint8Array([0xff, 0xd9])
        ),
      },
      {
        filename: 'Screenshot_App.png',
        browserMime: 'image/png',
        expectedMime: 'image/png',
        expectedExt: '.png',
        bytes: concatBytes(
          new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          BINARY_TAIL
        ),
      },
      {
        filename: 'Contratto_Finale.docx',
        browserMime: '',
        expectedMime:
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        expectedExt: '.docx',
        bytes: concatBytes(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), BINARY_TAIL),
      },
      {
        filename: 'Foglio_Budget.xlsx',
        browserMime: 'application/octet-stream',
        expectedMime:
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        expectedExt: '.xlsx',
        bytes: concatBytes(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), BINARY_TAIL),
      },
      {
        filename: 'Note_Testuali.txt',
        browserMime: 'text/plain',
        expectedMime: 'text/plain',
        expectedExt: '.txt',
        bytes: new TextEncoder().encode('Contenuto testuale legittimo € 100.\n'),
      },
    ];

    for (const item of targetFormats) {
      const originalSha = await computeSha256Hex(item.bytes);
      const prepared = await prepareAttachmentFile(
        makeMockFile(item.filename, item.bytes, item.browserMime)
      );
      assert.equal(prepared.mimeType, item.expectedMime);
      assert.equal(prepared.originalName, item.filename);

      const stored = await uploadPreparedAttachment(
        'uid-dl',
        'task-dl',
        prepared,
        driver
      );
      const storedObj = objects.get(stored.storagePath!)!;
      assert.equal(storedObj.meta.contentType, item.expectedMime);
      assert.ok(
        storedObj.meta.contentDisposition?.startsWith('attachment; filename="'),
        `${item.filename}: missing attachment Content-Disposition`
      );
      assert.ok(
        storedObj.meta.contentDisposition?.includes("filename*=UTF-8''"),
        `${item.filename}: missing RFC 5987 UTF-8 filename*`
      );

      const retrieved = await downloadAttachment(stored, 'uid-dl', driver);
      const dl = harness.capturedDownloads[harness.capturedDownloads.length - 1];

      assert.equal(dl.filename, item.filename);
      assert.ok(dl.filename.endsWith(item.expectedExt));
      if (item.expectedExt.toLowerCase() === '.pdf') {
        assert.equal(dl.filename.toLowerCase().endsWith('.txt'), false);
        assert.equal(dl.blob.type, 'application/pdf');
        const downloadedBytes = new Uint8Array(await dl.blob.arrayBuffer());
        assert.ok(
          new TextDecoder('ascii').decode(downloadedBytes.subarray(0, 16)).includes('%PDF-')
        );
      } else {
        assert.equal(dl.blob.type, item.expectedMime);
      }

      const downloadedBytes = new Uint8Array(await dl.blob.arrayBuffer());
      const downloadedSha = await computeSha256Hex(downloadedBytes);
      assert.equal(downloadedSha, originalSha);
      assert.equal(retrieved.sha256, originalSha);
    }
  } finally {
    harness.restore();
  }
});

test('Historical mis-labeled PDF attachments (text/plain MIME or .pdf.txt) recover as .pdf while genuine .txt stays .txt', async () => {
  const { driver } = createInMemoryStorageDriver();
  const harness = installMockBrowserDownloadHarness();

  try {
    const pdfBytes = concatBytes(
      bytesFromAscii('%PDF-1.7\n%'),
      BINARY_TAIL,
      bytesFromAscii('\n%%EOF')
    );
    const pdfSha = await computeSha256Hex(pdfBytes);
    const pdfB64 = Buffer.from(pdfBytes).toString('base64');

    // Historical inline Data URI saved with text/plain MIME and spurious .pdf.txt name
    const legacyBadPdf: Attachment = {
      id: 'hist-pdf-1',
      uid: 'ownerA',
      name: 'Report_Storico.pdf.txt',
      originalName: 'Report_Storico.pdf.txt',
      mimeType: 'text/plain',
      sizeBytes: pdfBytes.byteLength,
      sizeLabel: '1 KB',
      kind: 'doc',
      sha256: pdfSha,
      dataUrl: `data:text/plain;base64,${pdfB64}`,
    };

    const preview = await loadAttachmentPreview(legacyBadPdf, 'ownerA', driver);
    assert.equal(preview.strategy, 'new-tab');
    assert.equal(preview.mimeType, 'application/pdf');
    assert.equal(preview.originalName, 'Report_Storico.pdf');
    preview.cleanup();

    await downloadAttachment(legacyBadPdf, 'ownerA', driver);
    const dl1 = harness.capturedDownloads[harness.capturedDownloads.length - 1];
    assert.equal(dl1.filename, 'Report_Storico.pdf');
    assert.equal(dl1.blob.type, 'application/pdf');
    assert.equal(
      await computeSha256Hex(new Uint8Array(await dl1.blob.arrayBuffer())),
      pdfSha
    );

    // Genuine plain text file mis-labeled as application/pdf MUST NOT be renamed to .pdf
    const txtBytes = new TextEncoder().encode('Solo testo semplice non PDF.');
    const txtSha = await computeSha256Hex(txtBytes);
    const mislabeledTxt: Attachment = {
      id: 'hist-txt-1',
      uid: 'ownerA',
      name: 'appunti_veri.txt',
      originalName: 'appunti_veri.txt',
      mimeType: 'application/pdf',
      sizeBytes: txtBytes.byteLength,
      sizeLabel: '1 KB',
      kind: 'pdf',
      sha256: txtSha,
      dataUrl: `data:application/pdf;base64,${Buffer.from(txtBytes).toString('base64')}`,
    };

    await downloadAttachment(mislabeledTxt, 'ownerA', driver);
    const dl2 = harness.capturedDownloads[harness.capturedDownloads.length - 1];
    assert.equal(dl2.filename, 'appunti_veri.txt');
    assert.equal(dl2.blob.type, 'text/plain');
    assert.equal(
      await computeSha256Hex(new Uint8Array(await dl2.blob.arrayBuffer())),
      txtSha
    );
  } finally {
    harness.restore();
  }
});

test('Direct download reports clear errors for missing files, insufficient permissions, and network failures', async () => {
  const { driver } = createInMemoryStorageDriver();
  const pdfBytes = concatBytes(bytesFromAscii('%PDF-1.7\n'), BINARY_TAIL);
  const prepared = await prepareAttachmentFile(
    makeMockFile('Documento_Riservato.pdf', pdfBytes, 'application/pdf')
  );
  const stored = await uploadPreparedAttachment('ownerA', 'task1', prepared, driver);

  // Storage permission denied
  const unauthorizedStorageDriver: StorageDriver = {
    ...driver,
    async getMetadata() {
      const err = new Error('storage/unauthorized') as Error & { code: string };
      err.code = 'storage/unauthorized';
      throw err;
    },
    async getBytes() {
      const err = new Error('storage/unauthorized') as Error & { code: string };
      err.code = 'storage/unauthorized';
      throw err;
    },
  };
  await assert.rejects(
    () => downloadAttachment(stored, 'ownerA', unauthorizedStorageDriver),
    (err: unknown) => err instanceof AttachmentError && err.code === 'UNAUTHORIZED'
  );

  // Storage network failure
  const networkStorageDriver: StorageDriver = {
    ...driver,
    async getMetadata() {
      const err = new Error('storage/retry-limit-exceeded') as Error & { code: string };
      err.code = 'storage/retry-limit-exceeded';
      throw err;
    },
    async getBytes() {
      const err = new Error('storage/retry-limit-exceeded') as Error & { code: string };
      err.code = 'storage/retry-limit-exceeded';
      throw err;
    },
  };
  await assert.rejects(
    () => downloadAttachment(stored, 'ownerA', networkStorageDriver),
    (err: unknown) => err instanceof AttachmentError && err.code === 'NETWORK_ERROR'
  );

  // Firestore chunked attachment permission denied
  const chunkedAttachment: Attachment = {
    id: 'att-chunked-1',
    uid: 'ownerA',
    taskId: 'task1',
    name: 'Contratto_Grande.pdf',
    originalName: 'Contratto_Grande.pdf',
    mimeType: 'application/pdf',
    sizeBytes: pdfBytes.byteLength,
    sizeLabel: '1 KB',
    kind: 'pdf',
    storageMode: 'firestore-chunks',
    chunkCount: 1,
    sha256: prepared.sha256,
  };
  await assert.rejects(
    () =>
      fetchAttachmentBytes(chunkedAttachment, 'ownerA', driver, {
        async readAttachmentChunks() {
          const err = new Error('Missing or insufficient permissions') as Error & {
            code: string;
          };
          err.code = 'permission-denied';
          throw err;
        },
      }),
    (err: unknown) => err instanceof AttachmentError && err.code === 'UNAUTHORIZED'
  );
});
