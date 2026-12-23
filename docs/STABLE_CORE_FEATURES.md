# EchoNote — Stable Core Features Specification & Protection Baseline

**Document Status:** FORMALLY LOCKED / FEATURE-FREEZE ACTIVE  
**Accepted Working Baseline:** Audio Transcription & Processing + Speaker Identification & Renaming  
**Lock Date:** 2026-11-23  
**Workspace:** `EchoNote repository root`

---

## 1. Lock Status and Executive Summary

The Audio Transcription and Speaker Management capabilities in EchoNote have been tested, accepted by the product owner, and established as **Stable Core Features**. 

This document defines the formal protection boundary, source inventory, data flows, regression test suites, known limitations, and future development rules. Under this lock, all listed files, APIs, and behaviors are frozen against refactoring, optimization, cleanup, or architectural modifications without explicit product-owner authorization.

---

## 2. Protected Feature Scope

### A. Audio Transcription and Processing
- **Audio Ingestion & Upload:** Supports file uploads (WAV, MP3, M4A, WebM, OGG, FLAC) and live microphone stream capture via browser MediaRecorder.
- **Deduplication & Cryptographic Hashing:** Computes SHA-256 content hashes client-side and server-side to detect duplicate audio uploads, enforce reservation leases, and prevent redundant AI token expenditure.
- **AI Transcription Generation:** Server-side execution of Gemini (`gemini-3.5-flash`) via `executeGeminiTranscription` using structured JSON schemas, enforcing verbatim output and inline (<=20MB) vs. Files API (<=100MB) thresholds.
- **Speaker Diarization:** Diarization identifies speakers as immutable keys (e.g., `"Speaker 1"`, `"Speaker 2"`). Timestamps (`startTime`, `endTime` in seconds) and segment IDs are strictly preserved.
- **Multilingual Support:**
  - Supported strategies: `original` (verbatim transcription in native script) and `english` (verbatim translation to English).
  - Tested native scripts include Devanagari (Hindi), Gujarati, Arabic (RTL), Simplified Chinese, and Japanese.
- **Transcript Presentation:** Live transcription review studio with segment playback, synchronized timestamps, inline bookmarking, and dynamic speaker display resolution.
- **Downstream Intelligence:** Automatic generation of meeting summaries, main topics, key points, decisions, and action items derived from the transcript.
- **Export Pipeline:**
  - **TXT:** Client-side UTF-8 with BOM (`\uFEFF`) supporting all Unicode scripts.
  - **DOCX:** Client-side OpenXML document package with XML escaping, custom paragraph styling, and bidirectional/RTL flags (`<w:rtl/>`, `<w:bidi/>`).
  - **PDF (Client-side jsPDF):** Supported for Latin-1 character range (`\u0000-\u00FF`). Non-Latin1 scripts explicitly throw an informative error directing users to the server-side PDF export.
  - **PDF (Server-side Chromium):** Headless Chromium rendering supporting full multilingual typography, complex script shaping (Indic, Arabic, CJK), and strict session authentication.

### B. Speaker Identification and Renaming
- **Immutable Diarization Keys:** Segment speaker fields remain fixed as detected by diarization (`seg.speaker = "Speaker 1"`). Raw transcript segments, timestamps, and segment IDs are never mutated during renaming.
- **Meeting-Local Mapping (`speakerMap`):** Custom speaker display names are stored in a key-value dictionary (`{ "Speaker 1": "Alice" }`) scoped exclusively to the individual recording (`recordings/{id}`).
- **Dynamic Display Resolution:** `resolveSpeakerDisplayName(speakerMap, speakerKey)` resolves display names uniformly across all UI surfaces and export pipelines. Fallbacks to the original diarization key if unmapped or empty.
- **Sidebar Speaker Identity Editor (`SpeakerIdentityEditor`):**
  - Displays all detected diarization keys for the active recording.
  - Maintains isolated draft state to prevent keystroke save spam.
  - Supports `Enter` key shortcut to save immediately.
  - Responds to `focusedSpeakerKey` by auto-scrolling to, highlighting, and focusing the target speaker's input field.
  - Enforces max display name length (80 characters), strips control characters, trims whitespace, and prevents prototype pollution.
  - Enforces duplicate display name validation (HTTP 409 Conflict if two distinct diarization keys are assigned the same name).
- **Inline Click-to-Edit:** Clicking any speaker badge in the Transcription Studio or History Archive immediately focuses that speaker's input in the sidebar editor.
- **Immediate State Synchronization:**
  - Guest mode: Local optimistic state updates in component memory.
  - Authenticated mode: Backend transactional update (`PATCH /api/recordings/:id/speakers`) immediately followed by optimistic state synchronization in both Studio and History Archive without requiring a page refresh.
- **Cross-Component Consistency:** Unified speaker name resolution across Transcription Studio (`AudioToTextView`), History Archive (`HistoryDashboard`), Team Collaboration (`CollaborationDashboard`), Decision Intelligence (`DecisionIntelligence`), and export downloads (`downloadService`).

---

## 3. Source-File Inventory

The following source files implement the Stable Core Features and are under feature-freeze:

| Area | File Path | Primary Responsibility |
|---|---|---|
| **Frontend UI** | `components/AudioToTextView.tsx` | Main studio UI: audio capture/upload, transcript segments, inline playback, speaker edit trigger, and export modals. |
| **Frontend UI** | `components/SpeakerIdentityEditor.tsx` | Meeting-local speaker rename sidebar: draft state, focus/scrolling, Enter-to-save, duplicate name prevention. |
| **Frontend UI** | `components/HistoryDashboard.tsx` | Past recordings archive: transcript rendering, inline speaker rename trigger, speaker map optimistic state update. |
| **Frontend UI** | `components/CollaborationDashboard.tsx` | Project meeting synthesis: resolves speaker display names in aggregated multi-recording transcripts. |
| **Frontend UI** | `components/DecisionIntelligence.tsx` | Decision analysis: resolves speaker display names when populating transcript context. |
| **Frontend Service** | `services/geminiService.ts` | Client-side transcription service calling `/api/ai/transcribe-audio`. |
| **Frontend Service** | `services/downloadService.ts` | Multi-format transcript export: TXT (UTF-8 BOM), DOCX (OpenXML/RTL), client jsPDF, and server PDF dispatch. |
| **Frontend Lib** | `lib/speakerMapping.ts` | Core pure mapping utilities: `resolveSpeakerDisplayName`, `getRecordingDiarizationKeys`, validation rules. |
| **Frontend Lib** | `lib/apiClient.ts` | Authenticated HTTP client: manages Firebase ID tokens, token refresh, and calls `updateRecordingSpeakers`. |
| **Frontend Lib** | `lib/audioHashUtils.ts` | Client-side SHA-256 calculation for audio content deduplication. |
| **Frontend Lib** | `lib/audioDuplicateUtils.ts` | Duplicate audio detection workflows and collision checks. |
| **Frontend Lib** | `lib/transcriptClient.ts` | Loads transcript segments for exports and pagination. |
| **Frontend Lib** | `lib/languageUtils.ts` | Canonical language code mappings and export language metadata labeling. |
| **Backend API** | `server.ts` | Express server: mounts `/api/ai/transcribe-audio`, `/api/recordings/:id/speakers`, `/api/recordings/:id/export/pdf`. |
| **Backend Service** | `lib/geminiTranscriptionService.ts` | Server Gemini transcription engine: schema enforcement, inline vs file API payload routing, error classification. |
| **Backend Lib** | `lib/transcriptionPrompt.ts` | Transcription language strategy normalization (`original` vs `english`) and Gemini prompt construction. |
| **Backend Lib** | `lib/speakerRoutes.ts` | Implements `PATCH /api/recordings/:id/speakers` with transactional Firestore updates and audit logging. |
| **Backend Lib** | `lib/pdfExportRoutes.ts` | Headless Chromium PDF renderer handling complex multilingual scripts and session authorization. |
| **Backend Lib** | `lib/transcriptionReservationStore.ts` | Distributed / in-memory reservation lease manager preventing duplicate concurrent transcriptions. |
| **Middleware** | `middleware/auth.ts` | `requireAuth` and `authorizeRecordingAccess` ensuring strict user and project tenancy boundaries. |
| **Types** | `types.ts` | Core interfaces: `TranscriptSegment`, `SpeakerMapping`, `AudioToTextRecord`, `TranscriptionResult`. |

---

## 4. API Routes and Data-Flow Inventory

### A. API Endpoints
1. `POST /api/ai/transcribe-audio`
   - **Auth:** Required (`requireAuth`).
   - **Payload:** `{ base64Data, mimeType, targetLanguage, recordingId?, projectId?, allowDuplicate? }`.
   - **Execution:** Validates audio size, normalizes MIME type, hashes audio (SHA-256), acquires concurrency slot, invokes `executeGeminiTranscription`, records AI token usage, and releases lease.
   - **Response:** `{ transcript: RawTranscriptSegment[], qualityScore: number, summary: TranscriptionSummary }`.
2. `PATCH /api/recordings/:id/speakers`
   - **Auth:** Required (`requireAuth` + `authorizeRecordingAccess('edit')`).
   - **Payload:** `{ speakerMap: Record<string, string> }`.
   - **Execution:** Validates allowed diarization keys, length <= 80, disallows duplicate names, executes transactional Firestore update on `recordings/{id}`, records audit log.
   - **Response:** `{ success: true, speakerMap: SpeakerMapping }`.
3. `POST /api/recordings/:id/export/pdf` & `POST /api/export/pdf`
   - **Auth:** Required (`requireAuth` + `authorizeRecordingAccess('view')`).
   - **Payload:** Authenticated session token; loads authoritative recording or receives current-session segments.
   - **Execution:** Launches isolated headless Chromium, renders styled HTML transcript with full multilingual fonts, prints PDF buffer.
   - **Response:** Binary PDF stream (`application/pdf`).
4. `GET /api/recordings/:id/audio`
   - **Auth:** Authenticated via query token or session header.
   - **Execution:** Streams audio file chunks with HTTP 206 Partial Content support for inline playback.

### B. Firestore Persistence Architecture
- **Collection:** `recordings/{id}`
  - `speakerMap`: Map of diarization keys to display names (e.g. `{ "Speaker 1": "Alice" }`).
  - `speakers`: Array of detected diarization keys (e.g. `["Speaker 1", "Speaker 2"]`).
  - `transcript`: Array of `TranscriptSegment` objects containing immutable `speaker`, `text`, `startTime`, `endTime`, `segmentId`.
  - `contentHash`: Cryptographic SHA-256 hex string.
  - `targetLanguage`: `'original'` | `'english'`.
  - `status`: `'completed'` | `'processing'` | `'failed'`.
  - `userId`: Owner UID.
  - `projectId`: Optional associated project ID.

---

## 5. Regression-Test Inventory and Actual Coverage

### A. Dedicated Regression Test Suites

| Test File | Test Method | Scope & Behaviors Tested |
|---|---|---|
| `tests/test_speaker_renaming_regression.ts` | Behavioral (In-memory HTTP/Firestore) | Full regression suite: endpoint authorization (401/403/404), meeting-local persistence, concurrency & transactional retry, payload validation (max 80, control characters, prototype pollution, duplicate name 409), audit logging, and post-rename export consistency (TXT, DOCX, Latin-1 PDF). |
| `tests/test_speaker_renaming_frontend_wiring.ts` | Static Contract Verification & Unit | Verifies component props contracts, `inputRefs`, smooth scroll/focus behavior, Enter-to-save, blur callbacks, inline click-to-edit badges in Studio and History, optimistic state sync fix, and cross-dashboard display resolution. |
| `tests/test_gemini_transcription_service.ts` | Unit (Mocked Gemini Client) | Verifies payload size thresholds (inline <=20MB, file <=100MB), MIME type normalization, schema-enforced JSON parsing, timestamp bounds, language strategy parameter forwarding, and API credential sanitization. |
| `tests/test_txt_docx_multilingual_export.ts` | Behavioral (In-memory DOM/JSZip) | Tests Unicode preservation in TXT and DOCX exports across Hindi (Devanagari), Gujarati, Arabic (RTL), Chinese, and Japanese; XML escaping; timestamp formatting; and client-side Latin-1 PDF restriction enforcement. |
| `tests/test_export_acceptance_matrix.ts` | Behavioral (Express + Chromium Route) | Complete acceptance matrix across formats (PDF, TXT, DOCX), languages (English, Hindi, Gujarati, Arabic, Chinese, Japanese), and modes (Original, Translated, Session, Persisted). |
| `tests/test_audio_hash_utils.ts` | Unit | Verifies SHA-256 audio content hashing and hex string validation client-side. |
| `tests/test_duplicate_audio_detection.ts` | Unit | Tests duplicate detection logic and collision resolution rules. |
| `tests/test_step4ks_reservation_lifecycle.ts` | Behavioral | Tests concurrency reservation acquisition, lease renewals, and heartbeat mechanics during transcription. |

### B. Static Source Checks vs. Behavioral Tests
- **Behavioral Tests:** `test_speaker_renaming_regression.ts`, `test_export_acceptance_matrix.ts`, `test_gemini_transcription_service.ts`, `test_txt_docx_multilingual_export.ts`, `test_step4ks_reservation_lifecycle.ts` execute real code against mock HTTP servers, mock Firestore transactions, and file parsers.
- **Static Contract Checks:** `test_speaker_renaming_frontend_wiring.ts` performs static AST/string contract verification on React component files (`AudioToTextView.tsx`, `HistoryDashboard.tsx`, `SpeakerIdentityEditor.tsx`) to guarantee prop passing, event listeners, and styling contracts remain wired.

---

## 6. Known Limitations and Constraints

1. **Client-Side PDF Character Set:**
   - The browser-side `generateTranscriptBlob` function uses `jsPDF` with standard Helvetica fonts, which only support the ISO-8859-1 (Latin-1) character set (`\u0000-\u00FF`).
   - If a transcript segment or custom speaker name contains non-Latin characters (Devanagari, Arabic, CJK, etc.), client-side PDF export deliberately throws an error directing the application to the server-side PDF route.
2. **Meeting-Local Renaming Scope:**
   - Renaming is strictly meeting-local (`recordings/{id}.speakerMap`). Renaming `"Speaker 1"` to `"Alice"` in Recording A does not rename `"Speaker 1"` in Recording B, nor does it update global user profiles.
3. **Immutable Diarization Keys:**
   - Diarization keys are permanent. The application does not support rewriting `seg.speaker` directly in the database, ensuring raw machine diarization outputs remain auditable.
4. **Supported Transcription Language Strategies:**
   - `buildTranscriptionLanguageInstruction` strictly supports `'original'` and `'english'`. Arbitrary language tags are rejected at the route level with HTTP 400.
5. **Single Concurrency Reservation per Audio Hash:**
   - Transcribing identical audio simultaneously in two sessions triggers HTTP 409 `DUPLICATE_IN_PROGRESS`.

---

## 7. Unverified Behaviors & Outstanding Manual Verification

The following behaviors are functional based on manual user verification and unit tests, but are not fully covered by automated headless CI:

1. **Live Microphone Audio Capture in Diverse Browsers:**
   - Relies on browser-specific `MediaRecorder` implementations and OS microphone permissions. Verified on Chrome desktop; unverified across Safari iOS or Firefox mobile.
2. **Audio Playback Synchronization Across Irregular Audio Codecs:**
   - Real-time timestamp tracking during audio playback depends on browser HTML5 audio element decoding of variable-bitrate MP3 or Opus WebM files.
3. **Complex Bidirectional (BiDi) Text Editing:**
   - While DOCX and server-side PDF exports support RTL scripts (Arabic, Hebrew), editing mixed LTR/RTL text inside the browser textarea relies on native browser DOM font shaping.
4. **Live Network Gemini API Fallback:**
   - Automated tests run against mock Gemini clients. Live Gemini API quota exhaustion or upstream network timeouts rely on server-side retry policies verified during manual test cycles.

---

## 8. Stable Core Feature Policy (Future Development Rules)

The following 8 rules are mandatory for all future work in this repository:

1. **Accepted Stable Core Functionality:** Audio transcription and speaker management are considered accepted, stable core functionality.
2. **No Unrelated Modifications:** No unrelated feature, UI redesign, architecture change, cleanup, or refactoring may modify these areas or their underlying files.
3. **Mandatory Impact Identification:** Any proposed change affecting these areas must identify the exact files, functions, APIs, data structures, and user-visible behavior affected before any work commences.
4. **Product Owner Approval Required:** Changes to these areas require explicit product-owner approval before implementation.
5. **Preservation of Existing Behavior:** Every approved change must preserve existing functionality and pass all relevant regression test suites (`test_speaker_renaming_regression.ts`, `test_speaker_renaming_frontend_wiring.ts`, `test_export_acceptance_matrix.ts`, etc.).
6. **Explicit Request Only:** Bug fixes and enhancements in locked areas are permitted only when explicitly requested by the product owner.
7. **Stop and Report on Dependencies:** If another feature requires changes to a locked component, developers/agents must STOP and report the dependency rather than silently modifying the locked component.
8. **No Sacrificing Core Behavior:** Existing working behavior must not be sacrificed to simplify implementation elsewhere.
