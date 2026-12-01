# Security Summary

**Reviewed Files**: 14
**Issues Resolved**: 6

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Binary Payload Loss & Fake File Download | `src/components/DesktopInspector.tsx`, `src/components/AttachmentPreviewModal.tsx` | 113, 26 | Non-image attachments dropped all binary bytes on upload, and downloads fell back to saving a `text/plain` description under `.pdf`/`.docx`/`.xlsx`/`.zip` filenames. | High | Fixed | Switched uploads to read exact `ArrayBuffer` / `Uint8Array` bytes into Firebase Storage (`src/services/attachmentService.ts`) and centralized `downloadAttachment` using verified `Blob` + `URL.createObjectURL`. |
| Silent Binary Truncation on >180 KB Images | `src/services/firestoreService.ts` | 108 | Images whose Base64 Data URI exceeded `250000` characters silently had `inlinePreviewDataUrl` set to `null`, losing the image binary. | High | Fixed | Stored all new binary uploads in Firebase Storage (`users/{uid}/tasks/{taskId}/attachments/{attachmentId}/{storageName}`) without Base64 conversion or 250 KB truncation, verifying completion before Firestore write. |
| Missing Magic-Byte & Executable Validation | `src/utils/taskHelpers.ts` | 210 | Attachment type detection relied solely on filename extension and trusted browser-declared MIME types, allowing spoofed or executable files. | High | Fixed | Added `validateFileTypeAndBytes` in `src/utils/attachmentUtils.ts` checking magic-byte signatures, blocking executables (`MZ`, `ELF`, scripts, `.html`/`.svg`), and resolving canonical MIME types. |
| Path Traversal & Unsafe Filenames | `src/components/DesktopInspector.tsx` | 119 | Raw filenames were accepted without rejecting `../`, `..\`, null bytes, or control characters. | Medium | Fixed | Added `validateAndSanitizeFilename` to block traversal/control characters while preserving accented Unicode characters in `originalName` and deriving an ASCII-safe `storageName`. |
| Cross-Path Reference & Missing Integrity Verification | `firestore.rules`, `src/services/attachmentService.ts` | 135, 313 | Firestore rules did not bind `storagePath` to the owner/task/attachment IDs or verify downloaded bytes against stored SHA-256 digests. | Medium | Fixed | Hardened `firestore.rules` (`isValidAttachmentV2`), added `storage.rules` (`users/{uid}/...` owner-only access), and verified `uid`, `storagePath` prefix, `sizeBytes`, and SHA-256 on download. |
| Unbounded Storage Rule Configuration | `storage.rules` | 1 | Firebase Storage lacked explicit security rules denying unauthenticated and cross-user reads/writes. | High | Needs Follow-Up | Authored hardened `storage.rules` enforcing verified-owner isolation, 25 MB limit, content-type allowlist, and immutable blobs; deploy via `firebase deploy --only storage` if Storage is newly enabled. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Owner & Email Verification Isolation | `firestore.rules`, `storage.rules` | All Firestore documents and Storage attachment paths require `request.auth != null && request.auth.uid == uid && request.auth.token.email_verified == true`. |
| End-to-End Byte Integrity | `src/utils/attachmentUtils.ts`, `src/services/attachmentService.ts` | Computes SHA-256 via `crypto.subtle.digest` before upload and verifies downloaded bytes match `sizeBytes` and `sha256` before opening or downloading. |
| Backwards Compatibility | `src/utils/attachmentUtils.ts`, `firestore.rules` | Decodes legacy Base64 Data URIs and raw Base64 attachments into exact `Uint8Array` bytes without altering or deleting existing Firestore records. |
| Safe Diagnostic Logging | `src/utils/attachmentUtils.ts` | `logAttachmentEvent` records only metadata (`attachmentId`, `operation`, `sizeBytes`, `mimeType`, `outcome`, `errorCode`) and never logs file bytes, tokens, or credentials. |

## PoC Verification

### Spoofed Executable Upload & Path Traversal Filename Blocked Before Storage
#### Summary
| Field | Value |
|---|---|
| Issue Type | Spoofed File Extension / Path Traversal Filename |
| Impact | High |
| Affected File | `src/utils/attachmentUtils.ts:360` |
| Test Scenario | Uploading `../../etc/passwd.pdf` or an executable binary (`MZ\x90\x00`) renamed to `fattura.pdf` |

#### How It Was Fixed
File selection now passes through `prepareAttachmentFile` -> `validateFileTypeAndBytes` -> `validateAndSanitizeFilename` and `detectBinarySignature` before any upload occurs.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Test input enters `prepareAttachmentFile(file)` in `src/services/attachmentService.ts:154` | Raw bytes are read via `file.arrayBuffer()` |
| 2 | `validateAndSanitizeFilename(rawName)` checks for `..`, `/`, `\`, and `\0` at `src/utils/attachmentUtils.ts:285` | Path traversal filename immediately throws `AttachmentError('FILENAME_UNSAFE')` |
| 3 | `detectBinarySignature(bytes)` inspects magic bytes at `src/utils/attachmentUtils.ts:363` | `MZ` signature returns `'executable'` and throws `AttachmentError('UNSUPPORTED_FORMAT')` |

#### Conclusion
**Fix Verified** - Automated tests in `tests/attachmentIntegrity.test.ts` confirm both path-traversal filenames and disguised executable/mismatched MIME binaries are blocked before touching Storage or Firestore.

### Cross-User Storage Path Access & Corrupted Binary Detection
#### Summary
| Field | Value |
|---|---|
| Issue Type | Cross-User Attachment Access & Tampered Binary Bytes |
| Impact | High |
| Affected File | `src/services/attachmentService.ts:320` |
| Test Scenario | User `attackerB` requesting `ownerA`'s attachment metadata or Storage returning altered bytes whose SHA-256 no longer matches |

#### How It Was Fixed
`fetchAttachmentBytes` verifies `attachment.uid === currentUid`, enforces `storagePath` confinement to `users/${currentUid}/tasks/...`, and checks downloaded byte length and SHA-256 checksum against stored metadata.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | `fetchAttachmentBytes(attachment, 'attackerB')` checks ownership at `src/services/attachmentService.ts:331` | Immediately throws `AttachmentError('UNAUTHORIZED')` and logs blocked diagnostic event |
| 2 | For valid owner with 1 altered byte on Storage, `computeSha256Hex(bytes)` runs at `src/services/attachmentService.ts:413` | Hash mismatch throws `AttachmentError('CORRUPTED_INTEGRITY')` before Blob creation |

#### Conclusion
**Fix Verified** - Verified by automated tests in `tests/attachmentIntegrity.test.ts` covering unauthorized access, path mismatch, and 1-bit corruption detection.
