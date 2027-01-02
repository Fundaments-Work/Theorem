# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- **Unified P2P and Cloud sync orchestration & Free-tier controls** — Extracted `SyncService` (`SyncService.ts`), `SyncSummaryHeader`, and `bootstrapTransportHost` (`sync-bootstrap.ts`) with independent P2P/Cloud dirty tracking (`sync-runtime-state.ts`), concurrent P2P/Cloud execution (`sync-orchestrator.ts`), an updated cover marker check (`sync-merge-engine.ts`), `--p2p`/`--cloud` flags on `theorem sync now` (`cli/sync.rs`, including headless `--cloud` routing without a display), deterministic SHA-256 RSS IDs in CLI (`cli/feeds.rs`), elimination of RSS `unreadCount`/`progress` pull-to-push ping-pong in `cloud_sync.rs` and `sync_merge.rs`, structured error message extraction (`SyncService.ts`) and unconfigured `"Not set up"` header state (`SyncSummaryHeader.tsx`), plus serialized SQLite merge locking (`MERGE_LOCK` + `spawn_blocking` offloading across `database.rs`, `sync_commands/engine.rs`, and `cloud_sync.rs`). Cloud's Free-tier `autoSync: false` policy stays strictly scoped to Cloud sync and live SSE (`CloudSyncSection.tsx`), never disables P2P auto-sync or responder readiness, and surfaces explicit 30/day Free push-limit messages in Settings and the titlebar while internal checkpoint compaction remains exempt.
- **On-demand book download resolver (`book-blob-resolver.ts`)** — Coalesces concurrent download requests per `bookId`, probes paired peers concurrently (`sync_probe_device` + collision-free `download.<pid>.<seq>.tmp` in `file_transfer.rs`) before Cloud fallback (`prefetchRecentBooks` included), ignores stale `PEER_BOOK_DELETED` when Cloud holds a `ready` blob, replaces the reader's 200 ms poll loop (`useReaderBookLoader.ts`), and surfaces structured download errors in `Reader.tsx`.
- **Cloud Sync blob hash custody & Web reliability** — Stopped browser/mobile imports (`import.ts`) and native Cloud downloads (`cloud_sync.rs`) from falling back to `contentHash` as `blobHash`, recomputed `blobHash` after CBR→CBZ conversion, recorded explicit `skipped_too_large` / `quota_blocked` states in `cloud_blob_state` (`cloud_book_blob_status`), automatically retried `quota_blocked` rows on upgrade, stripped unbacked `blobHash` values from outbound Cloud deltas and epoch resets, added 24h blob GC grace in `theorem-cloud`, and hardened the web client (`web-cloud-sync.ts`) with 2 MiB chunked blob encryption (`wasm_cloud_encrypt_blob_chunk`), external object deduplication, and IndexedDB persistence flushing.
- **Feeds UI, deterministic identity & highlight survival** — Wrapped the mobile Feeds `Unread / Read` toggle (`FeedsPage.tsx`) so long feed titles remain visible, scoped the clear/delete action strictly to individual selected feeds, adopted deterministic SHA-256 feed/article IDs (`rss-identity.ts`) with RSS `<guid>` / Atom `<id>` extraction (`rss_parser.rs`), preserved annotated/saved/favorited articles across feed removal and re-addition (`__saved_articles__`), coalesced legacy duplicate articles, and stored `sourceUrl`/`sourceTitle` fallbacks on RSS highlights.
- **Discover / OPDS download hardening** — Rejected `text/*`, `image/*`, HTML, and OPDS JSON responses before `.epub` extension sniffing (`theorem-core::opds`) or writing payloads to disk (`opds_net.rs`, `OpdsService.ts`), validated head magic bytes per book format (`epub`/`cbz`, `pdf`, `cbr`, `mobi`, `fb2`), surfaced `interactiveRequired` gateway pages with a credential-stripped **Open in Browser** toast action (`useCatalogDownload.ts`), kept `"unsupported"` responses out of offline cache/fallback, and updated `fundaments-catalog` Standard Ebooks links/URL resolution.
- **Android edge-to-edge layout clearance** — Included `mandatorySystemGestures` bottom insets (`FolderScanPlugin.kt`) with startup settle re-reads (`system-insets.ts`) so Android gesture navigation pills stay clear of the bottom bar, and expanded edge-to-edge mobile reader top/bottom margins (`foliate-styles.ts`) to prevent the overlaid `WindowTitlebar` from overlapping opening content.
- **Daily Review card dismiss button** — Moved the Daily Review `Dismiss for today` (`×`) button inside each card in `ReviewCardStack` (`LibraryDailyReviewDeck.tsx`) with a synchronized preview glyph on the next stacked card, so the dismiss control swipes and rotates naturally with the active card instead of floating statically over the deck.

## [1.6.6] - 2026-12-30 (Pre-release)

### Added

- **Feeds views for in-progress and read articles** — The Feeds sidebar now has **Currently Reading** (articles started but not completed) and **Unread / Read** (unread and finished/marked-read articles with an **Unread / Read** header toggle, combined `unread/read` badge, and matching header control sizes), with live counts.

### Removed

- **On-device RSS signal ranking and story deduplication** — Removed the **High Signal** card badge, the **Recent / Signal** sort control, local signal feedback recording, the Rust/JS ranking model and duplicates grouping (`rss-intelligence.ts`, `rss_signal.rs`, native commands, and tests). Feeds now always list articles in feed order without duplicate collapsing.

### Fixed

- **Feeds list scroll position** — Selecting a feed, selecting the same feed again, or changing the sort order now opens its article list at the top instead of keeping the previous feed's scroll offset.
- **Reading time accuracy** — Desktop windows now track OS window focus instead of DOM `blur`, which also fired when clicking into the reader iframe and paused the timer until the window regained focus. Any reader input or iframe activity resumes after a focus or idle pause, so reading time no longer undercounts while reading inside the page.
- **Shared highlight images on desktop** — The `fs:allow-mkdir` capability now permits creating the `Downloads/Theorem` folder itself (the `.../**` glob only matches paths inside it), and a folder-creation failure is reported instead of ignored. Downloading a highlight or reading-stats image no longer fails with `failed to open file at path ... (os error 2)` on a fresh machine.
- **RSS article reading time (#273)** — Page turns and in-article activity inside foliate iframes now refresh the idle timer, so reading an RSS article keeps incrementing reading time past three minutes, and switching articles resets location deduplication.
- **Feeds and articles from other devices (#262, #267, #270)** — Feeds sent by the desktop and Android sync were rejected or never stored; they now arrive and stay. An update no longer clears an article's saved mark, author, dates or full text, undated articles are no longer dated 1970, and deleted or cleaned up articles and feeds stay gone after a restart.
- **Vocabulary from other devices (#266)** — Words sent one by one reach the word list, also in the browser. Lookup counts, tags and contexts are kept in SQLite, and the same word saved on two devices becomes one entry with both sides' details.
- **Shelves, deletions, settings and statistics (#268)** — They are saved together with the rest of a sync, so closing the app right after one loses nothing and `theorem sync` reaches the app. Newer settings bring their date with them, folders to scan and local source folders stay on the device, covers removed on one device are removed on the others, and statistics merge even when the reading rhythm comes from a newer version, over a full year.
- **Books added on two devices (#269)** — Highlights and covers of a book that both devices imported go to the book you have instead of one that does not exist. Streamed audiobooks keep their parts, new books and text-to-speech settings sync without waiting for another change, and removing a book without its file also removes its cover and rows.
- **Deleted items that came back (#270)** — A book removed from a shelf no longer returns after a later edit of that shelf, deleting a feed also removes its articles from the sync document, deleted article highlights stay deleted, and a book imported again after its deletion is kept. After the 90-day tombstone expires, a device returning from a long offline period can no longer bring a deleted book back through its annotations, cover or own entry: each device keeps a local history of book deletion times and ignores entries stamped before the deletion.
- **Sync right after starting (#271)** — Sync waits until the library is read from the database instead of treating it as empty, and writes everything again after its own store had to be rebuilt. Cloud Sync no longer runs on its own on plans without automatic sync; "Sync Now" still works.
- **Sync on phones (#272)** — Changes are written before the app goes to the background, coming back always leads to a fresh round, edits made during a round are sent with the next one, and live changes keep arriving after a longer sleep.
- **Cloud Sync downloads and uploads (#263, #269, #272)** — Large entries download six at a time with progress that moves, and more than 1,000 of them no longer fail to upload. Book files are sent and received in pieces instead of being held in memory, and a slow connection is only given up when nothing arrives any more. An edit made while a book uploads is kept, an expired session is renewed once instead of ending the round, and connections are renewed after a network change.
- **Browser reader sync (#265)** — Large entries are uploaded, deletions and just downloaded items are no longer sent every time, and a download that failed or a history that cannot be read stops the round instead of being skipped. Words, feeds, articles, settings and statistics now sync from the browser too.
- **Cloud Sync checkpoints (#264)** — New devices no longer replay the whole delta history: the native client pulls and decrypts a compacted checkpoint when the server has one and merges it with later deltas, and periodically compacts its own synced history into an encrypted checkpoint (50 deltas after the active one) using entries already confirmed in the cloud.

## [1.6.5] - 2026-12-26 (Pre-release)

### Features & Enhancements

- **Editorial Share Highlight card** — Redesigned highlight share cards in `4:5` Instagram Portrait (default) and `9:16` Story formats with top-left title and `Author · Source` attribution, left-aligned serif typography, click-or-type accent-underlined emphasis phrases, structured `NOTE` blocks for attached notes, automatically saved footer labels and handles, and direct Share Highlight opening without theme variants or Share on X options.

### Security

- **Web reader & book content isolation** — Stripped script execution (`allow-scripts` removed from paginator and fixed-layout reader iframes on Chromium/Android/WebView2/jsdom, and gated strictly to WebKitGTK/AppleWebKit under `script-src 'none'` CSP so selection and click listeners remain functional), executable elements, event handlers, obfuscated scriptable URL schemes, and dangerous CSS (`expression()`, `-moz-binding`, `behavior:`, unsafe imports) across EPUB, MOBI/KF8, FB2, article HTML, and OPDS/book sanitization paired with `public/_headers` response security headers.
- **Desktop filesystem & IPC scope hardening** — Removed broad `$HOME/**` and `**` capabilities and asset protocol wildcards, scoping Tauri FS/asset permissions to app directories and user-selected `$DOWNLOAD/Theorem/**` paths while authorizing native IPC file/PDF/EPUB/MOBI/CBR reads exclusively against app directories, active Tauri FS scopes, or registered library books.
- **Hardened web catalog proxies** — Restricted `/api/opds` and `/api/gutenberg` to verified same-origin requests, normalized trailing-dot hostnames and additional reserved/documentation IPv4 ranges, cleared forwarded authorization on cross-origin redirects, sanitized `WWW-Authenticate` headers, rejected unsupported Gutenberg MIME types with `415`, and enforced streaming byte limits and upstream timeouts.
- **Linux installer checksum & temp directory hardening** — Replaced the predictable `/tmp/theorem-install` download directory with `mktemp -d` cleanup traps, quoted PID termination loops, and mandatory `SHA256SUMS` verification in `install-linux.sh` (with `--allow-unverified` opt-out) paired with CI generation of `SHA256SUMS` in the release workflow.
- **Malicious archive & parser bounds** — Bounded ZIP, EPUB, MOBI HUFF/CDIC recursion and output size, PDF xref/`ObjStm` allocations and UTF-8 hex decoding, MDict `@@@LINK=` redirect depth, StarDict definition sizes, image decoding memory allocations, core-worker EPUB unpacking (`CLOSE_EPUB` memory release), and multi-thousand-page PDF DOM slot virtualization.

### Fixed

- **Readable update notes (#239)** — The update card in Settings → Help lists a few short, formatted notes instead of the raw Markdown of the whole release with its download table.
- **Signing in to an existing Cloud Sync account (#240)** — Desktop and Android ask the server whether the account already has a sync key, so signing in offers to unlock it with the existing passphrase or backup words (or to reset it) instead of setting up a new key and failing with "already initialized". Signing in again no longer forgets the key epoch, a passphrase with leading or trailing spaces unlocks, Cloud Sync errors show their friendly text, and after a reset on another device the apps and the browser reader sync everything again.
- **Sync progress and cancel (#241)** — Cloud and Device Sync show the current step and real counts. Cancel stops the round at once, including the devices queued after it. A device that answers but never syncs, or an unreachable cloud, ends with an error instead of syncing forever. Changes downloaded by "Sync Now" in the Cloud Sync settings appear right away, also when the upload after them fails.
- **Cancel races and saved sync state** — A cloud cancel that reaches the native side before its round waits now targets that round only, and cancelling Device Sync during listener setup no longer starts the exchange anyway. A locked device never lowers its recorded key epoch, the web reader resets untagged legacy cursor state, and web push markers are saved only after a successful commit.
- **Saved state, RSS, shelves and Clear All Data** — The web reader uploads imported book files instead of skipping every book that already has a `blobHash`, and changing audiobook speed before the file loads no longer resets the saved position. A newly added feed saves all its articles to SQLite, a removed feed's tombstone deletes it in SQLite too, a shelf book re-added after removal stays, non-ASCII PDF titles no longer crash metadata extraction, and Clear All Data clears feeds, articles, vocabulary and reading history as well as books.
- **Cloud Sync keeps everything it downloads** — A large entry (over 16 KiB) whose download failed was skipped for good; the round now stops and tries again. A library too big for one upload arrived cut off and blocked sync on the other device; it is now sent in parts. A device no longer uploads what it just downloaded, a book deleted on this device no longer comes back with another device's upload, deletions sent as numeric dates are applied, and signing out during a sync no longer leaves the account signed in.
- **Restoring a backup with Cloud Sync on** — Changes downloaded after the backup was made are fetched again instead of being missing until someone edits them.
- **Importing the file of a synced book** — A book that synced without its file now gets the file when you import it, instead of the import being reported as a duplicate.
- **Highlights stay in place** — The same phrase in an earlier chapter, or earlier in the same chapter, no longer attracts a highlight, and marks on rotated PDF pages are drawn and saved where the text is. Marks made on a rotated page before this version keep the position they were saved with.
- **PDF position** — Closing a PDF right after a page turn saves that page, and the facing-pages view reports the right page in documents of more than eight pages.
- **Undo for bulk read marks** — Undo brings back the earlier finish dates, progress and read state instead of marking every book the opposite way.
- **Generated audiobooks** — An audiobook that finishes after its reader was closed is attached to the book.
- **Large libraries** — Saving a book no longer reads the whole search index, the first sync no longer reads the whole library for every new book, and an import no longer rewrites its queue twice for every file.
- **Android CI and CodeQL builds** — Route Gradle's Maven Central repositories through Google's official mirror with repository retries in CodeQL and release Android builds, avoiding intermittent Maven Central HTTP 429 failures on shared GitHub runners.
- **Feed reading goal tracking & desktop/mobile UI polish** — Count active RSS article reading toward daily reading minutes, streaks, heatmaps, and SQLite `reading_sessions` chunks (and refresh idle timers on iframe page turns); fix onboarding header control tap targets, route container overflow/scrolling for Settings, Statistics, and Annotations, and anchor toast notifications to the top below the titlebar on narrow screens so bottom actions stay unobstructed.

## [1.6.4] - 2026-12-24 (Pre-release)

### Fixed

- **Audiobook playback & companion streams (#238)** — Keep direct attached-audiobook listening from being cancelled by the TTS-disabled guard, resolve relative Readium companion manifest links, preserve play intent and update duration across multi-part playlist switches, guard non-Tauri local paths from `convertFileSrc`, stop re-running reader audio stop wiring on every progress autosave, show the player for attached audiobooks on PDFs, and harden Android audiobook playback service foreground/session handling.
- **Shelf counts and accidental streaks** — Hide legacy synthetic RSS rows consistently on shelf cards, shelf details and shelf counts so they match the Library (e.g. 253 instead of 257). Pause reading-time tracking when the window loses focus or after 3 minutes of inactivity, cap idle time at the cutoff, and require 1 minute of active reading for a day to count toward the streak.
- **Audiobook resume and search refresh** — Remember attached-audiobook immersion mode per book so reopening resumes the player at the saved audio position, and save position on page hide/visibility hidden. Re-run an active Library search after imports/metadata indexing, ignore English stop words in multi-word Rust search, and bypass stale OPDS search caches in the web build so new catalog matches appear.
- **Audiobook player matches immersion reading** — Restyle the docked audiobook bar to the immersion reading footer (single-row status, settings popover, scrubber, play/stop) and display speed-adjusted time remaining. Sync audiobook chapters with the book's text/TOC in both directions. Replace the immersion bar's Disc icon for Save narration with the recognizable BookAudio icon. Start local playback faster with preload, fast metadata polling, immediate native play, and Android resume-position handoff.
- **Mobile Cloud Sync and Settings layouts** — Keep web sign-in and unlock actions available in the phone titlebar, constrain its unlock panel to the viewport, wrap Cloud Sync forms and recovery keys, show friendly relative sync status instead of internal counters, and prevent fixed-width Settings and Device Sync details from crowding narrow screens.

## [1.6.3] - 2026-12-23 (Pre-release)

### Features & Enhancements

- **Web Reader Cloud Sync & passphrase management** — Added browser-side encrypted `.epub`/`.pdf` blob uploads (`uploadMissingWebBookBlobs`), background auto-sync, titlebar Cloud Sync popover, passphrase confirmation + reset key flow in Settings, and stale lazy-chunk auto-reload recovery (`vite:preloadError`).

- **On-device RSS signal ranking & story deduplication (#204)** — Added a pure-Rust sparse Passive-Aggressive ranker (`rss_signal.rs`, `< 32 KB` persisted in SQLite `kv_store`) plus 64-bit SimHash + 4-band LSH clustering (`Hamming <= 3`), exposed via `evaluate_rss_feed_intelligence` / `record_rss_signal_feedback` and surfaced in `FeedsPage` with **Recent / Signal** sorting, **High Signal** badges, and collapsible `+{n} similar` duplicate groups.
- **Companion audiobook format, folder & Android SAF support (#157)** — Extended `audiobook.rs` with pure-Rust `.ogg` / `.opus` (Opus/Vorbis comments, `CHAPTERxxx`, `METADATA_BLOCK_PICTURE`) and `.flac` (`STREAMINFO`, `VORBIS_COMMENT`, `PICTURE`) parsers, ordered multi-file folder audiobooks via `extract_audiobook_folder_metadata` (ID3 `TRCK` + natural filename ordering + cumulative parts/chapters), Android `content://` copying via `prepare_audiobook_source`, **Attach Audiobook Folder...** in `BookCard`, and `convertFileSrc` local multi-part playback.
- **Android background playback & Media3 lock-screen controls (#155)** — Added `PlaybackMediaService` (`MediaSessionService` + `ExoPlayer` + `TtsControlPlayer`) with `AudioManager` audio focus, `ACTION_AUDIO_BECOMING_NOISY` headset unplug pause, `PARTIAL_WAKE_LOCK`, and upcoming-page TTS queue auto-advance (`tts_set_narration_queue`, `android_audiobook_*` IPC commands, `NativeAudiobookAudio` `"android_audiobook"` adapter, and `ImmersionPlayer` remote action sync).
- **Unified Rust sync provisioning & headless CLI rounds** — Consolidated sync key rules, book field stripping, annotation grouping, batching, and content fingerprinting into `theorem-sync-core` (`SYNC_PROTOCOL = 6`), added SQLite-backed `sync_provision_state` tracking, and wired `theorem sync now` through full Rust provisioning and hydration (`sync_provision_from_sqlite`, `sync_hydrate_from_docs`, `sync_run_round_rust`).
- **End-to-end encrypted Cloud Sync client & CLI auth** — Added pure-Rust `Argon2id` + `HKDF-SHA256` + `ChaCha20-Poly1305` key custody and 24-word BIP-39 recovery keys (`cloud_crypto`), local `0600` keystore persistence (`cloud_keystore`), encrypted delta + chunked book-blob sync commands (`cloud_sync`), headless `theorem auth` / `theorem sync cloud` CLI subcommands, and lazy-loaded Cloud Sync settings UI with direct vs. Play Store distribution channel gating.

## [1.6.2] - 2026-11-30 (Pre-release)

### Fixed

- **Security & parser hardening** — Sanitized reader HTML/SVG paths and protocol-relative external URLs, eliminated UTF-8 case-folding panics in extractors/dictionaries, capped MP4/OPDS/archive/network memory allocations, enforced HTTP Basic auth SSRF/redirect guards, and prevented 32-bit `usize` truncations and underflows.
- **Sync invariant hardening & blob hashing** — Stripped `audioTrack.filePath` during sync provisioning and SQLite/TS merges (while preserving local companion audio paths); deduplicated offline duplicate imports by `contentHash` / `blobHash` inside `sqlite_merge_sync_entries`; computed `blobHash` from exact `book-cache/{id}.book` bytes post-`.cbr` conversion across native/CLI imports and resolved it by `metadataUpdatedAt`; propagated RSS deletion tombstones; recorded retained-entry deletions in `OwnDeletions`; blocked same-batch stale `vocab:`, `rss_article:`, and `cover:` entries under tombstones; and unblocked `autoSyncRound` for single-device sync targets.
- **SQLite, backup, sync & native import reliability** — Wrapped metadata saves, FTS5 updates, and orphan cleanup in atomic transactions; created stub `rss_feeds` rows on synced article upserts and enforced RSS FK error propagation; snapshotted outside SQLite pool locks during backups; ordered database replacement ahead of restored media files; honored deletion tombstones (`entityId` and `id`) ahead of `book-cache/` on peer file requests; preserved `own_group` annotations on missing blobs and longer sibling keys across `iroh-docs` prefix deletions; tracked concurrent delivery tokens; wired Settings folder rescans through durable native jobs with cross-device `EXDEV` fallbacks, MIME/format hints, and Android service generation tokens.
- **Reader, audio & media overlays** — Keyed audiobook bars per book, decoupled audiobook narration from persistent TTS settings, excluded external audio/SMIL playback from reading WPM, fixed `ImmersionPlayer` word spacing and race conditions, fed `spd-say` via stdin to prevent `E2BIG`, added Ogg Opus `rodio` fallback and PIN guards against cache eviction races, streamed cached CBR-as-CBZ ranges without 32-bit `Vec<u8>` reads, and cleaned reader timers and event listeners on unmount/book switch.
- **UI, design system & release verification** — Reconciled light-theme status tokens, safe-area padding, non-Latin fallback form control IDs (`resolveControlId`), human-readable sync badges, and layout tokens (`--container-width-*`); guarded GitHub Release publication against missing platform assets, Android split ABIs/`.aab`, or parallel per-job `latest.json` overwrite races; and aligned documentation, roadmap plans, and module boundaries.
- **Start without an appindicator library** — On Linux, Theorem no longer ends at startup when neither the Ayatana nor the older appindicator library is installed; it runs without a tray, and closing the window no longer hides it.

- **Rust compiler compatibility** — Allocate native audiobook session IDs with a checked atomic compare/exchange loop, preserving unique IDs without relying on the deprecated atomic update method.

- **Ubuntu build dependencies** — Explicitly select the system libunwind development package required by GStreamer so hosted CI, CodeQL and release builds resolve conflicts with the runner’s preinstalled LLVM variant.

- **Linux audiobook playback** — Stream attached recordings through native GStreamer so WebKitGTK can play them, while keeping seeking, speed and saved listening position.
- **Audiobook player width** — The in-reader audiobook player used a width class that resolves to the spacing scale, so it collapsed to about 3.6rem and its controls spilled over the page. It now uses the design system's container width.
- **Reader notifications** — Show notifications while a book is open, including the next-in-series prompt, and dismiss the prompt when its Read Next action opens the next book.
- **Slow Android imports** — Wait for native document materialization and import results instead of reporting a timeout while the native operation is still running.
- **Release targeting** — Refuse an existing release or draft before building, target desktop uploads and publication by release ID, and document the limits of release recovery and repository protection.
- **Reading completion statistics** — Count books finished through reading in annual and lifetime read statistics without requiring manual completion marking, stamp `completedAt` on completion threshold, and ensure reader engines reliably report full progress at document end.
- **Reading streak calculation & activity retention** — Deduplicate daily reading activities, calculate consecutive streaks across calendar day boundaries anchored to today or yesterday, preserve ascending chronology across sync and local reading, and automatically rehydrate and heal broken streaks on app launch.

### Features & Enhancements

- **Ready for Flatpak (#189)** — Inside Flatpak, Theorem keeps to one running instance, shows its tray icon from a path the desktop can read, leaves updates to the software centre, hides the Terminal CLI and explains why the system voice is missing. Desktop and AppStream metadata for `work.fundaments.theorem` are in `packaging/linux/`. Not on Flathub yet.

- **PDF rendering smoothness & worker lifecycle** — Preserved text-layer spans across zoom changes using CSS `--total-scale-factor` scaling without tearing down DOM nodes or dropping selections, analytically computed continuous page layouts to eliminate synchronous DOM reflows and layout thrashing, and persisted a shared `PDFWorker` singleton across document opens and cover extractions.

- **Remove from Shelf context menu** — Surface a "Remove from this Shelf" option in the book context menu when viewing books inside a collection shelf.

- **Recoverable native Library imports** — Show app-wide file and byte/stage progress, keep the queue running while reading, and offer explicit recovery after an interrupted process. Android uses persistent document access and a cancellable foreground import service; completed books keep their metadata and reading progress.

- **Read along with EPUB 3 Media Overlays** — Books that ship synced narration play it in immersion mode, with the spoken phrase highlighted, pages following along, and controls for speed, skipping, a sleep timer and system media keys.

### Maintenance

- **Rust/TypeScript module splits & persistence cleanup** — Broke circular Rust sync imports via `sync_state.rs`; split `batch_ingest`, `sync_commands`, `libraryStore`, `sync-orchestrator`, `Library`, `Reader`, `foliate-engine`, and `pdfjs-engine` into focused submodules; removed dead `ArticleViewer` code and `core/` imports from `features/`; retired the JS `invokeSqliteInOrder` queue in favor of concurrent WAL queries (`sqliteQueryBooksWindow`) with Rust `KvSlotGuard` per-key serialization; offloaded `audio_player` and `tts_platform` commands; and tightened Rust DTO memory layouts (`Box<str>`, `Box<[T]>`) and duplicate-merge FTS5 indexing.

- **Windows native tests** — Embed the Common Controls v6 activation manifest in test executables as well as the app so the Windows loader can start the import regressions.

- **Native import CI** — Install frozen frontend dependencies before Windows regression tests so Tauri can resolve its bundled PDF.js resources, and match the local Cargo formatting check.

- **Release branch retirement** — Retire the `1.6.1` branch after publishing its approved rebuild; keep its release tag and direct CI and dependency updates to `main`.

- **Dependency maintenance** — Updated frontend, Rust, and GitHub Actions dependencies (including `resvg` 0.50.0, `iroh` 1.5.0, `pdfjs-dist` 6.5.438, `fast-xml-parser` 5.12.1, and `actions/github-script` v9).

## [1.6.1] - 2026-11-05 (Pre-release)

### Fixed

- **Shelf actions on phones** — Align Add, view and More actions to the right so the shelf dropdown stays on screen and its actions remain reachable.
- **Settings help on phones** — Add a Help tab for diagnostics, release downloads and issue reporting; show desktop update checking only where it works. Preserve ZIP bytes when log export uses Tauri's byte-array response fallback.
- **Edited covers and metadata stay edited after sync** — Merge book details and reading position independently, version cover replacements and removals, and publish the first cover edit after sync starts. Stale peer copies cannot restore an older cover or a cleared author, rating or series. Keep the search index aligned with retained metadata.
- **Delete automatic copies** — Remove individual automatic database backups from Data & Storage after confirming the date and size, without changing the current library or other copies.

### Features & Enhancements

- **Android reminder broadcast validation** — Reschedule reminders only for the five supported system actions; ignore missing, unknown and lookalike broadcast actions before accessing alarms or preferences.

- **Android security analysis** — Compile our maintained Kotlin plugins for CodeQL using the locked Tauri API, without a native build or APK packaging; stop excluding plugin sources as vendored code.

- **Release cache isolation** — Remove persistent Cargo/pnpm caches from signed release builds, reject tags outside main, and remove the separate release dry-run workflow.

- **Reliable local option clicks** — Keep native select controls clear of reading-reminder toasts during release verification, retaining the real click and persistence assertions.

- **Local E2E release verification** — Run the complete native E2E suite locally before tagging. GitHub keeps unit tests, lint, typechecks, security scans and release builds without hosted E2E jobs, nightly schedules or native test-binary builds.

- **ZIP maintenance patch** — Update to zip 9.2.1, including its writer cleanup and getrandom build fix.

- **Follow-up dependency updates** — Update translation rendering, icons, logging, Unicode widths and ZIP parsing.

- **Sync dependency compatibility** — Keep docs and blobs versions aligned until their coordinated upgrade is available.

- **Workflow efficiency** — Run automatic CI once on main, select relevant gates without losing coverage after cancellations, share verified frontend assets with native checks, and share one frontend/icon build across release platforms. Workflow and helper shell checks protect job selection; release jobs require installers and signatures before publication. Manual releases use the exact requested tag; patch releases are marked prereleases. Docs-only updates no longer redeploy the product landing page.

- **Release branch maintenance** — Pull requests and manual CI check `1.6.1`, and Dependabot targets the active release branch.

- **Dependency maintenance** — Update the JavaScript, Rust and CI dependencies, preserve hotspot discovery in the mDNS upgrade, and adapt neural speech to the new ONNX environment API while retaining compatibility with installed runtimes.

- **Updated screenshots and user guides** — Fresh public-domain books and cultural feeds illustrate the current desktop and phone layouts, with a placement guide, reading rhythm, attached notes and optional navigation.

- **Optional Discover and Feeds tabs (#173)** — Settings → General can hide either destination from the phone bottom bar and desktop sidebar on each device. Remaining tabs fill the space; restoring a tab retains its data and keyboard shortcuts keep their existing numbers.

- **Audiobook media controls** — Supported system controls show artwork, playback state and position, and can move between chapters.
- **Generated audiobook metadata** — Opus files embed book and chapter tags, including large chapter lists, with atomic cancellation-safe finalization.
- **Terminal chapter names** — The TUI reads EPUB 3 navigation or EPUB 2 NCX chapter titles in spine order and retains numbered fallbacks.

- **Statistics share footer** — Share cards are branded “Theorem”; recently read covers stay within a three-column footprint so the footer remains visible with fewer books.

- **Daily Review stays dismissed** — Dismissal now survives app restarts for the local day; completion updates immediately and remains complete after annotation changes. The fullscreen overlay renders outside Library scrolling/containment, preventing clipping and stray scrollbar tracks, and a fresh day resets it while the app stays open.
- **Cover images from URLs** — Desktop and mobile download and validate cover images in Rust, avoiding WebView CORS restrictions. The editor blocks Save while loading, ignores stale results, and preserves the previous cover after failure.
- **Readable one-time onboarding** — Reading setup and the optional guide share a responsive layout with explicit page-width tokens, app illustrations, and persistent footer actions. Sidebar and Library control icons share 16px Lucide glyphs and bare-button styling.

- **Existing reading history and XP** — Existing readers receive daily XP from retained reading activity, including profiles that already enabled a rhythm. Fractional minutes are supported and repeated backfills preserve awards. Library view and filter icons are larger and use bare icon controls, with rows and funnel glyphs. Statistics has equal-sized level badges, a weekly completion check and explicit scheduled goal changes, brighter earned achievements, and icons in place of emoji.

- **Reading rhythm and levels** — Choose a flexible weekly reading goal, see a compact read-only level journey in Statistics, and earn lasting XP and numbered levels. Weekly goals are edited in Settings. Goals start with a suggested four days per week; five reading minutes qualify a day. Daily goals and streaks stay separate. Upgraded devices merge reading contributions and awards without duplication; older statistics remain compatible.
- **Reading-first setup** — A short optional-goal setup leads to Library or Discover, with the full feature guide available on demand. Completed steps survive restart. Mobile navigation keeps its labels and shared destination order. Reading-day selectors use the app dropdown. Library retains its earlier action toolbar; selection starts in the book context menu and folder management lives in Settings. The first selected book is retained when entering selection mode.
- **Accurate reading intervals** — Short sessions retain fractional minutes, midnight sessions count toward the correct local dates, hidden readers do not start a timer, and clock corrections no longer change elapsed reading time. Failed native records persist for safe retry. Fractional durations display without long decimals, and successfully opening a book adds a continue-reading cue to its existing card before a page turn.
- **Replay-safe reading records** — Added an immutable native reading-chunk API so retrying a recorded interval cannot add its minutes twice. The legacy additive session command remains supported.

- **Daily Review Card Stack in Library** — Upgraded the static Daily Highlight banner into an interactive physical 3D card deck embedded at the top of the Library feed. Controlled by `settings.showDailyHighlight` ("Daily Review"), the deck resurfaces daily reflections with stacked card layers, tap-to-advance, drag-tilt, fling gestures, source jumping, and session dismiss. Once reviewed or dismissed, it collapses cleanly to leave the book grid unencumbered.
- **Swipe Actions on RSS Articles** — On touch screens, swiping an article row right marks it read and swiping left deletes it with an Undo toast (`SwipeableArticleItem`), for one-handed triage in Feeds.
- **Bookmark Ribbon Cards and a Physical Card Deck** — Bookmarks in the Workbench are shown as ribbon cards with their page or position instead of empty quote blocks, and the review deck now looks like a physical card deck with visible layers underneath.
- **Refocused Workbench Workspace** — Workbench is refocused exclusively on deep search, filtering, and browsing across Highlights, Notes, Vocabulary, and Bookmarks without daily takeover interruptions, while retaining an on-demand deck Card View toggle (`viewMode === "cards"`).
- **Library List View Details (#159)** — Enhanced the library list view row cards with dedicated format badges, series and volume index annotations, compact progress bar visualization, and relative date indicators for last read and added dates, maintaining a fixed 96px virtualized row height.
- **CLI Scripting & Headless Follow-ups (#162)**:
  - Added `--data-dir <path>` global option and `THEOREM_DATA_DIR` environment variable support to run headless commands against arbitrary libraries, external drives, or testing sandboxes without modifying default application data paths.
  - Added `theorem highlights export [--format md|json|csv] [--book <id>] [--since <date>] [--out <path>]` for scripted Obsidian markdown, JSON, or CSV highlights and notes extraction suitable for external cron jobs and PKM tools.
  - Added `theorem highlights card [<id>] [--book <id>] [--theme dark|sepia|tinted|light] [--format square|story] [--out <path>] [--out-dir <dir>] [--no-note]` for scripted headless Bauhaus highlight share card generation as standalone PNG or vector SVG images with automatic typography fallbacks and design tokens.
  - Added `theorem feeds import <file.opml>` and `theorem feeds export [--out <file.opml>]` for importing and exporting RSS/Atom subscriptions via standard OPML format.
- **Connected Library Folders Management** — Added a dedicated Library Folders section in Settings (`Settings → Storage → Library Folders`) to connect, rescan, and manage external folder roots on desktop and mobile. Integrated folder filtering and book counts directly into the Library filter panel with safe folder disconnect workflows.

### Bug Fixes

- **CI screenshots** — Preserve WebKit presentation updates with Mesa software compositing, and cancel stalled WebDriver requests instead of waiting for a five-minute header timeout. Keep the real UI and screenshot assertions.

- **Library after Settings** — Returning from a scrolled Settings page resets the shared outer viewport so Library is fully visible again, while preserving the book grid’s own scroll position.

- **Attached notes in Workbench (#170)** — Notes now includes highlights with attached note text, including existing saved annotations. Counts update when notes are added, edited or cleared, and highlights remain available in Highlights. Real-app coverage verifies reader note saving and both kinds of notes after restart.

- **Nero audiobook chapters** — M4B attachments recognize Nero `chpl` chapters when QuickTime chapters are absent.
- **Generated audiobook checksums** — Ogg pages use the correct checksum, verified by an independent reader.
- **Terminal Unicode truncation** — Column truncation respects CJK display widths, combining marks and joined emoji.

- **Offline laptop hotspots** — Local IPv4 discovery follows network interfaces as they appear and disappear, allowing paired devices to find each other on a laptop-hosted hotspot that is not the default route, without an internet relay.

- **RSS Channel Title Deduplication** — Fixed an XML parsing bug in the RSS engine where an RSS 2.0 `<channel><image><title>` block duplicated or overwrote the parent feed title.
- **EPUB Note Saving** — Fixed an issue where clicking "Add Note" from the highlight color picker triggered a delayed dismissal that cleared selection context, preventing the "Save" button from saving the note.
- **Mobile Smart Shelf Modal Scrolling** — Restructured modal layout with an internal flex column container so the shelf form and conditions list scroll properly within the viewport on mobile devices.
- **Workbench PDF Note Navigation** — Opening PDF documents from freehand notes and annotations in the Workbench now jumps directly to the target annotated page instead of defaulting to the first page.
- **Light Theme Switching** — Ensured explicit light theme selections override OS system dark mode styles and color schemes, preventing unintended dark overrides in EPUB and app reader views.
- **Mobile Library Card Overlap (#164)** — Fixed an issue where switching between tabs on mobile caused virtualized library book cards to collapse to zero height and stack on top of each other upon returning to the Library.

## [1.6.0] - 2026-10-26

### Smart Shelves & Sub-Shelves

- **Smart Shelves (#132)** — Introduced dynamic, automated smart shelves powered by native filter rules (reading status, tags, series, authors, and formats). Smart shelves dynamically recompute membership on library changes without manual bookkeeping, preserving upstream layout and custom shelf sorting.
- **Hierarchical Sub-Shelves (#138)** — Added one-level nested sub-shelves to organize large libraries hierarchically. Create and navigate sub-shelves with breadcrumbs, dedicated parent-child navigation, and unified shelf action controls.

### Library & Organization

- **Preserve Source Folder Structure (#133)** — Ingesting folders now preserves folder hierarchy with an integrated Source Folder browser chip strip. Users can toggle between preserving directory hierarchy or flat importing, filter the library view by source folder, and keep library organizations in sync with external storage trees.
- **Bulk Selection UX Overhaul (#134)** — Completely redesigned filtered bulk selection. "Select All" now selects all filtered items across virtualized rows; selections automatically clear on filter shifts to prevent accidental batch operations. Features a solid full-width bottom toolbar with explicit icon+label buttons, mobile-optimized single-row control layout, Esc key dismissal, and 1-click Undo toast protection on batch mark read/unread.
- **Dynamic Read/Unread Toggles** — Replaced dual "Mark Read" and "Mark Unread" buttons with an intelligent, dynamic toggle across both the bulk selection toolbar and right-click book context menus. If all selected items are completed, the action displays "Mark Unread"; otherwise "Mark Read".
- **Bookmarks Are a Workbench Tab** — Bookmarks now open inside the Workbench like Highlights, Notes and Words: same title, same tab row with the source and sort menus beside it, and no jump to a separate Bookmarks page. `Ctrl+7` still opens the Bookmarks tab directly.
- **Shelves Layout & Header Unification** — Standardized Shelves page layout, header spacing, and toolbar button styling (`TOOLBAR_BUTTON_PRIMARY`, `TOOLBAR_BUTTON_BASE`, `TOOLBAR_ICON_BUTTON`) with Library viewport standards. Action buttons, search, and back navigation remain permanently accessible across empty and populated states.

### Reader & Comics

- **Continuous Strip Comic Reading (#135)** — Added an optional continuous vertical strip view for CBZ/CBR comic books with bounded DOM image virtualization and adaptive preloading, eliminating page-turn friction for webtoons and vertical-scrolling comics.
- **Streamed Native Comic Ingestion (#136)** — Streaming archive decompression in native Rust avoids whole-archive memory buffers, dramatically speeding up multi-gigabyte comic imports and preserving CBR binary responses.

### Shell, Stability & Remote Announcements

- **Log files & Export Logs** — Theorem now keeps a rotating log file (`theorem.log` in the platform log folder, at most ~10 MB) with native errors, every Rust panic (location and message, quoted text redacted) and errors caught by the app's error screens. **Settings → About → Export Logs** saves them as a zip with the app version and platform to attach to a bug report; the home folder is written as `~`, and no books, notes or device keys are included.
- **No web inspector in release builds** — Shipped builds no longer include the webview developer tools; `pnpm dev:*` and debug Android builds still have them (cargo feature `devtools`).
- **Fewer native crashes** — A panic on one sync or dictionary thread no longer leaves its lock poisoned and crashes every later sync and lookup; the app recovers the lock and carries on. A system without a usable TLS backend now gets a "could not start the network client" error on feeds, articles and catalogs instead of a crash.
- **Android Crash Prevention & Memory Management (#137)** — Resolved startup crash loops and out-of-memory crashes on Android by deduplicating native runtime initialization, adding aggressive webview memory trimming on backgrounding, and safely validating book files before reopening last-read state.
- **Remote Announcements Banner** — Added a non-intrusive, zero-HTML remote announcement system (`src/ui/AnnouncementBar.tsx`) delivering project updates, advisories, and release notes to all installations from a dedicated edge Cloudflare Worker (`announcements.fundaments.work`). Announcements are fetched asynchronously with a 24-hour local cache, fail-open resiliency, persistent local dismissal, and responsive mobile/desktop layout with severity badges (`Notice`, `Advisory`, `Alert`).
- **Zero-HTML AST Parser & Linkifier** — Pure AST linkification (`src/core/lib/announcements.ts`) that strictly validates `https://` URLs without credentials, trims balanced punctuation and parentheses, and converts `**bold**` markdown syntax into React elements without touching `dangerouslySetInnerHTML`.
- **Reader Isolation** — Announcement banners are strictly isolated from the reading view (`ReaderPage`), preserving a distraction-free, zero-chrome reading experience.

### Monetization & Creator Support

- **Buy Me Momo Integration** — Added a native support link for Nepal's creator-funding platform Buy Me Momo (`https://buymemomo.com/usefundaments`), allowing domestic (eSewa, Khalti, Connect IPS) and international supporters to fund Theorem's development.
- **Monthly Cadence Engine** — A recurring 30-day cadence model (`src/core/lib/support-prompt.ts`) keeps the support prompt gentle and unobtrusive: visible on first run, dismissed or clicked prompts hide for 30 days locally without polluting P2P sync CRDT state.
- **Support Placements** — Added an authentic crescent-dumpling `MomoIcon` to the desktop sidebar footer (both expanded and collapsed layouts), the mobile titlebar header cluster, and a permanent entry in Settings → Links.
- **Safe External Opener** — Unified external link launching (`src/core/lib/open-external-url.ts`) dynamically invoking `@tauri-apps/plugin-opener` on native desktop/mobile platforms with fallback to `window.open` in browser environments.

### Backup & Data Safety

- **Startup integrity guard** — Once a day, and on every app update before migrations run, Theorem checks its database with `PRAGMA quick_check` and keeps a rolling copy of it (`db-snapshots/`, the two newest). A damaged database or a failed migration is no longer only logged while the app starts with an empty library: it is reported to the app, which can put a snapshot back. The check costs about 0.4 ms per MB of database (25 ms for a 56 MB library, 210 ms for 566 MB, warm cache). After an update the copy is made before migrations, as their rollback point; on the daily check it is made in the background once the window is open, so it no longer delays that start (0.7–3 s on a 400 MB library).
- **Streaming backups** — Backups are now one `.theorem-backup` file (a zip: manifest, a consistent SQLite snapshot, book files, generated audiobooks and, optionally, dictionaries) written entry by entry in Rust, so large libraries no longer run out of memory. A backup never carries this device's sync identity (device id, paired devices and their sync tickets) or OPDS catalog passwords. On Android the file is streamed into Downloads/Theorem.
- **Backup & Restore in Settings** — Settings → Data & Storage now has Create Backup File (with an option to include dictionaries), Restore from Backup (shows when the backup was made and what it holds, then asks before replacing the library; the previous database is kept as `theorem.db.pre-restore`) and the automatic copies with a Restore button each. The old JSON "backup bundle", which loaded every book into memory and could never be restored, is removed.
- **Recovery screen** — When the startup check finds the database damaged or an update cannot migrate it, Theorem opens a recovery screen (restore an automatic copy, restore a backup file, or continue anyway) with all writes paused, instead of starting with an empty library.

### Discover & OPDS Catalogs

- **A new Discover page, curated on our server** — Discover is now a front page fed by our own OPDS catalog (`catalog.fundaments.work`), so its shelves, subjects and search change without an app update: a large search over all ~78,000 Gutenberg books (your language first) with recent searches kept on this device, the newest Standard Ebooks editions as hero cards, hand-picked shelves, subjects as tiles with their book counts, and a "Bring your library" card. The page is kept on the device for offline use; catalogs you add are never stored.
- **Your catalogs as tabs** — Catalogs you add (your school, university or library, or your own Calibre, Kavita or Komga) appear as tabs next to Discover; with none added there are no tabs at all. The in-app storefront and the built-in Project Gutenberg and Standard Ebooks tabs are gone (their books are on the Discover page); one you had signed in to is kept.
- **Browse any OPDS catalog** — Discover is now one row of sources: the curated storefront, Project Gutenberg, Standard Ebooks and every catalog you add. Catalogs added in earlier versions were saved but never browsable (the full browser was unmounted); they all work now. Sections, shelves with *See all*, a trail with Back, server search with a local-filter fallback, sort/language/format filters, series and covers, and books that load as you scroll on a virtualized grid.
- **OPDS 2.0 and real-world Atom** — A single Rust parser (`theorem-core::opds`) reads OPDS 1.0–1.2 Atom, OPDS 2.0 JSON, OpenSearch descriptions, HTML pages that advertise a feed, facets, indirect acquisition, prices and authentication documents. It runs natively on desktop and Android and through WebAssembly in the web build, so every platform behaves the same. Tested on real Gutenberg, Standard Ebooks and OPDS 2.0 reference documents plus Calibre, Komga/Kavita and Feedbooks-style output.
- **Sign in to private catalogs** — HTTP Basic sign-in using the server's own labels; credentials stay on the device, are never synced, and are saved only after the server accepts them. Adding a catalog checks the address first and explains what is wrong (`opds://` links, `host:port`, LAN addresses and HTML discovery are accepted).
- **Honest downloads** — Purchases, loans, subscriptions and DRM-locked files (Adobe ADEPT, Readium LCP) are labelled instead of offered as downloads. Downloads stream with progress, go through the same import as "Add Books", and a login page that answers where a book should be is refused.
- **Native network layer** — `opds_net.rs` replaces the old fetcher: content negotiation, redirect-aware relative links, typed errors (sign-in, 403/404/429, timeout, size), 25 MB catalog cap. The CLI's `opds` commands use it too.
- **Gutenberg covers** — Gutenberg search results now show real covers and open straight to the book's downloads.

### Phones & Navigation

- **One navigation order everywhere** — The desktop rail, the phone bottom bar and `Ctrl+1`–`5` now share one order from one list (`nav-items.ts`): Library · Shelves · Discover · Feeds · Workbench (your books, new reading, your notes). Before, each had its own order and the desktop called Feeds "Snapshots". Statistics and Settings sit together at the foot of the rail on desktop (top bar on phones). Shortcuts follow the screen: Discover is now `Ctrl+3` (was 6), Feeds `Ctrl+4` (was 3), Workbench `Ctrl+5` (was 4), Statistics `Ctrl+6` (was 5); Bookmarks stays `Ctrl+7`.
- **Discover and Bookmarks on phones** — The 2026-02 removal of the mobile drawer left both without an entry point. The bottom bar is now Library, Shelves, Discover, Workbench, Feeds; Settings moved to the top bar beside Statistics; Bookmarks is a Workbench tab (with Highlights, Notes and Words). The tab row never scrolls away on small phones: below `sm` only the active tab shows its label.
- **One Bookmarks entry point on desktop** — The sidebar no longer has a separate Bookmarks icon; Bookmarks is a Workbench tab on every screen size, and the Workbench icon stays lit while you are on it. `Ctrl+7` still opens it.
- **Markdown export hidden where it cannot run** — Export only works in the desktop app, but Android and the browser still showed the whole Markdown Export section with a disabled folder picker. It is now hidden there, the Settings tab is called Devices, the reader's annotations panel shows the export status only when export is set up on desktop, and onboarding no longer promises export on phones.
- **Keyboard shortcuts follow the platform** — `Ctrl` in a shortcut now means Command on macOS and Control elsewhere; labels show ⌘/⇧/⌥ on a Mac. `Ctrl+6` opens Discover (it duplicated Workbench).

### Accessibility & Responsiveness

- **Audited with axe-core on every screen** at 1280, 390 and 320px (see `docs/accessibility.md`): the final run reports no violations, no horizontal overflow and no target under 24px.
- **Dialogs and reader panels are named; closed panels are inert** — `Modal` was labelled by an empty heading, and the reader's closed panels stayed tabbable and announced. Reader sliders, "more actions" buttons and the retention select now have names; Settings toggles report which choice is selected; annotation cards no longer nest controls inside a button.
- **Shelf and pairing controls are named** — the Create Shelf and Add to Shelf dialogs were announced only as "Dialog" and now carry their titles (Create Shelf gained a visible title and a Close button); the Markdown export folder field, the new-shelf and shelf-search fields, and the send button for a pasted pairing code had no name beyond a placeholder or an icon.
- **Contrast** — muted text on muted surfaces (3.9:1) and the reading themes' muted/secondary text (3.3:1) now reach 4.5:1; text is no longer dimmed with `opacity`.
- **Phones** — the page title is always in the accessibility tree, the title bar is a `header` landmark, the reader has a main region, and sliders, swatches, breadcrumbs and toolbar buttons meet minimum target sizes.
- **Library and Shelves toolbars use the phone row** — Add stretches across the row and the icon buttons are 44px, instead of a small desktop cluster pushed to the right.
- **No more overflow from long paths** — a long folder path in Settings (the Neural Voice "N MB at /home/…/tts" line) wrapped past the screen; setting descriptions now wrap anywhere.

### Highlights

- **Cross-page highlights stay one highlight** — A selection that overlaps or touches existing highlights (the second half of a sentence on the next page) merges into one: the oldest keeps its id and notes, its range becomes the union, and the others are removed with sync tombstones. Merging never crosses chapters.
- **Touch selection** — The toolbar anchors to a visible rect (not the last rect on the next page), waits for a handle drag to settle, and touch selections never turn the page.

### Sync Security

- **Only your approved devices can connect** — Before, any device on the same network could connect to Theorem's sync, download any file the app could read (including its database and private sync key, by asking for a "book" named with `../`), and pair itself without a secret. Now every sync connection, incoming and outgoing, is refused unless the other device is paired, checked by its cryptographic identity, not its address (an approach like KDE Connect's and Syncthing's).
- **Pairing needs the QR code and your approval** — The QR code carries a one-time secret that works once, for 10 minutes, and stops working when the dialog closes or after five wrong attempts. The device showing it then asks "Pair this device?", and both screens show the same 6-digit code to compare, so a photographed QR code cannot pair a stranger's device unnoticed. Pairing codes from older versions are refused with a request to update.
- **Book transfers send only books** — A request names a book, never a path; only book files are sent, links are resolved first, and downloads always land in Theorem's own book cache.
- **Synced data cannot plant paths or settings** — File paths in synced books are ignored, odd book IDs are skipped, and only the settings that sync can be written by another device.
- **Unpairing takes effect at once, on both devices** — The device can no longer connect, even over a connection that was already open, and the data shared with it is removed from this device. The other device is told and removes this one from its list too; if it was off, it does so (and says "… removed this device") the next time it tries to sync.

### Sync

- **Sync conflicts you can see and undo** — When the same book's details or a note were changed on two devices before they synced, the newer change used to win silently. Settings → Device Sync now lists such conflicts with both versions, and "Use the replaced version" brings the other one back. Changes made one after the other are never reported.
- **Devices have real names** — Instead of both being "Theorem Device", a device is named after the computer, or the phone's maker and model, and can be renamed in Device Sync; the other device picks up the new name on its next sync.
- **An offline device is noticed in seconds** — A sync with a device that is off now reports it after about 6 seconds instead of 30, and Device Sync shows it as offline within about 15 seconds.
- **Deleted items stay deleted, even for a device away for months** — Deletions are now kept in the sync data permanently, so a device that comes back after more than 90 days drops what was deleted meanwhile instead of restoring it.
- **A deletion is not undone by a device that still had the item** — When a device that had been away came back still holding an item deleted meanwhile, the sync engine could put that older copy in place of the deletion on the device that deleted it, so the item reappeared there and, after deletion records expired, stayed. Each device now notes the deletions it makes and puts one back, exactly as it was, when an older copy replaces it.
- **An edit is no longer lost behind a device in the middle** — With three devices where one sits between the others (A and B paired, B and C paired), B passing on a book it had received could hide a newer edit made on A in the meantime, so the edit never reached B or C until the book was edited again. The newest change now wins, whichever copy was written last.
- **A sync cut off midway finishes** — If the connection dropped (or the app closed) after the items arrived but before their contents did, those items never appeared on that device, however often it synced again. Their contents are now fetched on the next sync, and such a sync no longer stalls for minutes waiting for them.
- **A large library's first sync is not "Peer offline"** — The first sync of thousands of books and highlights takes minutes; after 30 seconds the round used to give up and call the other device offline while the two were still exchanging. It now waits as long as items keep arriving or the other device still answers.
- **A large library's first sync is five times faster** — Highlights and notes now travel as one sync entry per book instead of one per highlight. A library of 5,000 books with 50,000 highlights is 10,000 entries instead of 55,000: its first sync with a newly paired device took 62 seconds instead of 5.7 minutes, and each device's sync data shrank from about 90 MiB to under 40 MiB. Edits to different highlights of the same book on two devices both survive, and a highlight deleted anywhere stays deleted, even on a device away for months. Devices still on an older version keep getting one entry per highlight until they update; pairings made before keep their existing entries, which are still read.
- **Each change syncs on its own** — Notes, shelves, words, feeds, articles and deletions are now sent one item at a time instead of as whole lists every round. Devices still on an older version keep getting the lists until they update.

### Interface Polish

- **Sync button that looks like sync** — The titlebar's sync button had a sort-like arrow icon. It now shows a refresh icon that turns while syncing, and with no paired device it opens Settings → Devices instead of doing nothing.
- **Library sort and filter in plain words** — "ASC/DESC" became "A to Z" or "Newest first" depending on what is sorted, statuses read "Unread / Reading / Finished", "Unshelved" became "Not on a shelf", and the duplicate "Recent" button is gone. The phone sheet and the desktop popover are now one component, so they no longer drift (the desktop one said "Read" where the phone said "Reading"), and the phone sheet no longer cuts off its last section.
- **Onboarding that holds still** — Every step now has the same height, so Back and Next stay under the pointer, and sync is described as it works: directly between devices on any network, not "over LAN" (Settings → Devices said the same).
- **Empty states that lead somewhere** — An empty library names the formats it takes and links to Discover for free books; the Workbench's empty state says "No Highlights or Notes Yet" instead of the internal word "annotations".
- **Books open in the dark reading theme on new installs** — matching the dark interface instead of flashing a white page. A theme you already chose is kept.
- **Text sizes on buttons and inputs finally apply** — A global style outside Tailwind's layers overrode the size, weight and line height set on every button, input and select since February, so chips, tabs and toggles rendered at body size. Element defaults now sit in the base layer, and links take the colour they are given.
- **Workbench tabs are labelled on phones** — All, Highlights, Notes, Words and Bookmarks each show their name under the icon instead of icons that had to be guessed.
- **"Last read" sort is complete** — Books never opened are ordered by when they were added instead of arbitrarily, and an unreadable date no longer scrambles the order. The old "Recent" button, which only re-selected the default sort and so seemed to do nothing, is gone.
- **Reading settings show their effect live** — The settings panel no longer greys out the page, so a new font, size or theme can be judged while choosing it. Clicking the page still closes the panel.
- **Every Settings tab visible on phones** — The tabs were a sideways-scrolling row of wide buttons that hid four of six; they now wrap into a grid. About names the maker correctly ("Fundaments") and drops the developer-only stack line.
- **Room above the first line on desktop** — The reader toolbar sits over the top of the page, and the first line of text nearly touched it; the page now leaves a proper margin above and below the text.
- **Feed names fit, and feeds open from the keyboard** — A feed's refresh and remove buttons kept their space while hidden, cutting names to "The Pub…"; they now take no room until the row is hovered or focused. Each feed in the sidebar is a real button, reachable with Tab and opened with Enter or Space.
- **Workbench speaks its tabs' language** — Its subtitle read "4 annotations • 6 terms"; it now says "3 highlights, 1 note from 1 book · 6 words", matching the Highlights, Notes and Words tabs.
- **Shelf cards keep a readable size on wide screens** — The shelf overview picked its column count from the window width while its content stops widening, so a 1920px window made six narrow cards and cut names to "Adven…". Columns now follow the content width, at least 14rem each.
- **A calm progress bar in long books** — The reader's progress bar drew a tick for every chapter, so books with many short chapters showed a dense row of marks. A chapter's tick now appears only when it has room around it: a book with a handful of chapters keeps them all, one with hundreds shows a plain bar. Hovering the bar with a mouse still names the chapter under the pointer; touch only drags.
- **One search engine everywhere** — Searching highlights, notes, words, bookmarks, shelves and a catalog's loaded list now uses the same matcher as the Library (typo-tolerant, best match first), instead of a second, simpler one that ranked differently. Word search also tolerates typos now rather than needing an exact fragment.

### Command line

- **The `theorem` command runs without a display** — It built a hidden app window just to find the library folder, so on a server, over SSH or in a container every command crashed. It now finds the folder itself and opens the database directly. `theorem sync` still needs the app's sync engine and says so instead of crashing when there is no graphical session.
- **The command line sees the library the app keeps** — Since 1.6.0 the app stores books and highlights in SQLite, but the CLI still read and wrote the old list in the app's settings copy, so it showed an empty library, and books it imported were missing from the app or rejected highlights with a FOREIGN KEY error. It now lists, edits and removes the same books and highlights as the app, registers imports the way the app does (book row, file, cover, search entry) and stamps edits so sync can tell them apart. Shelf changes run in one write transaction, so two commands at once no longer lose each other's changes.
- **`library add` and `library import` say what happened to every file** — Files that fail are listed with the reason and the command exits with 1; files already in the library (same content) are skipped and named; paths are stored as absolute paths; series and volume number are kept; a folder that links back to itself no longer loops forever; and a big import is written in one transaction (3,000 books took 21 seconds).
- **`theorem storage cleanup` goes by the library's records** — It compared the leftovers against the very table it was cleaning, so it never found any, and when that read failed it treated the library as empty and deleted every book file and cover. It now keeps whatever has a library record, books synced from other devices included, removes the rest, and stops with an error when it cannot read the library.
- **The command line no longer writes behind the running app** — The app keeps the library in memory and wrote its copy over changes made with `theorem` while it was open, and sync then spread the old copy. Commands that change the library now stop with exit code 5 and a message while the app runs (`--force` overrides), reading commands still work, and the app waits for a running command to finish before it starts.
- **`theorem read` and the text interface print readable text** — Chapters came out as one line with the page title, style sheets and scripts mixed in and entities such as `&eacute;` left as written. Headings and paragraphs are now separated by blank lines, list items and line breaks start new lines, preformatted text keeps its spacing, and only the visible text is printed. In-book search positions are unchanged.
- **`theorem help` works, and a mistyped command no longer opens the app** — `theorem help` and `theorem help <command>` print help. A misspelt command, a lone option such as `theorem --json` or a file that does not exist used to start the app window instead (or crash without a display); they now print a usage error and exit with code 2. Only `theorem` alone, or files and links to open, start the app. On Windows, `theorem` commands print in the terminal they were run from.
- **A damaged or old library copy no longer crashes `theorem`** — Commands stopped with a Rust panic when the app's saved library copy had an unexpected shape. They now print what is wrong and exit with an error.
- **`theorem feeds` works with the app's feeds** — Feeds were written to an old copy the 1.6.0 app no longer reads, so feeds added from the command line never appeared, and the CLI's own parser named a feed after its first post, took an Atom podcast's audio file as the article link, kept no dates and garbled accented text in CDATA. The CLI now uses the app's feed parser and its feed tables: the feed's own title, the article link, publication dates, and readable text. A web page that is not a feed is refused, `feeds refresh` reports each feed that failed, and removing a feed also removes it on your other devices.
- **`theorem opds download` downloads like the app** — It saved whatever the server answered, a sign-in or "buy" page included, under an extension guessed from the catalog, with no size limit. It now uses the app's download: web pages and empty files are refused, the file is named by its real type, the size cap applies, and the book goes through the same import as `library add`. A failed download exits with code 4, an entry that is not in the catalog with 3.
- **`theorem stats` shows the right reading time** — The app counts reading time in minutes, but the CLI divided it by 60 again, so 10 hours showed as 10 minutes. Reading time is now shown in hours and minutes, streaks in days and the goal in minutes a day, and a library with no reading yet shows zeros instead of an error.
- **`theorem search` takes any text** — A quote, a hyphen or a word like AND in the search failed with a database syntax error, and only whole words matched. Every word you type now has to appear in the title or author, as a whole word or the start of one, and `--limit` sets how many results are printed (50 by default).
- **Exit codes and errors scripts can use** — `theorem` now exits with 2 for a command line that does not make sense, 3 when a book, shelf, highlight, feed or catalog entry does not exist, 4 when the network failed and 5 when the app is running; other errors stay 1. With `--json`, errors are printed on standard error as `{"error": …, "exitCode": …}`. Setting `NO_COLOR` turns colors off.
- **The text interface starts with the first book selected and stays idle** — Enter did nothing until you moved the selection, and the screen was redrawn five times a second while nothing happened. The first book is now selected, and the screen is drawn only after a key press or a resize.

### Under the Hood

- **End-to-end tests against the real app** — A new suite (`pnpm e2e`, `docs/testing-e2e.md`) drives the desktop app the way a person does: it clicks, types, picks files and reads the screen, in an isolated data folder. It found the reading-position bugs fixed above, and it is the behaviour spec the 2.0 interface must pass unchanged.
- **Sync tested between real devices** — Scenario tests run real sync nodes with their own data: three devices with one in the middle, devices away for months, a sync cut off midway, a relay-only connection, older app versions, and a 5,000-book / 50,000-highlight library. They found the sync fixes listed above.
- **Typed errors** — Every native command error now has a kind (busy, damaged, constraint, not found, invalid input, I/O, network, internal). The text the app receives is unchanged; the command line picks its exit code from the kind.
- **Smaller modules** — The database, the command line and the app setup were split into one module per area, with no change in behaviour.
- **Dependencies** — One version each of `reqwest` and `rand`; rodio 0.23, rars 0.11, React 19.3.1 and current Tauri plugins.

### Fixed

- **The window moves again (#163)** — Dragging the title bar never moved Theorem's window (the permission it needs was missing), which showed once the window was no longer maximized, and a double-click on the title toggled maximize twice so nothing happened. Both title bars now drag and double-click to maximize, and the reader window drags from its whole bar.
- **A save that fails says why** — When the library could not be saved because the database was busy or damaged, the message blamed full browser storage. It now says the library is busy and to try again in a moment, or that the database is damaged and to restore a snapshot in Settings → Data & Storage.
- **Reopening a book no longer forgets your place** — While the reader restored your position, a page-change event that did not exactly match the saved spot reset the book to page 1 and erased the saved position (seen in about one reopen in three by the new end-to-end tests). A mismatch now only waits for the restore to finish.
- **Pages you turn right after opening a book are remembered, and it reopens on the same page** — Opening a book held back position saves for a second; pages turned in that second were never saved (and a stale timer could keep the hold on for the whole visit), so the book reopened on page 1. A page turn now ends the hold at once, and no longer gets undone by the jump to the start that a new book makes a moment after opening (a page turned in that moment snapped back to page 1). Separately, re-applying the reader's styles dropped foliate's base sheet (line height, orphans/widows) from chapters loaded afterwards, so the same chapter could break into pages differently on the next open and the book came back one page early.
- **Highlights load in one step, and unreadable ones are reported** — At startup every stored highlight and note was sent to the app as a separate JSON string and parsed one by one, and a damaged one vanished without a trace. They now arrive parsed and checked in one payload (with 50,000 annotations: webview work about 105 → 72 ms, payload 19.7 → 18.2 MB), and a damaged one is logged with its id (never its text).
- **Android source folders show their name** — The Source folders list showed an Android folder as its raw `content://` address. It now shows the folder's name, and where it is only when two folders share a name.
- **Browser build keeps libraries over 5 MB** — The browser build saved its library, feeds and settings in localStorage, whose ~5 MB limit a dozen books already exceed; saving then stopped without a word and the books were gone after a reload. Stores now live in IndexedDB (existing data moves over on first start), and a save that still fails shows a notice instead of failing silently.
- **Highlights in feed articles are saved** — The database enforces that a highlight belongs to a stored book, and an article is not one, so highlights and notes made in an RSS article were refused when saved and gone after a restart. They are now stored, and Storage cleanup no longer treats them as leftovers of a deleted book.
- **Browser build: feed unread counts after a reload** — The browser build keeps only recent articles, but saved each feed's unread count from before that cut, so a feed with years of items showed 100 unread above a handful of articles. Counts are now taken from the saved articles.
- **Removing a favourite, a tag or a rating now syncs** — Book details were merged as a union, so undoing something on one device was merged back from the other, and an older copy could undo a rename. Edits are now timestamped and the newer one wins, removals included.
- **Deleted books came back after 90 days** — Deleting an item left its sync entries behind, and once the deletion record expired every device restored the item from them. Deleting now removes them.
- **Sync rounds report what really happened** — An unreachable device showed "Already in sync" and was treated as synced; "last synced" changed even when nothing was exchanged; the status could stay on "syncing"; unpairing a device could make the next book download fail with "peer not available".
- **Sync never overwrites newer edits** — Merges now run one at a time and apply onto the current library, an older note, word or settings copy no longer replaces a newer one, a peer's edit to something you changed seconds before is no longer dropped, and re-reading a book from the start keeps progress and position together. With several devices, the newest copy wins instead of a random one.
- **Sync data survives a slow start** — Theorem deleted its sync databases when the sync engine took more than 15 seconds to start, as it can on a phone waking up. A damaged list of paired devices is now kept aside instead of being replaced by an empty one.
- **Books and deletions received between syncs are kept** — A book or a deletion that arrived from another device while both were open showed in the library but was not saved, so a restart undid it until the next full sync.
- **Pairing codes work without internet** — The QR code now lists addresses the other device can reach directly on the same network, plus the relay.
- **Faster sync rounds** — Each round now reads only what changed since the last one instead of every entry (covers included), and no longer rewrites unchanged books. Quick sync covers every paired device, and Settings shows which devices are online.
- **The daily reminder never reminded anyone on a phone** — It was a timer inside the app's webview, which Android pauses as soon as Theorem leaves the screen, and even then it only showed an in-app toast. Android now keeps the reminder itself (native code, not the webview): it arrives with the app closed, is scheduled again after a restart, an app update or a clock change, skips a day once its goal is met, and follows the settings as soon as they change. Settings shows when the next reminder is due. It has its own "Reading reminders" notification channel and Theorem's icon. Settings says when notifications are off or Android may deliver the reminder up to an hour late (no "Alarms & reminders" permission, the default from Android 14), with one tap to fix each. On a computer the reminder still shows while Theorem is open.
- **Android 15: nothing under the status or gesture bar** — Android's WebView only reports the camera cutout as a safe area, so with edge-to-edge (always on from Android 15) onboarding's **Skip** sat under the status bar where it could not be tapped, and the gesture bar ran across the bottom bar's labels. Theorem now reads Android's real system-bar insets at start and on every rotation, and every screen pads by them.
- **Dialogs on phones** — Every dialog (new shelf, add catalog, book details, edit book) ran edge to edge; it now keeps a 16px margin and stays clear of the status and navigation bars.
- **No Shortcuts tab on phones and tablets** — Settings no longer lists keyboard shortcuts where there is no keyboard.
- **EPUBs with a publisher no longer crash the reader** — Opening an EPUB whose package lists a publisher (every Standard Ebooks title, for one) failed with "Objects are not valid as a React child": the book-info panel, mounted as soon as a book opens, rendered foliate's publisher object. Reader metadata is now flattened to plain text (contributor names, language maps and language lists), and the panel only ever shows text.
- **Ctrl/Cmd+A now selects all** — In the Library and inside a shelf it enters selection mode and selects every book in the current filtered view (previously it only toggled the mode, and did nothing on Bookmarks, which has no selection mode). In text fields it keeps its normal meaning.
- **Windows MSI installer** — Releases now also build a WiX `.msi` next to the NSIS `.exe`, for Group Policy / Intune / `msiexec` deployments. The in-app updater keeps using the NSIS installer.
- **Faster startup (about 53% less JavaScript before first paint)** — The app shell loaded 1.34 MB of JavaScript; it now loads 0.63 MB. PDF.js (430 kB) was being preloaded on every launch because a bundler chunk group had absorbed Vite's shared dynamic-import helper; the note-template engine (`knap`, 74 kB), i18next (about 50 kB, not yet used by any screen) and the Radix menu/dialog libraries (about 100 kB) also loaded eagerly. They now load on first use. `pnpm build` and CI fail if the startup bundle exceeds 700 kB or a lazy library creeps back in (`scripts/check-startup-bundle.mjs`).
- **Faster CI** — Superseded runs are cancelled, the Rust check caches its build, pnpm uses setup-node's store cache, the Build job no longer repeats the Typecheck job, and jobs have timeouts.
- **Audio reliability pass (Immersion Reading, companion audiobooks, Save as Audiobook)**
  - *Speed changes no longer freeze neural narration* — changing the speed while the native player held its lock called back into the same lock and deadlocked the player.
  - *Replaying a page can't double-start narration* — a stale run for the same text could take over after stop + replay; runs are now tracked by session. Stopping while playback is starting no longer leaves audio running, blank pages complete instead of erroring, and the end of the book stops instead of re-reading the last page.
  - *OS voices (macOS, Windows, Linux) hardened* — book text was spliced into a PowerShell script on Windows (an apostrophe broke narration, and crafted text could run commands), and a page starting with `-` was parsed as an option by `say`/`spd-say`. Text now travels via stdin or after `--`; Stop kills only Theorem's own process instead of every `powershell`/`say` on the machine; the chosen speed is applied.
  - *Attaching audiobooks* — MP3s without an ID3 tag attach instead of failing, MP3 duration is read from Xing/VBRI/bitrate instead of being 0, and a corrupt MP4 box can no longer wrap a size.
  - *Audiobook player* — closing before the file loaded no longer resets your position to 0; an unplayable or missing file shows a message instead of a dead Play button; finished recordings restart; end-of-chapter sleep stops at the real boundary at any speed; the scrubber supports dragging and the keyboard.
  - *Save as Audiobook* — the Ogg Opus `OpusTags` packet was missing its comment count (strict decoders reject it), pages could overflow the 255-segment limit or lack an end-of-stream page, text was always normalised as English, cancel only took effect between chapters (and there was no Cancel button), progress events from other books leaked in, partial files were left behind, and generated files were never deleted on detach or book delete.
- **Neural narration plays at the speed you chose** — At 1.5× every page after the first played at about 2.25×, because the speed was applied twice: once when the voice was generated and again by the player, which also kept it from the last page (after a restart the same setting played at 1.5× again). The voice is now always generated at normal speed and the player applies your speed once, so changing it is instant and needs no new synthesis. Changing speed in the middle of a sentence no longer jumps to another part of the page.
- **Neural narration splits sentences where a reader would** — Closing quotes and brackets were cut off into chunks of their own (`"Hello.` then `"`), an ellipsis could become a chunk of nothing but dots, abbreviations such as Gen., Lt., Col., p.m., Jan. or U.S. and initials like J. R. R. ended sentences, Chinese and Japanese text was never split at 。！？, every comma of a long sentence became its own clipped chunk with a comma added to it, and a heading ran into the paragraph below it. Sentences now keep their quotes, an ellipsis is one stop, long sentences are divided only as much as needed, and headings and paragraph breaks end a sentence. Save as Audiobook now uses the same, shorter limit for Japanese and Korean.
- **Read-aloud no longer reads other languages as English** — Before a page was spoken its numbers and abbreviations were always expanded in English, so a French book read "En 1984" as "En one thousand nine hundred eighty-four" and a German "3,50 €" as "three,fifty €". These rules now apply only to English books; other languages are spoken as written. In English, "1990s" is now "nineteen nineties" (it was "nineteen ninetyies"), ISBNs and phone numbers are no longer read as sums ("555-1234" was "five hundred fifty-five-one thousand…"), and paragraph breaks survive so narration pauses between paragraphs.
- **Read-aloud says why it stopped** — When narration failed (no system voice installed, a damaged neural voice, no audio output) the play button simply went back to idle without a word. A message now explains what went wrong and what to do, and when the neural voice fails it offers **Use system voice** to carry on reading with the computer's own voice.
- **Generated audiobooks have real chapter names** — Save as Audiobook named every chapter "Section 1", "Section 2"… and also narrated the cover, the table of contents and pop-up notes. Chapters now take their names from the book's table of contents (or the chapter heading), a chapter split over several files stays one chapter, and the cover, contents page, image-only pages and notes outside the reading order are skipped. Narration also pauses between paragraphs. The neural voice's audio cache now keeps the sentences you replayed most recently rather than the newest ones (its size limit is 150 MB, as the docs now say).
- **Android read-aloud follows your speed and the book's language** — The speed setting was ignored by the phone's speech engine, every book was read in the phone's own language (a French book with an English voice), and a page longer than the engine accepts could fail. Each page now uses your speed and the book's language (with a note if no voice for that language is installed), long pages are read in pieces, and a page you stopped or skipped can no longer end or interrupt the next one.
- **Native PDFium RFC withdrawn** — The proposal to replace PDF.js with a native PDFium engine was removed from the docs; PDF.js stays the PDF engine.
- **Maintenance** — The Buy Me Momo content-drift check (`pnpm check:content` and its CI job) was removed; the two URL literals are now kept in sync by hand. CodeQL runs on a schedule rather than on every push, and the landing-page hook also fires on documentation changes.
- **Tauri IPC access control check on memory trim** — Added wildcard window capability in `src-tauri/capabilities/default.json` and allowed IPC localhost origins in CSP, resolving Tauri v2 IPC ACL denials (`trim_memory`) on sub-windows and reloaded webviews.
- **PDF Viewer Stability & Zoom Convergence** — Eliminated PDF zoom jumping, dropped TOC jumps, and page-pill layout squeezing on document load.
- **Discover no longer crashes on an old cache** — The cached storefront from before the OPDS rewrite (`theorem_discover_cache_v2`) held entries the new UI cannot render and took the page down (`entry.authors` undefined). The cache is versioned by entry shape (v3), old caches are deleted, anything that is not in today's shape is ignored, and the helpers tolerate malformed entries.
- **Repeated phrases no longer edit the wrong highlight** — Existing-highlight matching used the selected text (or a substring of it) across the whole book; it now uses range containment.
- **Neural voice offered where it cannot work** — Intel Macs and Windows/Linux on ARM were offered a download for a runtime that does not exist (the "supported" flag was always true). The flag is real now and the installer refuses to run.
- **Untrusted URLs are allowlisted** — Feed links, extracted article markup, book covers and the Library's HTML preview now pass through `src/core/lib/url-safety.ts`: only `http(s)`, `mailto` and `tel` links, only image-type `data:` URIs as image sources, and control-character tricks such as `java\tscript:` are normalized before checking. The Library's regex sanitizer was replaced by the existing DOMPurify `sanitizeHtml`.
- **Lower memory on desktop** — PDF.js and Foliate are no longer pre-warmed at startup (they load when a book of that format opens), the PDF offscreen page cache dropped from 6 pages / ~96 MB to 4 pages / ~48 MB and is cleared on unmount, and session Replay was removed from Sentry.
- **Sentry bundle** — Named imports let the bundler drop session Replay: the Sentry chunk is 158 KB instead of 446 KB (54 KB instead of 149 KB gzipped).
- **Library search no longer emptied at every launch** — The startup search-index check compared the index with the library list in the settings blob, which the desktop and Android apps have kept empty since books moved to their own table, so every indexed book was removed and the app then skipped re-indexing. The check now reads the books table, never clears the index because the library looks empty, and tells the app to re-index after any repair.
- **RSS retention deletes old articles again** — Articles store their fetch time in milliseconds, but the cleanup compared it with the current time in seconds, so no article was ever old enough to remove and feeds grew without limit. The cutoff is now computed in milliseconds (and can use the index), the article and its cached content go together in one transaction, and times that older versions stored in seconds are converted at startup.
- **Saving highlights can no longer erase them** — Saving a book's highlights deleted the stored ones and then inserted the new list; if any insert failed (two highlights with the same id was enough) the book was left with none. The save is now one transaction that rolls back on error, and a repeated id updates the highlight instead of failing (the last copy wins). Deleting a feed and clearing all storage are transactions too.
- **Deleted books leave nothing behind** — The database relied on cascading deletes that were never switched on for the app's connections, so removing a book kept its cover, metadata and highlights (and "Clear all storage" kept every book's metadata, so books came back). Book removal, in the app and in `theorem library remove`, now deletes the cover, cache record, metadata, highlights and search row in one transaction; deleting an RSS article removes its stored content in the same transaction.
- **Sync deletions are all or nothing** — Deletions received from another device ignored database errors, so a failure could leave a book half-deleted while sync reported success. A sync batch is now applied in one transaction that rolls back on any failed delete (and is retried on the next sync), and a book deleted on another device also loses its cover, cache record and cached file here.
- **Feed changes that fail to save are reported** — Marking an article read, favouriting, saving, reading progress, extracted text and feed add/remove/refresh wrote to SQLite with every error discarded, so a failed write was only noticed when the change was gone after a restart. Each failure is now logged with the operation that failed; a failure in one article no longer hides the others.
- **Upgrading from an old version can no longer lose books, highlights or words** — When books (before v8), annotations (before v7) and vocabulary (before v6) moved from the saved app state into their own SQLite tables, the saved copy was emptied without waiting for SQLite, so a failed write lost them. The saved copy now keeps them until SQLite holds every one, a failed move is retried on the next launch (never overwriting a newer row, never bringing back a deleted one), and they stay visible meanwhile. A failed vocabulary read no longer empties the word list either.
- **Auto sync stops when it should** — Turning auto sync off (or finishing onboarding) while sync was still starting left its timer running in the background, because the stop handle was only kept once the start had finished. Startup failures of sync, the window close handler and the tray Quit handler are now logged instead of ignored, and a close handler set up after its window effect was gone is removed.
- **Phones reopen your book after Android closes Theorem in the background** — Android ends a backgrounded app whenever it needs the memory, and coming back used to land on the Library. If you were reading when Theorem went to the background, and come back within 6 hours, the same book now opens at your place. Leaving the reader first, or a longer break, still starts on the Library, and a book that crashed the app while reopening is not reopened again.
- **Sync catches up when you return to the app** — Coming back to Theorem now runs a sync round when auto sync is on and the last round is more than 30 seconds old, also on phones where returning does not count as the page becoming visible again. Both signals arriving together start one round, not two at once.
- **Large libraries open faster** — Before the window appeared, every start also converted old covers, moved books and dictionaries out of the database, repaired "not downloaded" flags, checked the search index and could `VACUUM` the whole file: about 10 seconds on the first start after upgrading a 20,000-book library, and 130–390 ms on every ordinary start. Only the integrity check and the migrations the interface needs still run first (an ordinary start now spends about 1–4 ms on the database); the rest runs in the background a few seconds later, never overwrites a change you make meanwhile, and `VACUUM` waits until the app has been idle. Dictionaries left inside the database by old versions were never moved out, because that step read a column that does not exist; they now are.
- **Duplicate imports no longer return after a restart** — When a batch of imported books held a copy of a book already in the library, the copy was dropped from the library but still saved to the database, along with its search entry. Only the books that are kept are saved now.
- **Scan Folder reports every book it could not import** — On the desktop, books that failed to import vanished without a word, a failed copy still added a book with no file, folders it could not open and broken links were skipped silently, and a link that pointed back up the tree could make the command-line import run forever. Each file is now imported or listed with the reason (empty, damaged, unreadable, gone), the scan follows links without looping, skips hidden folders such as .Trash, and fb2.zip and .fbz files are recognised as FB2.
- **Rescanning a folder is quick and adds nothing twice** — Every scan copied and hashed every file again and only then dropped the duplicates. Books already imported from the same place are now skipped without being read, a moved or renamed book is recognised before it is copied (and followed to its new place), and two copies of a book in one folder are imported once.
- **Folder imports show progress and can be stopped** — Scanning a large folder showed only a spinning icon and could not be stopped, and each book was added to the library on its own, which made the window stutter. The library now shows how many books are done, a Stop button ends the scan or import at once (finished books stay), books are added in batches, and one name that cannot be kept as a folder no longer stops the whole folder import.
- **Faster folder imports** — Making cover thumbnails was most of the time a large import took: the image code ran at the release build's size-first optimisation and used a slow resizer and JPEG encoder. Covers are now made two to four times faster (an integer box filter, the `jpeg-encoder` crate, image decoders built for speed), and 2,000 books import in about 5 s instead of 11 s on a 12-thread desktop.
- **Scan Folder on Android** — A damaged EPUB is reported instead of being added as a book that cannot be opened; copies of a book are counted as "already in your library" instead of "imported"; problems name the file by its folder instead of a `content://` address; a rescan no longer copies second copies of a book out of the folder again; each book is copied once instead of twice; and no temporary copy is left behind when a file cannot be imported.
- **Neural voice audio is never cut short or made twice** — A sentence could be played while it was still being saved, and the next page's audio was sometimes made twice when reading ahead and reading aloud asked for it at the same moment. Audio is now saved whole before it can be played, each sentence is made once, and saved audio is kept apart per language and voice model.
- **Computer voices finish each page before turning it** — On Windows, macOS and Linux, read-aloud with the system voice guessed how long a page would take, so it cut speech off mid-sentence or sat in silence before the next page. The page now turns when the voice actually stops speaking, and on Linux the book's language is passed to the voice.

## [1.5.9] - 2026-10-04 (Beta)

### Comics & CBR

- **Pure-Rust CBR support (#121)** — Comic Book Archives are now handled natively in `src-tauri/src/cbr.rs`, with no external `unrar` binary required. `rars::ArchiveReader` streams the RAR container straight into an in-memory ZIP (stored, no recompression), so a CBR opens on every platform we ship, including Android. Title and author fall back to filename parsing, and `ComicInfo.xml` is read when present to pick up series name, volume number, and the rest of the comic metadata.
- **Full CBR import parity (#121)** — The RAR-to-CBZ path is wired through batch ingest, folder scanning (including the Android `FolderScanPlugin`), and the reader, so CBR files behave like any other comic: cover extraction, page order, and read progress all work. The previous JavaScript/external-tool path in `lib.rs` was removed in favour of the single native implementation.
- **CBZ ComicInfo & cover extraction tests** — Native coverage for `ComicInfo.xml` metadata parsing and cover downsampling in `batch_ingest.rs`.

### Library & Series

- **Book series metadata (#125)** — Books can now carry a `series` name and a `seriesIndex` volume position (fractional values such as `2.5` are supported). Series are read from EPUB metadata on ingest and from `ComicInfo.xml` for comics, and are editable from the book edit modal and a dedicated Assign Series modal. `series` is a first-class sort option in the library.
- **Series grouping & shelf layout (#125)** — Shelves can group books by series, showing each series as a labelled, ordered row with its volume numbers and combined progress. Filters and sorting were extended to respect series, and a `groupBySeries` toggle is available on the library.
- **Next-in-series prompt (#125)** — Finishing a book that belongs to a series surfaces a toast naming the next unread volume, with a **Read Next** action that routes straight into it. Volumes are ordered by `seriesIndex`, with a sensible fallback to reading order when a series is unnumbered.

### RSS & Articles

- **SQLite-backed article storage (#123)** — RSS articles now live in SQLite rather than a serialized JSON blob, with a dedicated table, indices, and a new set of commands on the background pool. Store state is derived from SQLite instead of being rehydrated from a giant `kv_store` payload.
- **Configurable retention & offline saves (#123)** — Settings → RSS & Articles Retention adds an **Article Retention Period** (Keep Forever / 15 / 30 / 60 / 90 days, default 30) that auto-prunes read, non-favorited articles and their cached content. A separate **Keep Unread Articles** toggle protects unread items regardless of age, and articles saved offline via the new `isSaved` flag are **always** preserved from cleanup.

### Vault & Export

- **Chapter-wise highlight organization (#126)** — Obsidian and Markdown export can now group highlights **By Chapter (Hierarchical)** — the default — or as a flat chronological list. Chapter title and index ride along on each annotation, so exported notes mirror the book's structure instead of dumping highlights into one undifferentiated list. New `VaultHighlightGrouping` setting in Settings, with golden-file preset tests.

### Fixed

- **RSS article highlights & bookmarks resolve (#124)** — Highlights and bookmarks taken in an RSS article previously showed up detached in the Library, without article title, feed, or a working jump target. Annotation sources now resolve article metadata correctly, and clicking one restores the reader's scroll position instead of landing at the top.
- **Batch ingest materializes books on disk (#library)** — Ingested books were registered in SQLite without their files being written to the library directory, leaving them unopenable. Books are now materialized on ingest, and legacy directories are cleaned up on startup.
- **Non-destructive sync merge (#library)** — `sqlite_merge_sync_entries_with_dir` verifies that a peer's book actually exists on disk before clearing its `syncedWithoutFile` flag and adopting a local path. A merge can no longer leave a book marked as present-but-missing, and local file paths are preserved across merges.
- **Legacy annotation chapter metadata backfill (#reader)** — Annotations created before chapter metadata existed are backfilled automatically when the book is opened, restoring correct chapter grouping in exports and the annotations panel.
- **Dictionary MDX fallback scan (#dictionary)** — MDX dictionaries whose key blocks overlap in case (e.g. an uppercase entry adjacent to a lowercase one) could fail to resolve. The fallback scan now handles case-overlapping key blocks correctly.
- **Mobile page-end scrolling & grid (#mobile)** — Pages now scroll fully to their end, the scrollbar rail is hidden, and the library grid starts with the correct column count instead of snapping to a wrong layout on first paint.
- **Release CI (#122)** — Fixed desktop release asset links and made the release workflow build all Android ABIs instead of a subset.

### Documentation

- Replaced the README screenshot set with a current, organized gallery (desktop and mobile), and pointed the web demo link at `read.fundaments.work`.

## [1.5.8] - 2026-09-28 (Beta)

### ⚠️ Breaking Changes & Migration Notice

> [!IMPORTANT]
> **Database, Highlight Migration & Breaking Changes**:
> - **Self-Healing Highlights & CFI Re-Anchoring**: Older annotations created on prior builds or shifted EPUB spine formats (such as outdated DOM `[w_...]` assertions) will now automatically be re-anchored on access via high-speed in-document text scanning, smoothly navigating to the target passage and writing healed canonical CFIs back to local SQLite storage.
> - **Hydration & Tombstone Integrity**: Fixed an asynchronous startup race condition that previously caused book annotations to be quarantined as orphaned before book metadata finished hydrating. Sync merge now strictly enforces local and remote deletion tombstones, preventing purged books and annotations from resurrecting.
> - **Virtualizer Layout Cache Invalidation**: Grid, List, and Compact view mode caches are now decoupled; previous display issues with overlapping book cards or clipped titles on view switch are automatically cleared.
> - **Desktop Dev Process**: Development window closing has been separated from release behavior; `pnpm dev:tauri` now terminates cleanly on window close without hanging background watch processes.

### Reading System & Highlights

- **Resilient highlight re-anchoring & self-healing** — Highlights pointing to stale, modified, or migrated EPUB locations (such as outdated word-level `[w_...]` assertions or shifted spine chapters) now automatically fall back to microsecond DOM text search across the document, smoothly scroll to the exact passage, draw the highlight, and self-heal by writing the clean, valid CFI back to the library store and SQLite database.
- **In-reader annotation navigation** — Unified annotation clicks directly with native location routing and forced overlayer redraws, eliminating stale text-range selection jump failures.
- **Deleted highlights persistence** — Fixed native sync merge re-inserting annotations and books from stale doc entries after applying tombstones; local tombstones are now transmitted and respected across all merge operations.
- **Highlights hydration race condition** — Prevented startup from treating annotations as orphaned when annotations loaded before book records, ensuring zero highlight loss on startup.

### Library & UI/UX

- **Library & Shelves view mode switching** — Fixed virtualizer row height cache invalidation when toggling between Grid, List, and Compact views, eliminating card overlaps, clipped titles, and broken spacing. Aligned Shelves grid column layout with the virtualizer column detection to prevent accidental row item wrapping.
- **Workbench & Bookmarks card redesign** — Cards adaptively fit content with uniform gaps and text-measured heights; long passages collapse with "Show more", menus close on outside click or Escape, article highlights are listed properly, and Bookmarks shares the redesigned toolbar and layout.
- **Desktop dev watcher** — Scoped Tauri window close prevention strictly to release builds, ensuring `pnpm dev:tauri` closes and restarts cleanly without hanging background processes.

### Web & Performance Parity

- **Edge Immutable Caching (W1)** — Configured `public/_headers` specifying `max-age=31536000, immutable` for `/assets/*`, `*.wasm`, `/wasm/*`, `/pdfjs/wasm/*`, and `/fonts/*`, with `max-age=0, must-revalidate` for `/index.html` (0ms repeat load from browser disk/memory cache).
- **Active Client WASM Hookup (W2)** — Connected `theorem-core.wasm` into the web client so browser-mode searches use SIMD `wasm_fuzzy_rank` (`nucleo-matcher`) and `wasm_markdown_to_html` (`pulldown-cmark`) instead of JS regex fallbacks.
- **Web Worker Task Offloading (W3)** — Offloaded WASM fuzzy ranking, Markdown rendering, and background EPUB unzipping to a dedicated Web Worker (`core-worker.ts`) using transferable `ArrayBuffer`s, keeping the main UI thread at 120fps during inflation and search.
- **Origin Private File System (OPFS) (W4)** — Streamed large book binaries directly into OPFS (`navigator.storage.getDirectory()`), avoiding IndexedDB clone overhead with zero-copy reads and transparent IDB fallback.

### Reading System

- **PDF links and Theorem Lens** — Citations, footnotes, TOC links and URLs in PDFs are clickable. Hovering an internal link shows a borderless preview of the destination rendered from the page; clicking it jumps to the exact spot, even on pages not loaded yet. Back/forward history (Alt+←/→, mouse buttons 4/5, Android back).
- **PDF smoothness** — Wheel and pinch zoom preview with a transform and re-render once, anchored under the cursor; the initial fit no longer opens a third of a page down. Rendered pages live in a bounded LRU (6 pages / 24 MP on desktop, 3 / 8 MP on Android). Canvas and text layer render separately, so text selection survives scrolling and no longer blinks. On WebKitGTK the time blocked during a zoom dropped from 1483 ms to 136 ms.
- **PDF features** — Page thumbnails (Navigation → Pages, rendered only when the viewer is idle), Present mode (F5: full screen, one page at a time), Print (Ctrl+P, desktop), embedded attachments listed in Book Info with Save, Define/Copy for selected text (same dictionary as EPUB), logical page labels (`xii (12)`, go to `A-3`), match-case / whole-word search with F3 cycling, and document properties (producer, PDF version, page size, correctly parsed creation dates). Pages are always shown as the file draws them: the old dark/sepia filters, which also recoloured photos, are gone. The tool palette and View panel use the reader's square style. JPX, JBIG2 and CCITT images now decode; the pdf.js cmaps, fonts and wasm decoders ship at the right paths (they were missing from builds), with a post-build check.
- **EPUB** — Selections highlight glyphs only, like PDF, instead of flooding margins. Only the visible chapter's highlights are drawn (one call instead of about 1,000 on open). Books are read by byte range, and every chapter and image is decompressed in Rust (`epub_read_entry`) instead of zip.js on the UI thread.
- **Fast scrolling** — A fling or scrollbar drag renders entering pages at low resolution first (instead of leaving them white), then sharp when scrolling stops.
- **No UI-thread blocking from native calls** — 64 Tauri commands (SQLite, PDF/EPUB reads, file reads, RSS and article fetches, metadata parsing) used to run on the window's main thread; they now run on a background pool. SQLite calls keep their order through a FIFO queue.
- **theorem-core WASM & Native Crate (R9)** — Extracted pure computational algorithms (pulldown-cmark Markdown rendering, nucleo-matcher SIMD fuzzy matching, deterministic speech text normalization, and PKM note vault formatting) into an independent workspace crate `theorem-core` supporting both native compilation and wasm32.

### Fixed

- **In-book search** — Finds the literal text, every occurrence on every page, instead of "fuzzy" results made of scattered letters; PDF search uses the text pdf.js decodes. EPUB match positions stay correct around characters whose lowercase has a different length (e.g. "İ").
- **Library search** — No more unrelated titles matched by scattered letters (only compact matches or word-start acronyms like "lotr"). Shelves use the same native search as the Library, results no longer flash, a failed search falls back instead of showing nothing, and deleted or renamed books no longer linger in the search index.
- **Rotated PDF pages** — Pages a PDF marks as rotated (common in scans) were drawn sideways.
- **No lost data on quit** — Pending writes (library, progress, reading time) are flushed to SQLite before the window closes, the app quits from the tray, or it goes to the background.
- **Sync after page turns** — Reading progress syncs at most every 30 s instead of starting a full sync round two seconds after each page turn (a source of periodic stutters).
- **Statistics in local time** — Reading days, streaks, goals and the daily reminder used UTC dates.
- **Reading speed** — Measured over the whole time on a page instead of counting each page twice.
- **Vocabulary and annotation storage** — Replaced the dual-write to JSON blobs with SQLite as the single source of truth on native platforms. State serialization drops full arrays from `kv_store`, eliminating JSON stringification overhead and preventing resurrected items during rehydration.
- **Sync merge in Rust** — `sqlite_merge_sync_entries` directly applies incoming gossip updates and deletion tombstones for books, annotations, vocabulary, and RSS articles within an atomic SQLite transaction, returning granular diff reports of changed entity IDs so in-memory stores update incrementally without full-collection re-stringifications or IPC roundtrips.
- **Relational library store** — Decoupled book metadata persistence from giant JSON blobs in `kv_store` on native platforms into individual `book_metadata` rows in SQLite. `partialize` excludes books from Zustand persistence payload, and `updateProgress` saves reading state directly via `sqlite_update_book_progress` without re-serializing the library or triggering FTS re-indexing on every page turn.
- **Vocabulary sync** — Merges write only changed terms and propagate deletions.
- **RSS** — Favorites are never aged out; other articles are kept for 30 days, newest 500. Feeds refresh four at a time. All Markdown is rendered by `pulldown-cmark` in Rust, with raw HTML and `javascript:` links neutralised.
- **Vault export** — Only changed notes are rewritten; notes for removed books are deleted unless you edited them. Obsidian, Logseq, Minimalist, and Custom (Knap) presets with an integrated live template editor, syntax validation, and wikilink/callout filters; the native and fallback exporters write byte-identical notes and file names (shared golden tests).
- **Covers** — Stored as raw image bytes (a third smaller than base64; converted on first start) and served from SQLite via `theorem-cover://` without decoding, instead of loading every cover into memory at startup; synced as their own entries.
- **RSS sync** — Each article syncs as its own entry, so changing one article no longer re-sends every article.
- **Audiobook encoder** — libopus is now linked statically; release builds had been loading the system `libopus.so.0`.
- **Android build** — Ported to jni 0.22 after the Dependabot bump.

### Dependencies

- zip 4 → 8, bzip2 0.4 → 0.6, jni 0.21 → 0.22, iroh-mdns-address-lookup; removed `@mozilla/readability`, `markdown-it`, `@zip.js/zip.js` (dev) and foliate's vendored fflate copy (npm `fflate` is used); one libopus build instead of two. CI now runs clippy for Android.


### Performance

- **Fuzzy Search: Eliminated N×keys RegExp Allocations** — In `src/core/lib/search/fuzzy.ts`, the word-boundary `RegExp` was previously constructed inside `scoreFieldMatch` for every book × every field on every keystroke. For a 1000-book library with 4 fields, that was 4000+ `RegExp` objects per keystroke. Introduced `scoreFieldMatchFast` which accepts a pre-compiled `RegExp` from the caller; `rankByFuzzyQuery` now compiles it once per query and passes it into the inner scorer, reducing per-search `RegExp` allocations to exactly 1.
- **Library Sort: Schwartzian Transform Eliminates Date Allocations** — In `src/features/library/filtering.ts`, `new Date()` was called inside the sort comparator (O(n log n) calls = ~20,000 Date allocations per sort on a 1000-book library). Replaced with a Schwartzian transform: timestamps are pre-computed once before sorting into a decorated array, the sort operates on raw numbers, then the books are extracted back out. Zero transient Date allocations in the comparator.
- **Book Model Cache: Cleanup on Eviction** — In `src/features/reader/engines/foliate-engine.ts`, the 2-entry LRU book model cache silently dropped evicted entries without calling any cleanup, leaving EPUB ZIP decompressor state and inflated chapter buffers alive (50–100MB leak per eviction). Cache now stores `{book, cleanup}` pairs and calls `cleanup()` → `book.destroy?.()` before evicting the oldest entry. Cache Map type narrowed from `Map<string, any>` to `Map<string, {book: unknown; cleanup: () => void}>`.
- **Reader.tsx: Remove Redundant `useMemo` Wrapping `useShallow`** — `useShallow` already guarantees stable reference equality when values are shallowly equal. The additional `useMemo` wrapping its result added one extra object allocation and comparison per render. Removed; `settings` is now the direct `useShallow` result.
- **Annotations & Bookmarks: Eliminate Whole-Books Array Subscription** — `AnnotationsPage` and `BookmarksPage` subscribed to the entire `books` array (`useLibraryStore(s => s.books)`), causing a re-render on every progress tick for any book in the library. Replaced with `getBook` (O(1) selector); each page now derives its title/book lookup only from the bookIds present in its own annotations/bookmarks via `useMemo`.
- **Vite Bundle: Vendor Chunk Splits for `@tanstack`, `sonner`, `@radix-ui`** — These stable dependencies previously landed in the main app chunk, busting the browser cache on every app code change. Added `tanstack` and `ui-vendors` manual chunks to `vite.config.ts` so they get independent, long-lived cache entries.

### Fixed

- **Library Multi-Select Repaired; Shelf Selection Mode Added (#109)** — Selection checkboxes and selected rings now render in grid, list, and compact views; keyboard Enter/Space toggles in selecting mode; toolbar toggle exposes `data-action="toggle-select-mode"` so Ctrl+A works; selection lookups use a `Set`. New shelf-detail selection mode: Select All, Shift+click range select, and a shelf-aware bar (Remove from Shelf, Add to Shelf, Mark Read/Unread, Delete with confirm). New single-set batch store actions (`addBooksToCollection`, `removeBooksFromCollection`, `markBooksCompleted`, `markBooksUnread`, `removeBooks`) so batch confirms dismiss instantly.
- **Route Keep-Alive with Mount-on-First-Visit (#103)** — Non-reader routes stay mounted behind `hidden` toggles with per-route mount-on-first-visit, so back-navigation is an instant class toggle preserving scroll position, filters, and virtualizer caches. The reader stays exclusive so engines unmount on exit.
- **Reader Open-Path Navigation Retry (#105)** — Initial `goTo` runs with a 15s budget plus one retry instead of a single 6s timeout that false-positived under spine/CSS load.
- **RSS Renders All Entity Shapes (#107)** — Article body prefers `fullContent`; the sanitizer iteratively decodes named, decimal, hex, and double-encoded entities (including mixed genuine+escaped payloads) before sanitize, with markdown detection running on decoded text. Rust `article_epub` detects namespaced/attributed markup (`<p xmlns>`) instead of requiring exact `<p>`/`<div>`, so reader EPUB conversion no longer escapes real markup into visible tags.
- **Updater Beta Channel (#106)** — Pre-release builds fall back to a GitHub Releases prerelease lookup with semver comparison; new "Beta Available → View Beta Release" UI. Stable path unchanged.
- **IPC Access for Reader Windows (#102)** — `default.json` capability now covers `reader_*` windows (previously only `main`, so every invoke in second windows was ACL-denied). Frontend memory trim routes through `trim_memory` with a 5s throttle.
- **Device-Local Vault Path Kept on Sync** — `mergeSettings` preserves `existing.vault` like `deviceSync`, so a peer's empty path no longer clobbers this device's export folder.

### Performance

- **Sync Bridge Persistent Identity Indexes** — The docs subscriber rebuilt Maps/Sets and re-serialized every entity on each notification. Now a single pass with O(1) referential-identity fast paths; only changed entities stringify. Exact deletion semantics preserved.
- **Live Gossip Batching** — Annotation/collection keys coalesce over 200ms into one merge + one setState; tombstone re-merges trail 500ms into an idle callback; merged-book lookup uses an index Map instead of per-item `.find`.
- **Persist Pipeline Off the `set()` Hot Path** — New deferred JSON storage adapter coalesces bursts and stringifies in an idle callback, with memoized `partialize` skipping rebuilds when persisted slices are unchanged. Rehydrate, migrations, and hide/unload flushes preserved.
- **Absolute Virtual Rows Everywhere** — Library, Shelves, Bookmarks, and Annotations use absolute `translateY` rows with no per-row measuring.
- **Shared Solid Scrollbar** — One `.scrollbar-solid` utility (opaque thumb, reserved gutter) on all list surfaces.
- **Article Highlight Single Pass** — One text-index walk plus binary-search lookups replaces a full tree walk per highlight.
- **Discover Indexed Title Checks** — Shared WeakMap-cached title Set replaces per-card books scans.
- **Reader Navbar Composites Opaque** — Dropped `backdrop-blur-xl` over its solid surface.

## [1.5.7] - 2026-09-18 (Beta)

### Fixed

- **Mobile EPUB Navigation & Image Rendering Stabilization** — Restored immediate, fluid page turns and eliminated blank pages across illustrated and media-rich EPUBs:
  - In `foliate-js-runtime/paginator.js`, eliminated the blocking pre-layout image decoding wait and 200ms `visibility: hidden` blanking, restoring immediate synchronous layout rendering and zero-latency `#turnPage` resolution.
  - Fixed CSS multi-column fragmentation: removed `break-inside: avoid` and `-webkit-column-break-inside: avoid` on parent `<p>`, `<div>`, and `<figure>` containers that caused the browser column formatter to abandon columns and generate blank pages before images.
  - Removed `display: block` and `height: auto !important` overrides on `img` elements, preserving natural aspect ratios and fluid column fitting with `object-fit: contain`.
  - Calibrated touch gesture axis locking to 10px with natural horizontal dominance, preventing swipe drops on diagonal thumb arcs.
  - Preserved chapter blob URLs during active reading sessions to prevent broken image assets on previous-chapter navigation.
- **Ghost Book Elimination on P2P Sync Deletions** — Fixed ghost book cards remaining in the library when a book was deleted on a paired peer:
  - In `src-tauri/src/file_transfer.rs`, added checks against `deletion_tombstones` and `deletedAt` metadata, returning an explicit `PEER_BOOK_DELETED` status if a requested book has been deleted.
  - In `src/core/lib/sync-orchestrator.ts`, immediately merged incoming `deletion_tombstones` over Iroh gossip and purged deleted book cards from local state without delay.
  - In `src/features/reader/Reader.tsx`, handled `PEER_BOOK_DELETED` by pruning the local ghost card, displaying an informative toast (*"This book was deleted on the source device."*), and routing to the Library.
- **Android Hardware Back Button Navigation Stack** — Intercepted Tauri `onCloseRequested` / hardware back button events in `src/App.tsx`:
  - Dismisses active overlays, sheets, and reader panels in LIFO order via `dispatchBackAction()`.
  - Navigates from Reader view back to Library before closing.
  - Minimizes or exits the app only when on the root Library route with no active overlays.

### Improved & Performance

- **Note Export Clean Typography & Knap AST Templating** —
  - In `src-tauri/src/vault_export.rs` and `src/core/lib/vault-sync.ts`, cleaned YAML frontmatter to include only essential properties (`title`, `author`, `type: "theorem-book-highlights"`, single `total_highlights: N`, and `tags: [theorem, highlights]`), removing internal paths, formats, and redundant duplicate counts.
  - Overhauled Markdown body formatting: removed artificial numbered headings (`### 1. Highlight`), redundant color labels, timestamps, and divider lines. Quotes are formatted cleanly as `> ==quote==` with user notes placed directly underneath.
  - Integrated `@obsidianmd/knap` AST template engine in frontend export settings for safe, custom Markdown templates with 0 bytes added to the native Rust binary.
- **SQLite Memory Reclaim & Low-Memory OS Trimming** —
  - Enhanced native `trim_memory` command in `src-tauri/src/database.rs` and `lib.rs` to run `PRAGMA shrink_memory;` and `PRAGMA wal_checkpoint(PASSIVE);` on SQLite connections alongside `libc::malloc_trim(0)` on Linux and Android Bionic `mallopt(-101, 0)` (`M_PURGE`).
  - Wired `document.visibilityState === 'hidden'` in `src/App.tsx` to automatically trigger `trim_memory` whenever Theorem is minimized or backgrounded, preventing background process termination by the Android OS Low Memory Killer (LMK).
- **Native Rust Readability Engine** — Integrated Mozilla's Readability port in Rust (`readability` crate) with full DOM scoring into `src-tauri/src/article_extractor.rs`, parsing and scoring article HTML in Rust in <3ms.

## [1.5.6] - 2026-09-18 (Beta)

### Fixed

- **Memory & CPU Spike on Book Opening** — Eliminated excessive ~1.3GB memory consumption and CPU pegging when opening books:
  - In `src/features/reader/Reader.tsx`, decoupled `tts_engine_preload` from unconditional book open hooks so neural ONNX models are compiled only when Immersion Reading is actively enabled.
  - Added an unmount hook that triggers `tts_engine_unload` and a new native `trim_memory` command calling `libc::malloc_trim(0)`, releasing dormant glibc thread arenas back to the OS kernel.
  - Reaped Linux `spd-say` and `killall` child processes in `src-tauri/src/tts_linux.rs` via detached wait threads, preventing `<defunct>` zombie process accumulation.
- **P2P Device Sync PDF & Non-Materialized On-Demand File Transfers** — Fixed persistent *"Book File Not Available"* errors when attempting to open or download PDFs and EPUBs synced from paired devices:
  - **SQLite Persistence Key Alignment**: Fixed `find_in_db` in `src-tauri/src/file_transfer.rs` querying `persist:theorem-library`. Theorem stores state under `zustand:theorem-library` via `SQLITE_PERSIST_KEY_PREFIX`. Updated queries to check `zustand:theorem-library` (and fallback variations) to accurately extract desktop-imported book file paths (`filePath`, `storagePath`).
  - **File Path Normalization & Percent-Decoding**: Added `normalize_candidate_path` in `file_transfer.rs` handling `file://` scheme prefixes, percent-encoded spaces and symbols (`percent_decode_str`), and Windows drive formats (`/C:/...` -> `C:/...`).
  - **Direct LAN IP/Port Connection Fallback**: Configured `EndpointAddr` with `last_ip` and `last_port` socket addresses in `connect_and_request` to ensure reliable direct peer connections on local networks when relays are delayed or unreachable. Refreshes and persists verified socket addresses upon successful transfers.
  - **Two-Way Pairing Address Capture**: Updated `PairingProtocolHandler::accept` in `src-tauri/src/iroh_sync.rs` to extract remote IP and port from `conn.paths()` and record them in `PairedDevice`, establishing direct LAN addressing immediately upon pairing.
  - **Atomic Safe Downloads**: Updated `download_book_file` to stream incoming bytes into a `.download.tmp` temporary file before atomically renaming to `.book`, cleaning up incomplete artifacts on network timeout or failure.
  - **Immediate Progress & Reload Flow**: Emitted an initial `0.0%` event immediately upon connection in `file_transfer.rs` and attached the progress listener on mount in `Reader.tsx`. Cleared `loadedBookIdRef.current` upon transfer completion so the reader seamlessly mounts the newly acquired book without stalling on "Book File Not Available".
- **Mobile EPUB Navigation & Touch Gesture Handling** — Restored smooth EPUB navigation and thumb gesture ergonomics:
  - In `foliate-js-runtime/paginator.js`, restored GPU-promoted 300ms CSS transform slide transitions for page turns and snap releases while keeping transitions cleanly disabled during finger drags and frame-by-frame JS interpolation.
  - Refined gesture axis arbitration (`absDx > 16 && absDx > absDy * 1.3`) so natural curved thumb swipes reliably turn pages without locking into vertical scroll.
  - Set `touchAction: 'none'` on paginated viewport containers in `ReaderViewport.tsx`, eliminating mobile WebView gesture arbitration delays.
- **Download Failure UI Polish** — Removed the extraneous "Go to Sync Settings" button from the reader download failure modal, establishing a clean, unified two-button action group (*Back to Library* and *Try Again*).

### Improved & Performance

- **Dependency Modernization** —
  - Removed deprecated `@types/dompurify` and `@types/uuid` (types are now bundled upstream).
  - Updated frontend dependencies to latest versions, including `vitest` & `@vitest/coverage-v8` `5.0.1`, `@tanstack/react-virtual` `3.14.13`, `zod` `4.6.5`, `react-i18next` `17.0.14`, `lucide-react` `1.47.0`, and `jsdom` `30.1.0`.
  - Updated 44 Rust crates via `cargo update` to latest compatible releases.
- **Dynamic Deferred Sentry Loading** — Refactored `src/core/lib/sentry.ts` and `src/main.tsx` to dynamically import `@sentry/react` only when a valid Sentry DSN is resolved at runtime. Sheds **270 KB (88 KB gzip)** from the synchronous critical startup path for local, offline, and dev instances.
- **React Re-render Isolation & Fine-Grained Selectors** —
  - In `Library.tsx`, extracted `<DailyHighlightBanner />` as an isolated memoized component, removing the `annotations` array subscription from `LibraryPage`. Prevents full library re-renders (1,000+ cards) when annotations are created, updated, or synced.
  - In `Sidebar.tsx`, replaced whole-object `stats` subscriptions with primitive `currentStreak` selectors, preventing sidebar thrashing during background reading progress flushes.
  - In `Reader.tsx`, decoupled the `feeds` array subscription from the active book reader and isolated reader-specific settings via shallow derivation, ensuring background RSS feed refreshes and non-reader settings modifications never trigger reader viewport re-renders.
- **SQLite Composite Query Indexes** — Added `idx_rss_articles_feed_fetched ON rss_articles(feed_id, fetched_at DESC)`, `idx_rss_articles_fetched_at ON rss_articles(fetched_at DESC)`, and `idx_reading_sessions_date_created ON reading_sessions(session_date DESC, created_at DESC)` in `src-tauri/src/database.rs`, converting in-memory sort scans into instant index lookups.
- **Zero-Allocation Rust Search & Clone Elimination** —
  - Replaced allocating string-lowercasing search in `src-tauri/src/epub_rewriter.rs` (`find_ci`) with zero-allocation byte window scanning (`windows(len).position(|w| w.eq_ignore_ascii_case(...))`), saving tens of 100KB–500KB OPF string allocations per metadata write.
  - In `src-tauri/src/epub_parser.rs` (`prefetch_sync`), moved owned `EpubMeta` fields directly, eliminating redundant heap string clones and pre-inflated chapter map duplication.
  - In `src-tauri/src/batch_ingest.rs`, moved base64 cover strings directly into `NativeBookRecord` without cloning.
- **Cloudflare DTO Data Layouts** — Applied `Box<str>` and `Box<[T]>` across Rust DTOs (`book_search.rs`, `opds_parser.rs`, `article_extractor.rs`, `mobi_parser.rs`, `audiobook.rs`, `mdict.rs`, `stardict.rs`), shedding 8 bytes of excess allocator capacity per field.

## [1.5.5] - 2026-09-14 (Beta)

### Fixed

- **P2P Device Sync PDF On-Demand Downloads (Issue #89)** — Fixed on-demand book download failures from paired devices for books imported on desktop. Enhanced `FileTransferHandler::locate_book` in `src-tauri/src/file_transfer.rs` to locate books across all local storage targets: materialized `book-cache/{id}.book` and `book-cache/{id}`, SQLite `books.data` BLOBs, `book_metadata` table entries (`filePath`, `file_path`, `storagePath`, `storage_path`), and the Zustand library state stored in SQLite `kv_store` (`persist:theorem-library`). Replaced in-memory whole-file buffering with zero-RAM-spike streaming from filesystem `File` handles to QUIC send streams via `tokio::io::copy`.
- **Cross-Page Text Highlighting in PDF and EPUB Readers (Issue #90)** — In `PDFAnnotationLayer.tsx`, implemented sub-range clipping to `textLayerNode` with boundary point comparison so selections spanning across pages isolate text belonging strictly to each respective page. Filtered client rects to the page layer's physical bounding box (`layerRect`), preventing inverted coordinates on previous pages. Replaced immediate `selection.removeAllRanges()` with a deferred cleanup (80ms) to allow multiple intersecting page layers to capture their segment of a multi-page selection. In `Reader.tsx`, updated `resolvePickerPosition()` to anchor using the last client rect from `Range.getClientRects()` rather than `getBoundingClientRect()`, preventing popover menu offset across CSS multi-column paginated layouts.
- **Mobile Immersion Reading and Text-to-Speech on Android (Issue #91)** — Handled `null` voice lists returned by Android's `TextToSpeech.getVoices()` in `TtsAudioPlugin.kt` (`doSpeak`, `getVoices`, `synthesizeToFile`) with `currentTts.voices?.let { ... }`, eliminating unhandled Kotlin `NullPointerException` crashes when `defaultTtsSettings.voice` is set. Enabled TTS by default in `settingsStore.ts` (`defaultTtsSettings.enabled: true`) and ensured `onToggleImmersion` is always available for non-PDF books in `Reader.tsx`, automatically enabling TTS when toggled. Allowed mobile users to access the voice and speed settings popup in `ReaderNavbar.tsx` on Android (`(neuralReady || isAndroid())`) to adjust narration speed (0.75×–1.5×).
- **Sync Gossip and Reading Progress Propagation (Issue #92)** — Fixed a premature bailout in `provisionToIrohDocs()` (`src/core/lib/sync-orchestrator.ts`) where `needsProvision` evaluated to `false` after the first application launch, causing subsequent reading progress mutations and last read timestamps to skip `docsSetEntry()`. Removed the premature bailout so that per-key diffing against `_provisionedValues` runs on every sync round, correctly pushing modified `progress`, `currentLocation`, and `lastReadAt` timestamps to `iroh-docs` and triggering `iroh-gossip` propagation across connected peers. Updated `defaultDeviceSyncSettings` in `settingsStore.ts` to default `autoSyncEnabled: true` and `syncOnConnect: true`, migrating legacy configurations to schema version 12.

## [1.5.4] - 2026-09-14 (Beta)

### Added

- **Pitch-Preserving Audio Time-Stretching (WSOLA)** — Integrated high-fidelity Waveform Similarity Overlap-Add (WSOLA) time-domain algorithm into native Rust playback (`src-tauri/src/audio_player.rs`) with normalized cross-correlation phase alignment and Hann window crossfading. Enables smooth narration playback speed control (0.5×–3.0×) without pitch shifting or robotic frequency distortion across both mono and stereo channels.
- **Native Audio Volume & Speed Controls** — Exposed Tauri commands `tts_audio_set_speed`, `tts_audio_get_speed`, `tts_audio_set_volume`, and `tts_audio_get_volume` controlling the native Rodio sink and WSOLA buffer stretching directly in Rust, wired dynamically through `ImmersionPlayer.ts`.
- **Native PDF In-Book Search Engine** — Implemented a streaming, zero-allocation PDF content search engine in native Rust (`src-tauri/src/book_search.rs`). Parses indirect PDF object streams, decompresses Flate/Deflate content streams, parses PDF text operators (`Tj`, `TJ`, `'`, `"`, hex strings, and glyph kerning offsets), and runs Rayon parallel page searches with UTF-8 byte-slice context snippet extraction.
- **Instant Native PDF Search Fast-Path** — Integrated the native PDF search engine directly into the reader viewport (`src/features/reader/engines/pdfjs-engine.tsx`). In Tauri desktop/mobile environments, queries execute in parallel in Rust (~15ms) and stream directly into the search panel with instant `pdf:page:N` jump coordinates, falling back cleanly to the JS worker in pure web browsers.
- **Native Readability Article Extractor** — Added `extract_article_from_html_native` in `src-tauri/src/article_extractor.rs`, executing fast HTML cleaning, article candidate scoring, and metadata extraction via `quick-xml` directly in Rust.
- **Dynamic Frontend Readability Code-Splitting** — Code-split `@mozilla/readability` and `dompurify` in `ArticleExtractorService.ts`, dynamically loading them only when parsing web articles in browser environments. This sheds over 120KB of minified parser code from the initial frontend chunk.
- **Direct In-Rust SQLite P2P Sync Merging** — Added `sqlite_merge_sync_entries` in `src-tauri/src/database.rs`, merging incoming Iroh-gossip documents directly inside an atomic SQLite transaction. Directly updates `book_metadata`, `book_annotations`, `books_fts`, and `kv_store` while cascading `deletion_tombstones`, eliminating double-hop IPC serialization and preventing Last-Write-Wins collisions.
- **Relational SQLite Vocabulary Storage Subsystem** — Added a dedicated normalized `vocabulary` table in `src-tauri/src/database.rs` with indexed lookup by `(normalized_term, language)` and `created_at`. Automatic idempotent zero-data-loss database migration (`run_v154_database_migrations`) unpacks existing terms from `zustand:theorem-vocabulary` into the relational store inside an atomic transaction while preserving the original `kv_store` blob as an immutable backup.
- **Native EPUB Table of Contents (TOC) Pre-Parsing** — Implemented zero-copy streaming pre-parsing for both EPUB 3 Navigation documents (`<nav epub:type="toc">` / `<nav role="doc-toc">`) and EPUB 2 NCX files (`<navMap><navPoint>...`) in `src-tauri/src/epub_parser.rs` using `quick-xml`. Parses nested chapter hierarchies, resolves intra-book relative hrefs with URL fragments, unescapes entities, and packages the result into compact `Box<str>` / `Option<Box<[TocItemDto]>>` Cloudflare data layouts inside `prefetch_zip_metadata`.
- **Instant Foliate Reader Table of Contents Display** — Wired the pre-parsed TOC directly into the EPUB bridge (`src/core/lib/tauri-epub-bridge.ts`) and reader runtime (`src/features/reader/foliate-js-runtime/view.js` and `epub.js`), allowing the webview reader to immediately populate chapters and landmarks without blocking on DOMParser XML parsing on the main thread.
- **Direct Library Annotation Navigation** — Added interactive "Open in book" navigation directly from cards and context menus in `src/features/library/Annotations.tsx`, instantly opening the book and jumping to the precise highlight or note location.
- **SQLite Vocabulary Persistence & Sync Integration** — Connected `saveVocabularyTerm`, `deleteVocabularyTerm`, and `onRehydrateStorage` in `vocabularyStore.ts` and `sync-orchestrator.ts` to SQLite relational CRUD operations (`sqlite_get_vocabulary_terms`, `sqlite_save_vocabulary_term`, `sqlite_delete_vocabulary_term`). Automatically reconciles relational SQLite terms on app startup and synchronizes mutations.

### Fixed

- **Reader Page Turn Component Thrashing** — Eliminated full 2,800-line React component tree re-renders on every page turn in `src/features/reader/Reader.tsx`. Decoupled the `stats` subscription from the active component tree and deferred visible word count extraction to `requestIdleCallback` after a 1,000ms reading dwell timeout, ensuring buttery 60fps page turns.
- **Instant Intra-Section Navigation & Deadlocks** — Removed artificial `await wait(100)` delay during intra-section page turns in `src/features/reader/foliate-js-runtime/paginator.js`. Ensured the `#locked` flag is released in a `finally` block so failed or aborted section loads can never wedge the page turning pipeline.
- **Bounded Section Navigation & Spine Error Suppression** — Added `#canGoToIndex()` boundary checks prior to `#goTo` calls in `paginator.js`, preventing spurious `Failed to load section` warnings and blank screen states when swiping past the boundaries of the book.
- **Event Listener Leak in Reader Iframe** — Guarded iframe selection listener attachments with `(doc).__theorem_selection_attached` idempotency flag in `src/features/reader/engines/foliate-engine.ts`, eliminating runaway event listener accumulation and duplicated tap triggers across chapter transitions.
- **Controls Tap-to-Toggle Latency** — Removed the artificial 120ms tap-suppression delay in `foliate-engine.ts` and accelerated chrome toggle transitions from 300ms to 150ms `ease-out`, restoring instant responsive chrome toggling.
- **Mobile Swipe Sensitivity & Axis Disambiguation** — Calibrated mobile touch swipe thresholds in `paginator.js` (20% width displacement, 0.2 px/ms velocity) and removed the 180ms hold timer lock, allowing diagonal and hesitant thumb swipes to complete naturally without false-positive selection locks.
- **PDF Continuous Scroll Blanks & Height Collapse** — Expanded `PAGE_PROXY_KEEP_WINDOW` to 50 in `src/features/reader/engines/pdfjs-engine.tsx` (retaining up to 80 loaded page proxies), keeping page placeholders sized accurately and preventing DOM collapse, scroll jumping, and blank renders during rapid scrolling.
- **Cross-Device Goal & Reminder Duplication** — Synchronized `lastGoalNotifiedDate` and `lastDailyReminderDate` in `src/core/store/settingsStore.ts` and `src/core/lib/sync-import.ts`. Flushes reading stats silently on book close and suppresses foreground OS notifications when the application window is focused.
- **Paginator Uncollapse Non-Object Anchor Error** — Fixed an unhandled promise rejection in `paginator.js` where `('collapsed' in range)` was evaluated on numeric anchors (`1`, `0`, fractions) during settings re-renders and column layout updates.
- **Highlight Recovery via Text Walker** — Added `findRangeByText` fallback in `src/features/reader/foliate-js-runtime/view.js` to reliably render highlights even when DOM restructuring invalidates serialized CFI character offsets.

### Improved & Performance

- **Complete Elimination of `fuse.js`** — Removed the `fuse.js` runtime dependency from `package.json` and replaced it in `src/core/lib/search/fuzzy.ts` with a lightweight, zero-dependency fuzzy matching engine. Provides exact prefix, word-boundary, substring, and subsequence compactness scoring while reducing bundle overhead to 2KB.
- **High-Velocity PDF Edge Prefetching** — Increased PDF continuous scroll edge prefetch lookahead to $2.0 \times \text{viewport}$ and expanded concurrent batch loading to 8 pages for seamless continuous scrolling.
- **Testing Integrity & Boundary Hardening** — Expanded `tests/reading-time-adaptive.test.ts` and `tests/paginator-navigation.test.ts` with rigorous edge-case and outlier suites (0 words, negative words, 100,000 words, exact 5.0s/180.0s dwell boundaries, corrupt fractions, lock safety, and gesture classification). All 348 Vitest tests and Rust unit tests pass cleanly.

## [1.5.3] - 2026-09-13

### Added

- **Hybrid Two-Tier Search Engine (`SQLite FTS5` + `nucleo-matcher`)** — Completely replaced JavaScript `fuse.js` in desktop and mobile environments with a native Rust two-tier search architecture (`src-tauri/src/fuzzy_search.rs`). Tier 1 leverages SQLite `books_fts` FTS5 index to prune large libraries on disk down to candidate sets in ~1ms without heap allocation. Tier 2 uses SIMD-accelerated Smith-Waterman matching (`nucleo-matcher`, powering Helix editor) to rank candidates, recover typos, and compute exact matching UTF-32 character indices in ~0.1ms.
- **UI Match Character Highlighting (`<HighlightMatch />`)** — Reusable, high-performance UI letter highlighting component (`src/ui/HighlightMatch.tsx`) that visually accentuates matched character segments in book titles, authors, annotations, and bookmarks across grid, compact, and list views as the user types. Grouping contiguous matched characters minimizes React DOM nodes for zero-lag 60fps typing.
- **Native Standards-Compliant Article EPUB Packaging** — Offloaded EPUB packaging directly to Rust using the `zip` crate (`src-tauri/src/article_epub.rs`), eliminating JavaScript `fflate` (`zipSync`) on the main thread and preventing UI thread stutters when opening web articles and RSS entries.
- **Morphological Lemmatizer & Irregular Inflection Stemmer** — Native Rust stemmer (`src-tauri/src/stemmer.rs`) integrated into MDict (`mdict.rs`) and StarDict (`stardict.rs`) dictionary engines. Provides automatic inflection, irregular verb, and plural normalization for near-100% dictionary hit rates without network fallbacks.
- **Zero-Data-Loss Relational Migration Subsystem** — Added dedicated SQLite relational tables for `rss_feeds`, `rss_articles`, `rss_article_content` (separating heavy article bodies from metadata), and `reading_sessions` (time-series analytics) in `src-tauri/src/database.rs`. Automatically and idempotently migrates legacy JSON blobs from `kv_store` into normalized tables inside an atomic transaction while preserving the original `kv_store` values as immutable backups.
- **Decoupled Relational RSS & KV Store Footprint Reduction** — Decoupled full HTML content from Zustand persistence, shrinking `zustand:theorem-rss` from 25MB+ down to <50KB and eliminating 150ms V8 GC stalls on feed mutations.
- **Full Relational Storage & Session Telemetry API** — Exposed native Tauri commands and typed TypeScript wrappers for RSS feed/article/content CRUD and reading session recording. Reading time hook flushes active session telemetry directly to relational tables while feeding daily goal reminders.
- **Atomic P2P Annotation Sync** — Hardened Iroh Docs P2P synchronization with atomic item-level keys (`anno:<bookId>:<annotationId>`) to prevent overwrite collisions and ensure rapid delta replication across paired devices.
- **Windowed Library Query API** — Added `sqlite_query_books_window` Tauri command with native limit/offset cursor queries to support large library virtualization.

### Improved & Performance

- **Off-Thread Cover Downsampling Across All Ingestion Paths** — Fully wired native Rayon cover downsampling (`downsample_cover`) into `cover-extractor.ts` and `storage.ts`, eliminating DOM `<canvas>` image resizing on desktop and mobile Tauri runtimes.
- **Eliminated JS `Fuse.js` Overhead** — Removed runtime `Fuse` object instantiation and heap-allocated searchable item caches in `filtering.ts`, dropping library filtering memory pressure and query latency to near-zero.
- **Robust Cross-Platform Search Fallbacks** — Seamlessly falls back to token matching in pure browser and mock environments while running native two-tier search in desktop and mobile Tauri runtimes.

## [1.5.2] - 2026-09-13

### Added

- **Native Speech Text Normalizer** — High-performance deterministic rule-based expansion of numbers, dates, 4-digit years, Roman numerals, currencies, percentages, fractions, units, and abbreviations in native Rust (`src-tauri/src/text_normalizer.rs`). Shared across Supertonic neural TTS runtime, desktop platform narration, and offline companion audiobook generation.
- **Single-Shot Rayon Obsidian Vault Exporter** — Rayon multi-threaded native batch export for Obsidian book highlight notes and Lemma SRS flashcard decks (`src-tauri/src/vault_export.rs`). Replaces sequential IPC file-write loops with a single concurrent native filesystem export (<5ms).
- **Native quick-xml Streaming RSS Parser** — Zero-copy SAX feed parsing over byte slices (`src-tauri/src/rss_parser.rs`), cutting feed ingestion from 150ms–400ms down to 2ms–5ms. Adopts Cloudflare data layouts (`Box<str>` and `Box<[T]>`) to eliminate heap capacity slack.
- **Off-Thread Cover Processing & Dominant Color Extraction** — Offloads cover downsampling and WebP encoding to a background thread pool via the native `image` crate (`src-tauri/src/image_ops.rs`), accompanied by fast 32x32 histogram dominant color palette quantization (<0.2ms) without main-thread DOM `<canvas>` overhead.
- **EPUB CFI Range Parsing & Spatial Ordering** — Added native Rust parsing and spatial ordering for EPUB CFI ranges (`src-tauri/src/epubcfi.rs`), enabling exact start-anchor resolution across reflowable chapters.

### Improved & Performance

- **Zero-Allocation In-Book Search Snippets** — Refactored snippet context slicing (`src-tauri/src/book_search.rs`) to use `text.char_indices()` byte slicing, eliminating transient `Vec<char>` heap allocations for 10× faster search throughput.
- **Cross-Column & Cross-Page Highlight Engine** — Precision refactoring of Foliate's Overlayer (`foliate-js-runtime/overlayer.js`) to render individual line fragments via `Range.getClientRects()`, strictly filtering zero-dimension rects across column gutters and multi-column pagination spreads.
- **Foliate Paginator Anchor Stabilization** — Locked non-collapsed range anchors to `startContainer` in `paginator.js`, completely eliminating page-flipping oscillations when highlights span column or viewport page boundaries.
- **Mobile Touch Disambiguation Barrier** — Introduced a 120ms tap-suppression barrier in `foliate-engine.ts`, establishing a strict gesture hierarchy that eliminates false-positive page turns during mobile selection and drag gestures.

## [1.5.1] - 2026-09-11

### Added

- **Set-and-Forget Obsidian Vault Auto-Sync** — Automatically synchronizes markdown notes to your Obsidian vault without needing manual clicks. Sync triggers immediately upon choosing an export folder and runs seamlessly in the background with a 2-second debounce on any highlight, note, or vocabulary change.
- **Lemma Spaced-Repetition (FSRS) Deck Export** — Vocabulary exports to `<VaultRoot>/Theorem/Vocabulary.md` structured as a native flashcard deck for the Lemma Obsidian plugin. Frontmatter includes `tags: [flashcards]` for automatic deck indexing, while cards use standard `---card---` delimiters, pronunciation, context quotes, and stable `^fsrs-vocab-<id>` block IDs to preserve FSRS review history and scheduling across exports.
- **Idiomatic Obsidian Book Highlights** — Book notes are now organized under `<VaultRoot>/Theorem/Books/` using native Obsidian `> ==highlight==` markdown formatting instead of raw HTML `<mark>` tags. Removed dead/unregistered deep links in favor of portable, clean markdown.

### Fixed

- **Silent Reader Exit** — Eliminated nagging "You're X min short" toast notifications whenever closing a book or navigating away from the reader. Exiting the reader now flushes reading stats completely silently.
- **Deduplicated Goal Met Celebrations** — Enforced daily celebration deduplication via `stats.lastGoalNotifiedDate`, guaranteeing that achieving your daily reading goal only triggers a celebration notification strictly once per calendar day.
- **Global Daily Goal Reminder (8 PM)** — Moved the daily goal reminder hook to the global application root (`App.tsx`) and removed the restriction requiring >0 minutes read today, ensuring that users who haven't yet opened the app or read are reliably reminded to read at their scheduled reminder time.

## [1.5.0] - 2026-09-11

### Added

- **Adaptive Reading Time Estimation** — Pure mathematical calculation engine for reading speed and progress (`src/features/reader/lib/reading-time.ts`). Tracks organic dwell time on each page turn, filtering out rapid skimming (<5s) and idle periods (>180s), clamped between 80 and 800 WPM, and smoothed with exponential moving average ($\alpha = 0.15$). The reader navbar now displays both chapter and book remaining time (e.g. `"14 min in chapter · 2 hr left"`), intelligently omitting redundant chapter time on the final chapter.
- **Immersion Reading Pace Lock** — When Text-to-Speech narration is active, reading time estimates automatically lock to the true machine speaking cadence ($160 \times \text{speed}$ WPM) without polluting the reader's human reading average.
- **Audiobook-Grade Text Normalization** — Added automated text pre-processing for natural speech synthesis (`src/features/reader/audio/text-normalization.ts`), expanding cardinal integers into words, ordinal numbers (`1st` $\rightarrow$ "first"), 4-digit years (`1984` $\rightarrow$ "nineteen eighty-four"), Roman numerals in titles and names (`Chapter IV`, `Henry VIII`), currencies (`$12.50`), percentages, fractions, and common abbreviations (`Dr.`, `Mr.`, `e.g.`, `etc.`).

### Improved & Performance

- **Fast Streaming TTS & Reduced Latency** — Reduced intra-sentence silence from 300ms to 80ms for seamless audio playback across sentence chunks without jarring acoustic gaps.
- **Dynamic ONNX Memory Management** — Supertonic neural sessions are automatically unloaded after 60 seconds of idle inactivity, freeing ~400MB of RAM. Memory is also immediately released on reader exit.
- **Idempotent ORT Initialization** — Wrapped dynamic ONNX Runtime initialization in a process-wide `OnceLock`, enabling fast and reliable session recreation whenever narration resumes after an idle unload.
- **Disk Cache Cap & Background Eviction** — Lowered the local WAV audio cache limit from 1GB to a lean 150MB, moving LRU cache trimming to a background thread to prevent disk I/O from stalling the audio synthesis pipeline.
- **Optimized Prefetching** — Aligned prefetch cache keys with streaming chunk normalization, caching only the leading chunk of the upcoming page to eliminate redundant background computation.

### Fixed

- **Highlight Navigation Context Popup** — Navigating to an existing highlight or bookmark from the sidebar or annotations panel no longer falsely triggers text selection or pops open the highlight context menu.
- **TTS Auto-Play on Pause Bug** — Added explicit `paused` state tracking in Rust's `NativePlayer` (`audio_player.rs`), preventing background chunks appended during pause from resuming audio unexpectedly.
- **Initial TTS Premature Page Turn** — Eliminated an errant boundary check that triggered an immediate page-turn when clicking Play for the first time.
- **Instant Playback Resume** — Clicking Play while paused immediately unpauses the active native player instead of restarting speech synthesis from scratch.
- **Fallback Text Extraction on Play** — If page text extraction has not finished caching when Play is clicked, the player extracts visible text on-demand rather than failing silently.
- **Sentence Highlighting Cleanup** — Removed sentence-level overlay DOM mutations during TTS playback, preventing layout shifts and scrolling disruptions.

## [1.4.3] - 2026-09-07

### Fixed

- **Settings panel hidden by bottom bar on mobile** — The `FloatingPanel` (used for reader settings, bookmarks, TOC, etc.) was rendered with `z-[var(--z-dropdown)]` (z-50) while the reader's bottom navigation bar uses `z-[140]`. On mobile, where the panel slides up as a full-width bottom sheet, the navbar was painting on top of it, cropping off the bottom portion. Raised `FloatingPanel` to `z-[150]` to ensure it always appears above the reader chrome.
- **Touch highlight toolbar flash / selection glitch** — When dragging to extend a text selection on touch devices, `selectionchange` was firing continuously mid-drag, causing the `HighlightColorPicker` toolbar to appear and disappear repeatedly (visible flicker). The selection capture is now deferred: `touchstart` sets an `isTouchActive` flag and `selectionchange` only updates the navigation lock during an active touch gesture; the actual callback is processed exactly once on `touchend`. This eliminates the mid-drag toolbar flash. Based on the same deferred-popup pattern used by Readest.
- **iOS native callout menu obscuring highlight toolbar** — Added `-webkit-touch-callout: none` to the reader iframe CSS. On iOS, this suppresses the system "Look Up / Copy / Share" bubble that appeared over Theorem's own `HighlightColorPicker` toolbar after text selection. Native selection handles and the magnifying loupe remain fully functional.

## [1.4.2] - 2026-09-07

### Fixed

- **Touch selection & swipe gesture decoupling** — Fixed glitching and accidental page turns when selecting text to highlight using touch/stylus. In `paginator.js`, a finger hold (>180ms) now locks the gesture into selection mode and prevents swiping; swipe movement threshold was raised from 8px to 20px with horizontal dominance requirements; and active selections automatically snap the viewport back to full-page alignment if displaced.
- **Removed duplicate FoliateEngine swipe handler** — Stripped redundant `touchend` page-turning logic in `foliate-engine.ts` that competed with Paginator and triggered false page-turns during selection drag gestures.
- **Non-blocking highlight overlays** — Highlight SVG elements now use `pointer-events: none`, allowing native touch and mouse selection to freely pass through or cross over existing highlights without interference. Highlight taps continue to be resolved via native document click hit-testing.

## [1.4.1] - 2026-09-07

### Fixed

- **Android TTS companion app visibility** ([#71](https://github.com/Fundaments-Work/Theorem/issues/71)) — Declared `<queries>` for `android.intent.action.TTS_SERVICE` in both the app manifest and the Android TTS plugin manifest, resolving Android 11+ package visibility restrictions and allowing Theorem to discover and select the Theorem Neural Voice companion engine (`work.fundamentals.theorem.neuralvoice`).
- **Instant highlight creation and tap responsiveness** ([#72](https://github.com/Fundaments-Work/Theorem/issues/72)) — Synchronized `this.annotationLocations` during `addHighlight()`, `addAnnotation()`, and `removeHighlight()`. Tapping newly created highlights now hits the fast-path immediately (<16ms) without falling back to DOM traversals or swallowing tap events. Added 300ms event deduplication across `pointerup`, `touchend`, and `click`.
- **CLI top-level help and version routing** — Fixed argument inspection in `maybe_dispatch` so running `theorem --help`, `theorem -h`, `theorem --version`, or `theorem -V` executes directly in the terminal instead of launching the GUI window.

### Improved & Performance

- **Bundle code-splitting & footprint** — Extracted `lucide-react` and `@sentry` into dedicated vendor chunks via `manualChunks`, reducing the main frontend bundle from 553 kB to 282 kB (~50% reduction) and eliminating Vite chunk size warnings.
- **Dynamic import optimization** — Converted `html-to-image` in `ShareCardModal` to load dynamically on demand, removing the `[INEFFECTIVE_DYNAMIC_IMPORT]` bundler warning.

## [1.4.0] - 2026-09-07

### Added

- **Neural Voice (Supertonic 3, desktop)** — Full offline fp32 neural TTS. The fp32 ONNX models, voice styles, and the ONNX Runtime dylib (~400MB) are downloaded on first use from the `supertonic-assets` GitHub releases with SHA-256 verification — nothing ships in the app. Rust inference via `ort` (`load-dynamic`) with sentence-aware chunking, a 1GB content-hash WAV cache, and next-chunk prefetch. Ten voices (F1–M5), 31 languages, speed control. Playback runs through native Rust audio (`rodio`/`cpal`) with real pause/resume/seek. Managed in Settings → General → Neural Voice.
- **Companion Audiobooks** — Attach a DRM-free `.m4b`/`.m4a`/`.mp3` to any book from its context menu; the reader's immersion mode upgrades into a human-narrated player (scrubber over the real duration, ±15s skips, speed chips, chapter menu, sleep timer, lock-screen media controls, synced playback position). Chapters, duration and cover are parsed natively in Rust (including a QuickTime chapter-track walker for M4B).
- **Save as Audiobook (desktop)** — Generate a complete audiobook from an open book with the neural voice: one click narrates every section and encodes a single Ogg Opus file (~16MB/hour at 36kbps mono) with chapter marks, then attaches it to the book. Background task with progress and cancel.
- **Headless CLI & TUI** — `theorem <command>` gives agents and terminals full app parity: library, shelves, search, read, dict, extract, annotations, bookmarks, RSS, OPDS, sync, storage, stats, export, and open. JSON output (`--json`) for scripting, TTY-aware colored output with the THEOREM logo, and an interactive ratatui TUI (`theorem tui`). Enable/disable from Settings → General with startup auto-heal.
- **Native Memory-Mapped StarDict & MDict Engine** — Native Rust StarDict and MDict `.mdx` parsers with `memmap2`, decompressing 64KB zlib blocks on demand with sub-millisecond lookup latency (<0.5ms) and instant offline fallback.
- **Android TTS engine selection** — Enumerate and switch system TTS engines from Settings (fixing silent engine-switch failures), with real word-boundary events for the immersion reader and `synthesizeToFile` support. Neural narration on Android uses the installable Theorem Neural Voice companion engine app.
- **Build stamp** — Settings → About shows the git hash and source commit date the binary was built from, making a stale locally built release binary visible at a glance.

### Improved

- **Organization migration to Fundaments-Work** — Migrated all external repository links, releases, Supertonic asset downloads, StarDict dictionaries, and companion engine APKs to `fundaments-work`.
- **Desktop launcher resolution** — Prevented debug or unbundled binaries from shadowing the standalone production AppImage on desktop.
- **P2P sync** — Remote doc entries are batched into single IPC events for faster sync; deletion tombstones older than 90 days are pruned at startup.
- **Android footprint** — Panic=abort, `opt-level=z`, cmap pruning, and locale filtering reduce APK size.
- **Reader immersion player** — Replaced the estimated completion timer with real audio playback when the neural voice is installed; Android pause/resume now resumes from the engine's actual word position.
- **Desktop neural narration streaming** — Playback position and seek now span the entire streamed page; queue underruns while later chunks synthesize no longer stall playback or jump the scrubber; the next page's first chunks are synthesized in the background while the current page reads.

### Fixed

- **MOBI text extraction** — Added native HUFF/CDIC (Huffman) decompression for compression-type-2 MOBI files, and corrected the PalmDOC LZ77 distance layout (11-bit, was misread as 9-bit) so compressed MOBI books extract clean text instead of garbled fragments. Books that mislabel themselves as compression 2 without HUFF/CDIC records fall back to PalmDOC decoding.

## [1.3.0] - 2026-08-30

### Added

- **Theorem Lens (In-Place Footnote & Citation Peek Portals)** — Tapping footnotes,
  citations, `<aside>` blocks, and bibliographic references now displays a dynamic,
  anchored popover balloon right above or below the link. Allows reading notes,
  inspecting formulas, and copying text without losing reading position or jumping
  to the back of the book.
- **Companion Audiobook & Immersion Integration Plan** — Added full architectural
  specification and GitHub issue template for attaching DRM-free `.m4b`/`.mp3` audio tracks
  to books with native variable-speed playback, sleep timers, and Iroh P2P sync.
- **Comprehensive Project Documentation & Strategy** — Added `docs/discover.md`,
  `docs/COMPETITIVE_STRATEGY_BLUEPRINT.md`, and synchronized all feature guides with
  the latest codebase implementation.

### Fixed & Performance

- **PDF Navigation Synchronization & Smooth Scroll** — Resolved previous-page
  navigation stalls in continuous scroll mode by deferring DOM scrolling until target
  page wrappers are mounted, and pre-loading adjacent pages (`page - 1`, `page + 1`)
  in single-page mode for instantaneous (0ms) page transitions.
- **PDF Single-Page Auto-Fit & Centering** — Switched to `m-auto` layout on page wrappers
  to prevent CSS flex clipping and automatically applied `page-fit` zoom when switching
  to single-page presentation mode.
- **PDF Engine Memory Reclamation & Disposal** — Ensured `loadingTask.destroy()` is
  invoked on document unmount, deallocated canvas pixel buffers (`width = 0; height = 0;`),
  cleared text layers, and triggered `sqliteShrinkMemory()` on reader close.
- **PDF Presentation Mode Persistence** — Added `presentationMode` (`scroll` vs `paged`)
  to `PdfViewState` in SQLite and Zod sync schemas, persisting per-book display settings.
- **Universal Route Error Boundary Layout** — Standardized error handling layout and
  typography across all app views.

## [1.2.1] - 2026-08-29

### Added

- **Discover Editorial Storefront & 75,000+ Global Catalog Search (#59)** —
  Browse and download books directly into your Theorem library with 1-click import.
  Features curated editorial sections (Timeless Essentials, Restored Editions via
  Standard Ebooks, Philosophy & Thought, Classic Fiction), live debounced global
  search across 75,000+ public domain classics, `@tanstack/react-virtual` DOM
  virtualization, and support for custom self-hosted OPDS 1.2 feeds (Calibre, Kavita,
  Komga).
- **Theorem Clothbound Cover Engine** — Deterministic typography and 7 refined
  clothbound bookcloth color palettes (`crimson`, `obsidian`, `navy`, `forest`,
  `ochre`, `slate`, `plum`) with double hairline rules for books missing bundled
  artwork.
- **In-Place Footnote & Citation Popovers** — Tapping footnotes, citations, and
  noteref links now reveals a non-disruptive, elegant popover overlay with rendered
  HTML, copy action, and an optional jump button, without losing your reading location.
- **Native Brand Splash Screen** — Instant 0ms first-frame splash screen featuring
  the Theorem Q.E.D. emblem directly rendered by the webview on boot, seamlessly
  fading out once storage hydration completes.

### Fixed & Performance

- **Adaptive SQLite Memory & Pool Optimization (#58)** — Configured platform-aware
  database pools and memory limits (2 connections and 32MB mmap on Android; 4 connections
  and 256MB mmap on Desktop) along with an automatic background `visibilitychange`
  listener executing `PRAGMA shrink_memory;` when Theorem is minimized or tabbed away.
- **Mobile Navigation & Hardware Back Button** — Resolved Android back button
  history stack desynchronization by removing synthetic sentinels, implementing
  clean LIFO state preservation in `src/App.tsx`, and adding automatic back-button
  dismissal to all modals and dialogs.
- **Reader Titlebar Status & Progress** — Placed a dedicated reading progress and
  chapter indicator centered in desktop titlebars, and ensured page/chapter status
  is always clearly visible on mobile screens.
- **PDF.js GPU Memory Deallocation** — Reset canvas dimensions (`width = 1, height = 1`)
  and released `ImageBitmap` references on page unmount to eliminate GPU backing store
  retention during rapid scrolling.
- **Mobile Performance & IPC Optimization** — Completely eliminated mobile lag and
  UI stutter on Android by configuring `tauri_plugin_log` to use `Stdout` only,
  preventing hundreds of background IPC log events from flooding the Android JNI
  bridge and starving the JavaScript thread.
- **Reader Re-render Elimination** — Memoized reader history callbacks and decoupled
  render hooks in `ReaderViewport` to prevent infinite re-render loops on page turns.

## [1.2.0] - 2026-08-29

### Added

- **Library "Unshelved" filter** — Added an "Unshelved" quick filter option to
  both desktop and mobile library filter menus to easily find books that are not
  assigned to any shelf or collection.
- **Google Play Books-style jump navigation** — Following links, citations,
  footnotes, TOC chapters, or bookmarks now features location undo/redo controls
  (`<Undo2 />` / `<Redo2 />`) directly in the top titlebar when controls are
  revealed, along with `Alt+Left` / `Alt+Right` keyboard shortcuts. The reading
  viewport remains 100% clean and distraction-free with zero floating badges.

### Fixed

- **Centralized back navigation & mobile gestures** — Fixed the Android hardware
  and gesture back button navigation via a centralized LIFO handler stack.
  Back actions cleanly dismiss open modals and overlays, step back through
  reading jumps, and exit back to the library or OS at the root.
- **Reader Titlebar Back Button** — Clicking the top-left back button in the
  reader titlebar now directly flushes progress and returns to the Library
  instead of stepping backward through previous page turns.
- **Desktop blank page on TOC / menu navigation** — Fixed an issue in the Foliate
  paginator runtime where navigating to a chapter from the Table of Contents or
  menu on desktop landed on a blank padding page (page 0), requiring a manual page
  turn before text rendered. Paged navigation now anchors directly to content
  page $\ge 1$.
- **Shelves responsive grid alignment** — Synchronized Shelves and Shelf Detail
  column calculations and CSS responsive grid breakpoints with the Library page
  (`2xl:grid-cols-8`, `xl:grid-cols-7`, `lg:grid-cols-5`, `md:grid-cols-4`,
  `sm:grid-cols-3`, `grid-cols-2`), unifying view mode preferences and fixing
  grid collapsing to 2 columns on search.
- **Startup diagnostics & logging** — Added explicit startup lifecycle
  breadcrumbs and structured file logging targets to aid troubleshooting early exits.
- **Yearly Book Goal undercounted** — The yearly goal showed far fewer books
  than were actually completed because the counter was only incremented on the
  reader's auto-completion path; books marked "Finish" manually (library
  context menu, batch bar, shelves) or completed earlier/synced-in were never
  counted. The yearly count is now derived from the library itself (books with
  a `completedAt` in the current year), so it is always accurate and can't
  drift. Applied to the Statistics "Yearly Book Goal" bar, the page subtext,
  and the Share Stats card.
- **Metadata edits did not sync** — After editing a book's info, the changes
  did not propagate to devices that already had the book. The peer merge kept
  its own (old) values for description, publisher, language, ISBN, published
  date, and category (`match.X || inc.X`), and title/author only adopted
  longer values. The merge now adopts the incoming metadata, so edits made
  after an initial sync reach other devices.
- **Cover edits did not sync** — Changing or removing a cover showed only on
  the editing device. `data:` cover paths were stripped from the sync payload
  (and `coverBlobHash` was never used to transfer the bytes), so peers kept
  the old cover. Covers (already downsampled to ≤200×300 webp) are now
  serialized into the book payload, and the merge adopts an incoming `data:`
  cover, so cover changes propagate.

### Changed

- **Settings "Current Progress" removed** — The Yearly Book Goal progress bar
  in Settings duplicated the Statistics page, so it was removed to avoid
  confusion.
- **Settings storage now shows only downloaded books** — The Books row in
  Data & Storage previously summed `fileSize` over the whole synced library
  (including books synced from another device whose files aren't stored
  locally) and showed the total book count. It now shows only the books
  actually downloaded to the device and their on-disk size, with a note for
  any sync-only books that aren't downloaded yet. The Library page continues
  to show the total library count.
- **Statistics "Books Completed" no longer shows a fake target** — The bar
  previously implied a goal by rendering `26 / 31` where the `/31` was just
  "completed + 5", not a real goal. It now renders as a plain count.

## [1.1.0] - 2026-08-18

### Added

- **Book export** — Right-click a book (or select several and use the batch
  Export action) to copy the original file out of the app:
  - Desktop: native save dialog via `@tauri-apps/plugin-dialog` + `writeFile`.
  - Android: a new `save_file_mobile` command writes to the system Downloads
    folder (``Download/Theorem``) through the mobile-folder-scan plugin's
    MediaStore `saveFile` method.
  - Browser/web: `<a download>` fallback when Tauri is unavailable.
  - Books synced from another device are fetched on demand from a paired peer
    first, with a clear message when none is available.
  - Results surface as a toast notification (`sonner`) instead of an alert.
- **Edit Book Info** — A full metadata editor that replaces the old
  title-only rename. Access it from the book's context menu ("Edit Info") or
  the new Edit button in Book Info. Editable fields: title, author,
  description, publisher, published date, language, ISBN, category, tags, and
  rating.
- **Cover editing** — Change or remove a book's cover from the same Edit modal
  via device image picker or a fetch-from-URL field, with an instant preview.
  Changes are written into EPUB files as well as the library (see below).
- **EPUB metadata/cover write-back** — New `rewrite_epub_metadata` Rust
  command updates the OPF `<metadata>` dc: fields and replaces or embeds the
  cover image (manifest + cover meta updated) directly in the stored `.book`
  file. Encrypted EPUBs are rejected; the browser gets a best-effort fflate
  fallback (`epub-write-browser.ts`) that keeps the `mimetype` entry stored
  uncompressed. Edits are saved in-app even when file write-back fails (e.g.
  a synced book not yet downloaded).
- **Back to previous reading location** — Clicking a citation or footnote and
  the mobile back gesture/hardware back now returns you to the page you were
  on before following the link:
  - Browser back gesture and Android hardware back step through foliate's
    built-in location history (panels/color picker are closed first).
  - Desktop shortcut `Alt+Left` / `Alt+Right` (previous/next location).
  - EPUB only; PDF has no location history and is unaffected.
- **Workbench remembers your last card** — The card view (and the active
  filter, sort, and list/cards toggle) is remembered per session in
  `sessionStorage` (`theorem-workbench:view-state`). Navigate away and back
  and you land on the exact card you were reading, resolved by annotation id
  so resorting or filtering doesn't lose your place.

### Fixed

- **Edit Book Info modal could not scroll** — The modal's `<form>` wrapper
  broke the flex layout, so the body never shrank and the footer (Save
  button) was clipped below the 90vh viewport limit on smaller screens. The
  form is now a flex column so `ModalBody` scrolls and Save stays visible.
- **Rust unit tests for EPUB parsing** — Two `epub_parser` fixtures used a
  truncated `<package xmlns="http:...">` namespace URI (introduced by an
  overly aggressive comment-strip pass), which made `test_locate_toc_sources`
  and `test_read_epub_metadata_full` fail. The fixture tag was repaired; the
  full Rust test suite is green again.

## [1.0.10] - 2026-08-07

### Added

- **Success icon for sync notifications** — A green-check notification icon is
  bundled as a Tauri resource and shown for "Sync Complete" OS notifications.
  Sync errors still use the default app icon, so a completed sync no longer
  looks like an alert.

### Fixed

- **Shelves page could not scroll to the last book** — The shelf detail grid
  used a hardcoded `calc(100vh - 12rem)` height plus `content-visibility: auto`
  inside a non-flex ancestor, so `flex-1 min-h-0` was inert and the final
  virtualized rows were unreachable. Replaced it with the Library page's flex
  height chain (`h-full flex flex-col` → `flex min-h-0 flex-1 flex-col`) and
  dropped the `content-visibility` class from the scroll container.
- **Reading time undercounted (≈half)** — Every visibility hide flushed with
  `Math.floor()` and discarded the sub-minute remainder, then the start clock
  reset on show, so a ~30 minute session could record ~15. The tracker now
  accumulates milliseconds and carries the remainder across hide/show/pause/
  resume/unmount; the unmount flush also writes to `stats` (total, daily
  activity, streak) instead of only the per-book time. Stats are read fresh
  from the store during flushes to avoid stale lost updates.
- **Weekly digest showed 60× too much time** — The Statistics "This Week" card
  rendered `formatReadingTime(weekMinutes * 60)`, turning minutes into hours.
- **Excessive sync notifications** — `docs-sync-finished` fires on every iroh
  round, so every auto-sync (2-min interval, startup, tab refocus, peer
  online, mutation flush, doc re-import) posted an OS notification. Sync
  notifications are now sent only for manually triggered syncs (Quick Sync in
  the titlebar, Sync Now in Settings). Auto-sync feedback stays in the
  in-app status pill.
- **Sync lifecycle hardening** — `docs_api` is cleared on engine stop and
  accept-loop exit, and a generation counter guards liveness checks so callers
  fail fast against a stale snapshot instead of blocking on a dead engine
  (`0535dc2`, `75be052`).
- **Sync engine startup races** — The accept loop now initializes the docs
  engine even with zero paired devices (fixing first-time pairing timeouts);
  old accept-loop shutdown is awaited before a fresh loop spawns; pairing
  spawn paths are serialized under a lock and endpoint TOCTOU removed; and
  snapshot polling uses `tokio::time::sleep` instead of blocking a worker
  thread (`6f1be37`, `cebcf6c`, `5ab1fc1`, `abc04dd`).
- **Sync 100MB wipe + deadlocks** — The docs size-cap wipe now stops and
  awaits the engine before deleting files; recovery paths release
  `paired_devices` before awaiting `docs_api` (lock-order inversion); and the
  pairing readiness poll requires the snapshot generation to match the current
  accept loop (`e22befc`, `574d4b4`).
- **Sync lost data on provision skip** — Manual "Sync Now" with auto-sync
  disabled skipped provisioning entirely (the gate relied on `_dataDirty`,
  which is never set when auto-sync is off), silently never pushing local
  changes. The gate now skips only for structural reasons; a per-key cache
  still avoids rewriting unchanged data (`a1bf94f`).
- **Sync write errors swallowed** — `docs_set_entry` returned success even
  when every per-doc write failed, silently dropping user data. It now returns
  the first failure and logs each one so the frontend can retry (`48d6899`).

### Changed

- **Sync provisioning trimmed** — Rounds now provision only books/domains
  whose serialized value actually changed (or after a forced re-provision),
  instead of rewriting the whole library (~1008 IPC writes per round for a
  1000-book library). Content polling in `docs_get_all_entries` no longer
  waits up to 400ms per missing blob (`cfd1364`, `b2a1088`).

## [1.0.9] - 2026-07-25

### Added

- **Reading Goal Notifications** — Three-tier notification system:
  - Real-time goal-met detection: OS notification + in-app toast when you hit your daily reading goal
  - Session-end reminder: notifies when you close a reading session short of your goal
  - Scheduled daily reminder: periodic Rust-side check at your configured reminder time
- **Sync Completion Notifications** — OS notification on sync finish or error (toggleable in Settings)
- **Notification Settings UI** — Goal Notifications toggle, Daily Reminder Time picker, Sync Notifications toggle
- **Rust command `sqlite_check_goal_reminder`** — Reads today's reading stats from SQLite for the reminder timer
- **Proactive notification permission request** — Calls `requestNotificationPermission()` on app startup so the OS prompt appears immediately instead of waiting for the first lazy notification call
- **QR scan cancel toast** — Shows a sonner toast when the native QR scanner is dismissed, instead of silently swallowing the cancel

### Fixed

- **Reader scroll mode blank screen on switch** — When switching from paged to scroll mode, the `overflow: hidden` from `columnize()` persisted on the iframe `<html>` element, clipping content to the viewport. `scrolled()` now sets `overflow: visible`. Additionally, the `transform: translateX/Y()` that `#setViewPosition()` applied during paginated mode was never cleared — the view element stayed positioned off-screen. `Paginator.render()` now resets the transform when entering scroll mode.
- **Notifications never triggered** — `notifyIfGranted()` callers existed in `useReadingTime.ts`, `useDailyGoalReminder.ts`, and `sync-orchestrator.ts`, but `requestNotificationPermission()` was never called, so the OS permission prompt never appeared on Android 13+ or desktop.

### Changed

- **`annotations.find()` → O(1) Map lookups** — Reader hot paths (highlight tap, note save, bookmark toggle) now use `useMemo`'d `Map<string, Annotation>` lookups instead of linear array scans. The foliate engine also gained a `annotationLocations` Map for O(1) highlight-click detection.
- **Onboarding flow text updated** — Steps 3-5 now mention TTS immersion reading, speed-reading, reading status filter, P2P LAN sync alongside markdown export. `docs/onboarding.md` rewritten to match the actual component.

## [1.0.8] - 2026-07-20

### Added

- **Tauri plugins (5)** — Logging (structured file+webview), native OS notifications,
  window state persistence, global shortcuts (Ctrl+Shift+F → Library,
  Ctrl+Shift+R → Feeds), in-app updater.
- **Check for Updates** — Settings → About tab has a "Check for Updates" button
  that queries GitHub releases. Shows version info, installs & prompts restart.
- **Issue templates** — Bug report and feature request forms at
  `.github/ISSUE_TEMPLATE/`.
- **Signing keys guide** — `docs/SIGNING-KEYS.md` documents Tauri Updater (Ed25519)
  and Android APK (JKS) key setup, GitHub Secrets integration, and release workflow.

### Fixed

- **Vocabulary sync broken by Zod enum** — `VocabularyTermSchema.providerHistory`
  only allowed `"stardict"`, but terms created via the free dictionary API had
  `"free-dictionary-api"`. Sync validation silently rejected the entire vocabulary
  domain when any term had the missing enum value. Added
  `"free-dictionary-api"` to the enum.
- **Repo URLs outdated** — All `sapienskid/theorem` and `sapienskid/wiktionary-stardict`
  references updated to `fundaments-work/Theorem` and
  `fundaments-work/wiktionary-stardict` across all source files.
- **Tests outdated** — Two release tests fixed: spinner CSS moved from inline
  HTML to `src/index.css`, and settle threshold changed from `>= 3` to `>= 2`.

### Changed

- **CI auto-publishes updater artifacts** — `release.yml` now passes
  `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` to all
  `tauri-action` steps. `createUpdaterArtifacts: true` enables automatic
  `latest.json` generation.

## [1.0.7] - 2026-07-19

### Fixed

- **Production Tauri: book shows "1-2 lines and white"** — Two interrelated fixes:

  **1. Invalid iframe sandbox flag** — The reader iframe had `allow-clipboard-write` in the `sandbox` attribute, which is not a valid sandbox token (it's a Permissions-Policy directive). WebKitGTK (Tauri's production WebView on Linux) rejects the entire sandbox attribute when it encounters an invalid flag, dropping the iframe into maximum sandboxing. This broke foliate-js page-positioning logic that relies on `allow-same-origin` to read iframe content dimensions and set up CSS columns. Reverted to `allow-same-origin allow-scripts`.

  **2. CSP `'unsafe-inline'` ignored due to Tauri style nonce injection** — An inline `<style>` tag in `index.html` (loading spinner, added in v1.0.7) triggered Tauri's CSP processing pipeline: the build system injects `__TAURI_STYLE_NONCE__` into `<style>` elements, and at runtime replaces it with a real nonce + adds `'nonce-xxx'` to `style-src`. Per CSP spec, when a nonce source is present in a directive, `'unsafe-inline'` is ignored — so all dynamic inline styles (including foliate-js's `<style>` elements inside the reader iframe that set column-width, height, padding) were blocked. The loading spinner CSS is now in `src/index.css` (loaded via `<link>` from `'self'`), eliminating the inline `<style>` element and keeping `'unsafe-inline'` intact.

  **3. Tauri IPC blocked by CSP** — The CSP `connect-src` was missing `ipc:` and `http://ipc.localhost`, causing Tauri's custom IPC protocol to fail and fall back to postMessage. Added `ipc: http://ipc.localhost` to `connect-src`.

- **Production builds must not ship with devtools** — Removed `devtools` feature flag from `tauri` dependency in `Cargo.toml`.

### Added

- **On-demand download progress** — Reader shows a real progress bar with file size (e.g., `12.5 MB / 45.3 MB (28%)`) instead of an indeterminate spinner when downloading synced books. Progress events emitted from Rust in 1MB chunks, throttled to percentage changes.
- **Memorized reader state** — Reader now persists `downloadingBookId` and `downloadProgress` across renders. "Try Again" button on all error screens.

### Changed

- **File transfer: streaming writes with no IPC** — `download_book_file` writes received data directly to `book-cache/{id}.book` from Rust in 1MB chunks. Zero bytes pass through the Tauri IPC bridge. Previously, the entire file was returned via IPC as JSON `number[]`, causing 360MB+ allocations that crashed Android with OOM (heap limit 256MB).
- **File transfer: 120s timeouts** — All I/O operations (connect, open_bi, read_line, read_exact) now have 120s timeouts. Previously, `request_book_file` could hang indefinitely on unreachable peers.
- **File transfer: SQLite fallback** — `FileTransferHandler` falls back to reading from SQLite `books` table when the file is not in `book-cache`. Previously only served from `book-cache`, meaning locally-imported books (stored in SQLite) were unavailable to peers.
- **Sync: gossip-based bidirectional auto-sync** — `NeighborUp` events now properly trigger `runDeviceSync` on the peer via `docs-peer-online`. The `iroh_node_id` field was missing from `PairedDeviceInfo`, making the peer-matching `d.irohNodeId === nodeId` always fail. Auto-sync when a peer comes online was completely dead.
- **Sync: settle threshold fixed** — `signalSettle()` checks `>= 2` instead of `>= 3`. Only 2 events (`docs-pending-content-ready` + `docs-sync-finished`) ever call signalSettle, so the threshold of 3 was never reached — every sync round waited the full 30s timeout.
- **Sync: event subscription on doc recovery** — `subscribe_doc_events` is now called after re-importing a sync doc from ticket in `docs_sync_now`. Previously, doc subscriptions were lost during recovery, causing no live events to flow.
- **Sync: `_bridgePaused` guard for all stores** — Vocabulary, RSS, and settings store subscriptions now check `_bridgePaused` during provisioning, preventing writes during initial data sync.
- **Reader: shortcuts useEffect moved before early returns** — The keyboard shortcuts registration useEffect is now called before all early-return guards (downloading, error, syncedWithoutFile). Previously, the shortcuts useEffect was duplicated — one copy before and one after the early returns — causing "Rendered more hooks than during the previous render" errors when transitioning from the download screen to the reader.
- **Reader: polling loop timeout** — The `while (syncedWithoutFile)` polling loop now has a 120-second timeout. Previously it hung forever if the download failed.
- **Annotations page: fully responsive card view** — Touch swipe navigation, icon-based mobile toolbars, clipped dot indicators, `touch-manipulation` on all interactive elements.

### Performance

- **Memory: eliminate unnecessary Blob copy** — When the MIME type already matches, use the blob directly instead of `new Blob([blob], type)`, which duplicated the entire book in JS memory. Saves one full copy (50-100MB for large EPUBs).
- **Memory: call EPUB.destroy() on engine teardown** — `FoliateEngine.destroy()` now calls `EPUB.destroy()`, which revokes all blob URLs created for sections, CSS, images, and fonts. Previously, blob URLs accumulated until page refresh.
- **Memory: unload previous fixed-layout spreads** — `goToSpread()` now calls `unload()` on the previous spread's sections. Fixed-layout books (children's books, comics) were leaking all visited spreads' blob URLs.
- **Memory: cover extraction early-return before file re-read** — The `hasRealCover && coverExtractionDone` check now runs BEFORE `getBookData()`, avoiding a full re-read of the book from storage when cover is already extracted.
- **Memory: metadata-only EPUB prefetch** — Rust `prefetch_zip_metadata` no longer pre-decodes all EPUB section HTML files (up to 100 sections, ~3-6MB of JS strings). Only metadata files (container.xml, OPF, NAV, NCX, encryption) are prefetched. Sections load lazily via zip.js.
- **Binary size: removed unused Rust dependencies** — `read_zip_entry` wrapper removed after section prefetch elimination.

### Fixed (Android)

- **ndk_context restore** — Re-added JNI `initNdkContext` and `ndk-context` dependency. iroh's `netwatch` → `netdev` → `ndk_context::android_context()` panics if the Android JVM/context are not initialized before any iroh networking operations run. Without this, the app crashed on Android 15 at startup.
- **ndk_context init after super.onCreate** — `initNdkContext(applicationContext)` moved after `super.onCreate()` to ensure `applicationContext` is non-null when the JNI call fires.
- **CBR/RAR desktop-only** — `unrar-ng` (bundled UnRAR C++ source) uses `lutimes()` which was removed from Android's bionic libc in NDK 28. CBR conversion works on desktop; Android returns a clear "not supported" error to avoid compilation failure.
- **accept loop gate** — When no paired devices exist, the accept loop registers only pairing + file_transfer handlers, skipping gossip/docs creation. This prevents the `ndk_context::android_context()` panic on fresh Android installs with no paired devices.
- **Top-bar single-device sync** — Sync button now syncs only the first paired device instead of iterating all, preventing sequential timeouts on offline peers.
- **Mobile safe-area padding** — All pages (Settings, Statistics, Bookmarks, Annotations, Feeds, Vocabulary, Shelves) now use `pb-[calc(var(--spacing-2xl)+env(safe-area-inset-bottom))]` to clear the bottom navigation on notched devices.

### Fixed (Sync)

- **Duplicate pairing by iroh_node_id** — The dedup check only matched by `fingerprint`, which is empty on Android (and often empty on desktop). Added `iroh_node_id`-based dedup in both `handle_pair_req` and `submit_pairing_code`.
- **Frontend duplicate device list** — `DeviceSync.tsx` filtered by `deviceId` before appending, preventing duplicate entries in the local React state.

### Fixed (General)

- **Stuck "Downloading Book" screen** — Added 120s timeout, clears `downloadingBookId` on timeout, shows "Book download timed out" error with retry.
- **Broken reader state after download failure** — New guard renders "Book File Not Available" screen when `syncedWithoutFile` is true but not currently downloading, instead of showing a broken reader view.
- **"Rendered more hooks than during the previous render"** — Removed duplicate shortcuts useEffect that was left after the move. When transitioning from "Downloading" screen (early return fired, 1 shortcuts hook) to reader (no early return, 2 shortcuts hooks), React detected the mismatch and threw.

## [1.0.6] - 2026-07-06

### Added

- **Keyboard shortcuts** (global + reader-scoped) — `Ctrl+1`–`7` navigate between pages, `Ctrl+,` for Settings, `Ctrl+F` for search, `Ctrl+B` for sidebar toggle, `?` for shortcuts help. Reader shortcuts: `Ctrl+D` bookmark, `Ctrl+T` TOC, `Ctrl+S` settings, `Ctrl+A` annotations, `F11` fullscreen. Shortcuts reference available in Settings → Shortcuts tab.
- **Auto-advance immersion reading** — When TTS finishes reading a page in immersion mode, it automatically turns to the next page and starts speaking. Chains continuously until the book ends or the user stops playback.
- **Bookmarks page redesign** — Bookmarks now match the AnnotationCard design language with proper borders, MoreVertical dropdown menu, and serif blockquote styling.
- **PDF paged navigation mode** — Scroll-snap based paged mode for PDFs (engine support maintained, UI toggle deferred).

### Changed

- **TTS: removed Kokoro/ONNX neural engine** (~52 MB binary saved) — Replaced with native OS speech: `android.speech.tts.TextToSpeech` on Android, `say`/NSSpeechSynthesizer on macOS, `spd-say`/`espeak-ng` on Linux, PowerShell/SAPI on Windows. Zero Rust dependencies, zero model download. Audio now starts instantly — no model warmup delay.
- **TTS: real pause/resume** — Pause now stops at the estimated word position (158 wpm audiobook rate, self-calibrating). Resume continues from where speech was paused, not the beginning of the section.
- **TTS: disabled on web** — Web Speech API support was janky. TTS is now Tauri-only (Android + desktop). Settings show "Not available in web browser" on web.
- **Sync: event-driven, not timer-based** — Sync now uses dirty-tracking across all three layers (JS orchestrator, Rust background loop, sync daemon). Mutation-triggered sync fires within seconds; periodic syncs become no-ops when nothing changed. The Rust 5-minute loop checks a data version counter and only initiates sync when data actually changed.
- **Sync: autoSyncEnabled toggle respected** — The Rust background sync loop now stops when auto-sync is turned off. Previously it ran regardless of the toggle setting.
- **Sync: Android WorkManager data loss fixed** — The JNI standalone sync round (WorkManager) now persists incoming peer data to `sync-incoming-cache.json` before its ephemeral runtime exits. On next app boot, `get_incoming_sync_data` loads and merges this cache.
- **Bookmarks page** redesigned to match AnnotationCard design language.

### Fixed

- **RSS duplicate subscriptions** — `useRssStore.addFeed` and `refreshFeed` now normalize feed and article URLs (lowercase + trailing-slash strip) before comparison.
- **RSS remove feed UX** — Replaced dropdown action menu with direct hover-triggered trash button.
- **RSS duplicate images** — Article card summaries now hide inline `<img>` and `<figure>` elements to prevent duplicate image display.
- **Shelf search and context menus** — ShelfDetail uses shared `MemoizedBookCard`, `BookInfoModal`, and context menu. Bulk "Add to Shelf" fixed.
- **Android TTS crash** — `TextToSpeech` constructor must run on UI thread. All TTS operations now go through `Handler(Looper.getMainLooper()).post()`.
- **TTS reads wrong page** — `getVisibleTextForTts()` was returning entire section text instead of visible portion. Fixed to use `visibleRange.cloneContents()`.
- **Settings page re-render** — Extracted `StorageTab` as memo component, removed heavy subscriptions from parent.
- **Reader remount on navigation** — Removed `key={currentRoute}` from `RouteErrorBoundary` that forced full remount on every route change.

### Performance

- **Binary size: ~83 MB → ~28 MB** — Removed Kokoro/ONNX TTS stack (52 MB). Added `panic = "abort"`, `strip = "symbols"`. Removed 12 TTS crates, 3 Rust source files.
- **Event-driven sync** — All three sync layers use dirty-tracking. No more wasted manifest builds + SHA-256 hashing + HTTP round-trips when data unchanged. Mutation-triggered sync debounces to 5 seconds.
- **Virtual scrolling** (all list pages) — Library, Shelves, Annotations, Bookmarks, Vocabulary now use `@tanstack/react-virtual` with padding-based approach. DOM node count reduced by 85-98% for large collections. Overscan: 3 rows.
- **Background cover hydration** — `coversHydrated=true` set immediately on rehydrate. Covers hydrate incrementally in batches of 48, unblocking the UI.
- **WebP cover downsampling** — Covers resized to 200px, saved as WebP (quality 0.75), decoded asynchronously.
- **LRU-capped caches** — coverCache=100, thumbnailCache=200, materializedPathCache=500, blobCache=3. Persist storage skips values >500KB.
- **PDF zoom rescaling** — ImageBitmap cache for GPU-scaled instant zoom feedback. DOM window = canvas window + 4 pages. Search capped at 500 pages.
- **Barrel import elimination** — All imports now use direct module paths instead of `src/core/index.ts`, enabling tree-shaking.
- **Zustand selector anti-patterns** — Individual selectors instead of destructuring in ContextMenu, ReaderBookmarks, and other hot-path components.
- **Shared context menu portal** — Single global `ContextMenuRoot` replaces per-card portals.
- **Fuse index caching** — `WeakMap<Book[], Fuse>` caches search index. Debounced search (250ms).
- **Navigation fix** — Removed `key={currentRoute}` from RouteErrorBoundary (prevented full remount on route change).
- **DailyActivity pruning** — Capped to 365 days on rehydrate (was unbounded).
- **DeletionTombstone GC** — Garbage-collected on store rehydrate (was only during sync).

## [1.0.5] - 2026-07-03

### Added

- **RSS feed Markdown rendering** — Articles that include Markdown-formatted content (headings, bold, italic, links, lists, code blocks, etc.) are now converted to styled HTML at render time using `markdown-it` (v14). Both the article reader view and the feed card abstract render Markdown properly. Conversion also runs during initial feed import and article extraction for forward storage.
- **RSS article deletion** — Articles can now be deleted individually from the feed list. Deletions propagate as sync tombstones so the removal syncs to paired devices.
- **RSS article right-click context menu** — Feed article cards now have a context menu with: Read Article, Open Original, Copy Link, Mark Read/Unread, and Delete Article. The inline delete button has been removed in favor of the context menu.
- **Library multi-select** — A new "Select" button in the library toolbar toggles batch selection mode with checkboxes on every book card. Once selected, a bottom action bar appears with bulk operations: Mark Read, Mark Unread, Add to Shelf, and Delete. BookCard click behavior switches to toggle selection when in select mode.

### Changed

- **Feed card summary rendering** — Article abstracts on the feed page now render as rich HTML (links, bold, italic) instead of stripped plain text, giving a proper content preview.

### Fixed

- **Sync manifest rejected by peer (403 Forbidden) after pairing** — The sync-daemon grabbed the fixed port (43935) before the Tauri app, forcing it to a random fallback port. The daemon only loaded `paired_devices` at startup and never refreshed them, so devices paired by the Tauri app were unknown to the daemon's server. Two fixes:
  - `decrypt_request` now reloads `sync-paired-devices.json` from disk when a device lookup misses in the in-memory HashMap, so both the daemon and Tauri app servers pick up newly paired devices immediately.
  - The sync-daemon's auto-sync loop reloads paired devices from disk before each round (every 120s), ensuring periodic refresh even without an incoming request trigger.
- **Paired scanner IP not recorded** — `handle_pair` previously saved `last_ip: ""` and `last_port: 0` for the scanner, preventing the host from initiating sync back to the scanner. Now captures the client's real IP via `axum::ConnectInfo` so the host can reach the scanner without waiting for the scanner to initiate first.
- **Install script** — `curl | bash` install now handles `BASH_SOURCE` being unbound when piped via stdin.

## [1.0.4] - 2026-07-03

### Added

- **Sync-daemon bundled as Tauri sidecar** — The `sync-daemon` binary is now built and bundled inside deb/rpm/AppImage packages. On startup, the app launches it as a child process for 24/7 background sync.
- **One-command Linux install** — `curl -fsSL https://raw.githubusercontent.com/fundaments-work/Theorem/main/scripts/install-linux.sh | bash` auto-detects the distro, downloads the latest release, installs the app, **extracts the sync-daemon**, and creates a **systemd user service** (`theorem-daemon.service`) for persistent background sync.
- **Systemd user service** — `theorem-daemon.service` runs the sync-daemon as a user service, auto-starts on login, and survives app restart/quit/reboot. Enable manually: `systemctl --user enable --now theorem-daemon`.
- **Android notification permission request** — On Android 13+, `POST_NOTIFICATIONS` is now properly requested before the foreground service starts. The system dialog appears when enabling sync, making the persistent notification visible.
- **Android ProGuard/R8 keep rules** — `proguard-rules.pro` now keeps all `work.fundamentals.theorem.syncworker.*` classes so R8 doesn't strip reflectively-called plugin methods in release builds.

### Changed

- **Build scripts** — `makepackage-linux.sh` builds the sync-daemon before `pnpm tauri build` so it's included in the bundle. `release.yml` CI does the same.
- **Install script overhaul** — `install-linux.sh` now downloads from GitHub, detects the distro (deb/rpm/AppImage), installs the app + daemon + systemd service in one command.

### Fixed

- **Android foreground notification not showing** — `SyncWorkerPlugin.startWorker()` now calls `requestPermissionForAliases("notifications")` on Android 13+ before starting the service. Previously it only checked and logged.
- **Android R8 stripping** — `consumerProguardFiles` now points to the existing `proguard-rules.pro` instead of the missing `consumer-rules.pro`. Includes `-keep class work.fundamentals.theorem.syncworker.** { *; }`.

## [1.0.3] - 2026-07-02

### Added

- **Android background sync daemon** — `sync-daemon` sidecar binary with embedded HTTP server for LAN sync. Runs as a foreground service (`connectedDevice` type) with persistent notification. WorkManager periodic sync every 15 minutes + battery optimization exemption. Survives task removal.
- **Android sync foreground service** — `SyncForegroundService.kt` manages the persistent notification and lifecycle. Auto-starts on app launch. Updates notification with sync status messages.
- **Android device identity** — Stable per-device ID generated on first launch, stored in app preferences. Used for sync pairing and authentication.
- **Sync daemon status in settings** — UI shows daemon running/stopped status, last sync time. Control API via HTTP on loopback.
- **Back arrow in article reader** — Dedicated floating back arrow below the mobile status bar with `safe-area-inset-top` support. Prevents stale article state from hijacking book opens.
- **RSS feed deletion sync** — Tombstone propagation ensures deleted feeds are removed on paired devices.
- **Colored sync status indicator** — Replaced rotating `animate-spin` icon with status dot: idle (grey), syncing (amber+pulse), synced (green), error (red). Last synced label moved to left of icon.
- **Page-turn animation on all navigations** — `#setViewPosition` now always animates in paginated mode (not just same-chapter turns). Touch drag stays instant via `animate=false`.

### Changed

- **TTS: native audio on desktop** — Completely removed Web Audio API for TTS playback. Desktop now uses `rodio` (Rust audio library) for gapless native audio output. Android uses raw `AudioTrack` via a custom Tauri plugin. Bypasses WebView audio entirely.
- **TTS: native audio on Android** — New `tauri-plugin-android-tts-audio` plugin writes PCM audio directly to Android `AudioTrack`. No more Web Audio API latency or autoplay restrictions.
- **TTS: increased chunk size** — First chunk 150 chars, subsequent chunks 500 chars (was 80/150). Reduces chunk boundaries by ~3-4×, eliminating audible fade-out dips between sentences.
- **TTS: removed Anti-Bite Detachment regex** — The phonemizer workaround is no longer needed; the `misaki-lean` bug fix appends a trailing `_` instead.
- **Sync/statistics buttons** — Now use `ui-icon-btn` class on desktop too, giving consistent visible `background: var(--color-surface)` with mobile.
- **Page-turn easing** — Changed from `cubic-bezier(0.22, 1, 0.36, 1)` (dual y=1.0 caused mid-turn plateau) to `cubic-bezier(0, 0, 0.58, 1)` (CSS ease-out, natural deceleration).
- **Reader toolbar** — Double-click on titlebar now toggles maximize/restore (standard desktop behavior).
- **Git ignore** — Explicit policy for generated Android project files, SDK files, build outputs.

### Fixed

- **TTS autoplay on word tap** — Removed the `.tts-word` click-to-play feature. Tapping any word no longer triggers `generate_speech` regardless of `ttsEnabled`.
- **TTS word doubling** — Removed `isContinuousMode` auto-play effect in ImmersionBar that raced with `handleTtsComplete`. Both called `generate_speech` for same text.
- **TTS continues after closing immersion bar** — `handleTtsComplete` now guards on `immersionMode`. Ref-based check prevents stale in-flight async calls.
- **TTS memory: audio buffers not freed on stop** — `desktop_audio::stop_audio()` changed from `player.stop()` (atomic flag, 1 chunk/5ms drain) to `player.clear()` (immediate queue drain + pause).
- **TTS memory: 3× IPC overhead per chunk** — Removed `audio_data` from `TtsChunk` IPC (48KB+ `Vec<f32>` serialized as JSON, never read by frontend). Added `duration_ms` on Rust side. Saves ~400KB per chunk.
- **TTS memory: stale closures in singleton** — `ImmersionPlayer.destroy()` now clears `this.callbacks`, preventing old React closures from being held indefinitely.
- **Immersion toggle causes page turn** — Removed `pb-16` padding transition on viewport container that resized the foliate paginator and triggered column recalculation.
- **3D page-flip animation broken CSS** — Restored missing closing brace on `#container` CSS rule (deleted when reverting the 3D flip). The unclosed rule merged `#container` with all subsequent selectors, causing broken layout that appeared as animation stutter.
- **Page-turn animation stutters mid-turn** — Settings sync (`applySettingsSync`) in `next()`/`prev()` called immediately after navigation, triggering renderer attribute changes (column count, flow) during the 0.3s CSS transition. Deferred via `setTimeout(350)` so it fires after the animation completes.
- **Broken column layout on multi-column desktop** — `next()`/`prev()` now call `applySettingsSync`/`Async` after navigation (deferred past transition) to ensure correct column count, inline-size, and flow mode.
- **Book stuck at "Loading..."** — Force new Blob reference in `loadBook` to trigger React re-render. Reset `loadedBookIdRef` on effect cleanup to prevent infinite loading.
- **TTS column layout misalignment** — Repeated layout sync and zoom application after navigation. Added chapter-boundary detection so re-renders only happen when needed.
- **Android: crash on Android 14** — `SystemForegroundService` missing `foregroundServiceType` in AndroidManifest. Crash when binding WorkManager notification.
- **Android: WorkManager JNI crash** — Fixed `Java_work_fundamentals_theorem_syncworker_SyncWorker_runBackgroundSync` native method naming.
- **Android: redundant companion object** — Merged duplicate `companion object` blocks in `SyncWorker.kt`.
- **Android: smart cast errors** — Fixed Kotlin smart cast on `networkCallback` in `NetworkCallback` registration/unregistration.
- **Android: WakeLock + notification permissions** — Added `WAKE_LOCK` and `POST_NOTIFICATIONS` permissions. Wrapped `acquireWakeLock` in try/catch.
- **Android: task removal kills sync** — Set `stopWithTask=false` and restart in `onTaskRemoved` to keep sync alive.
- **Android: notification importance** — Increased to `IMPORTANCE_LOW` for reliable display.
- **Sync: 503 race condition** — Prevents concurrent sync requests from causing HTTP 503 errors. Propagates RSS feed deletions as tombstones.
- **Sync: crashes on Android and desktop** — Eliminated multiple crash sources in sync orchestrator, crypto, and server.
- **RSS article reader back button** — Restored back navigation. Fixed stale article state hijacking book opens when switching between reader and feeds.
- **Rust compiler warnings** — All warnings eliminated for production builds.
- **3D page-flip shadow overlay** — Reverted `#flip-shadow` element, `perspective: 2000px` CSS, and Web Animations API 3-keyframe effect.

### Performance

- **Instant book opening** — Rust-native EPUB prefetch reads zip metadata in parallel with JS. Container.xml, OPF, nav, NCX, and ALL HTML section text are pre-decoded and cached. `loadText`/`getSize` calls skip `@zip.js/zip.js` entirely on the critical path. Book opening drops from ~1.5s to <50ms on desktop, <150ms on Android.
- **Eliminated barrel imports** — Every import now uses direct module paths instead of `src/core/index.ts`. Barrel re-exports prevented tree-shaking and bundled all stores/services together.
- **React.memo on heavy components** — Wrapped `BookCard`, `ReaderViewport`, `PDFJsEngine`, `Sidebar`, `BottomNav`, `AppTitlebar`.
- **Lazy-loaded heavy dependencies** — `soundtouchjs` (TTS), `pdfjs-dist`, `@mozilla/readability`, `fast-xml-parser`, `html-to-image` all use dynamic `import()`.
- **Zustand individual selectors** — All store consumers now use `useStore(s => s.x)` instead of destructuring `const { x } = useStore()`.
- **Layout reflow on same-section page turns** — Only triggers render when layout is genuinely broken (size === 0). Keybard navigation and page turns skip unnecessary columnization.

### Removed

- **Dead component** — Removed unused `ShareCard.tsx`.
- **Unused barrel files** — `article-reader/index.ts`, `components/index.ts`, `highlights/index.ts`, `progress/index.ts`.
- **Dead CSS classes** — `.epub-container`, `.epub-container iframe`, `.reader-screen`, `.theme-transition`, `.reader-container` from `index.css`.
- **Commented-out console.log** — 3 lines in `foliate-js-runtime/epub.js`.
- **Unused PDF.js vendor** — `foliate-js/vendor/pdfjs/` directory (~10.5MB, app uses `pdfjs-dist` npm package).
- **Vendored foliate-js** — Converted to git submodule pointing to `fundaments-work/foliate-js` fork.
  Fork stripped of `vendor/pdfjs/` (~10.5MB unused PDF.js build artifacts, app uses `pdfjs-dist` npm package).
  Nightly GitHub Action syncs upstream `johnfactotum/foliate-js` changes into the fork automatically.
  Clone with `git clone --recurse-submodules`.
- **TTS Anti-Bite Detachment regex** — Replaced by trailing `_` phonemizer workaround.

## [1.0.2] - 2026-07-01

### Added

- **Rust-native EPUB prefetch** — `prefetch_zip_metadata` Tauri command reads the epub zip in Rust (zip crate), returning pre-decoded text for container.xml, OPF, nav, NCX, encryption.xml, and ALL HTML/XHTML section files. Combined with the uncompressed-size map of every zip entry, JS loadText/getSize calls skip @zip.js/zip.js entirely on the critical path. Book opening drops from ~1.5s to <50ms on desktop and <150ms on Android.
- **CBZ/FBZ support** — Rust prefetch works for all zip-based formats (sizes map always returned; EPUB-specific paths gracefully degrade).
- **Smooth page-turn animation** — CSS `transition: transform 0.35s cubic-bezier(0.22, 1, 0.36, 1)` applied on single-page transforms. Jump navigation (goTo, scrollToAnchor) stays instant.
- **Loading grace period** — Spinner only appears if the book takes >200ms to open (rare with Rust prefetch).
- **Search bar clear button** — × button clears the query and returns to unsearched state.
- **Shelf membership in context menu** — Right-clicking a book in Library shows which shelves it belongs to, with one-click removal.
- **TTS pause/resume** — Play/Pause now suspends/resumes the Web Audio timeline without restarting synthesis (was restarting the entire pipeline).

### Changed

- **Immersion bar redesigned** — Full-width on mobile with `justify-center`, larger touch targets (play 40×40px, aux 32×32px), generous spacing (`gap-2`, `py-3`, `px-4`), safe-area coverage. All via `sm:` responsive prefixes; desktop stays compact.
- **Theme switching** — `getCSS` statically imported (no `await import()` on every switch), making the first theme toggle instant.
- **Brightness filter** — `CSS filter: brightness(%)` applied to the full-bleed reader container (`inset-0`) instead of a separate rectangle.
- **TTS speed** — Speed is now correctly applied at play start. Changing speed during playback triggers a restart with the new speed.
- **Toolbar buttons** — Click propagation stopped so headphone/other toolbar clicks don't trigger page navigation.
- **Loading state** — Spinner has a 200ms grace period to avoid flashing on fast opens.

### Fixed

- **Android: selection highlight on multi-column pages** — #container uses `overflow: clip` (makes scrollLeft/scrollTop inert) combined with `transform: translateX/Y()` for page positioning. The previous JS guards (checkPointerSelection, focusin, touchmove) blocked JS-level causes, but the OS-level auto-scroll of scrollLeft during native text selection was only beaten by this structural change.
- **Zoom persists across books** — Global `readerSettings.zoom` reset to 100% on each new book open. Zoom re-applied after every chapter change (`goTo`/`goToFraction`).
- **Immersion bar overlaying content** — Reader container gets `pb-16` when immersion bar is active, with `transition-[padding] 300ms` for smooth resize.
- **Android TTS crash** — `ImmersionPlayer.init()` now merges callbacks instead of wholesale replacing, preventing callback loss when multiple consumers call init.
- **TTS speed dependency** — `handlePlay` no longer had stale closure over speed; now correctly reads from store.
- **ReaderViewport empty init removed** — Removed `immersionPlayer.init()` call that was overwriting ImmersionBar's callbacks with empty ones, causing onStateChange to never fire and the UI to permanently stick at 'loading'.
- **Share notification feedback** — Added error toasts for preview generation failures in both highlights and stats share modals. Added "Popup was blocked" toast in ShareMenu when X share popup is blocked.
- **Rust clippy warning** — `map_or(false, ...)` → `is_some_and()` in `epub_parser.rs` (new Rust 1.96 lint).

### Performance

- **Rust EPUB parser** (`src-tauri/src/epub_parser.rs`): Opens zip once, reads container/OPF/nav/NCX/section text, and returns a full sizes map. Runs in parallel with JS zip.js getEntries. No new Rust dependencies (uses existing `zip` and `regex` crates).
- **In-flight loadText dedup**: Map-based deduplicator wraps loadText so concurrent calls for the same href share one zip.js inflate.
- **Static getCSS import**: `foliate/reader.ts` module preloaded at app startup, eliminating the dynamic import delay on every theme switch.

### Note

- **TTS on Android/mobile**: Audio synthesis runs via ONNX Runtime CPU inference, which is significantly slower on mobile hardware than desktop. On Android, each sentence takes ~5-10 seconds to produce first audio. This is a backend limitation — the Rust Kokoro TTS engine runs full neural model inference on CPU. Android native TextToSpeech API integration or Web Speech API fallback would be needed for instant TTS on mobile. Desktop TTS (macOS/Linux/Windows) has near-real-time performance after model warmup. Speed control on mobile uses `playbackRate` (pitch-preserved via Web Audio) instead of SoundTouch offline stretching (blocking on mobile).

### Added

- **CBR comic support** — RAR archives are now supported. Transparently converted to CBZ at import time via Rust `unrar-ng` decompression. OS file association registered for `.cbr`.
- RAR magic byte detection in buffer-based format detection.

### Fixed

- **TTS on Android** — Fixed silent playback in production builds by properly awaiting AudioContext.resume() before scheduling audio.
- **Auto-navigation during text selection** — `checkPointerSelection` disabled (upstream Foliate navigates to adjacent page when selection crosses column boundary, problematic on mobile).

### Changed

- **TTS speed control removed** — Non-functional. Speed button removed from ImmersionBar and Settings dropdown removed.
- **Focusin handler guarded** — Prevents scroll to page 1 during mobile text selection. Added body/documentElement exclusion.
- **README overhaul** — Complete rewrite with all features documented (highlight sharing, PDF annotations, backup/restore, achievements, FBZ/CBR, more). 7 screenshots added. Web demo badge. MIT vs AGPL FAQ.
- **CHANGELOG corrected** — TTS status reflects current restored state, not the historical removal.

## [1.0.0] - 2026-06-28

First stable release. Subsequent fixes and additions in 1.0.1.

### Added

- **Reading achievements** — Unlock badges (First Book, Bookworm, On Fire, Highlighter) as you read.
- **Reading goals** — Configurable daily reading goal (minutes) and yearly book goal.
- **Activity heatmap** — 12-week reading activity grid in Statistics.
- **Reading speed tracking** — Words-per-minute average reading speed.
- **Highlight share as image** — ShareStudio generates polished share-card images (highlight cards, reading stats). Export as PNG, copy to clipboard, or share via Web Share API / X (Twitter). Square (1080×1080) and Story (1080×1920) formats with multiple visual themes.
- **Backup & restore** — Full backup bundle (books, annotations, dictionaries, vocabulary, RSS, settings, sync state) exportable as a single JSON file. Clear all application data option.
- **Onboarding flow** — First-run step-by-step walkthrough covering library, reader, annotations, and sync.
- **Open With file association** — Desktop users can open ebook files directly from their file manager ("Open With Theorem").
- **Android content URI support** — Full pipeline for materializing and reading files from Android content:// URIs.
- **FBZ / fb2.zip import** — Compressed FictionBook format support.
- **Dictionary download from repository** — Browse and download remote StarDict dictionaries with progress tracking.

### Fixed

- **TTS on Android** — Fixed silent playback in production builds by properly awaiting AudioContext.resume() before scheduling audio. Previously the Web Audio context stayed suspended and audio was silently dropped.
- **TTS speed control removed** — Playback speed control was non-functional (SoundTouch blocked on mobile, playbackRate shifted pitch without preservation). The UI controls have been removed to avoid confusion.
- **EPUB reader timeout regression** — Some books were stuck at "Loading book..." indefinitely. Added timeout and fallback safeguards.
- **Mobile reader back button** — Correctly exits to library instead of navigating elsewhere.
- **Redundant navigation** — Prevented duplicate navigation actions during routing.
- **Sync race conditions** — Resolved overlapping library updates during rapid data syncs.
- **Sync security** — Addressed tombstone propagation and encryption edge cases.
- **Storage timeout** — Increased read timeout for large books.
- **Text truncation on mobile** — Fixed reader title wrapping on small screens.

### Changed

- **TTS system overhauled** — Complete rewrite of the Kokoro neural TTS pipeline: streaming parallel synthesis, Web Audio API gapless playback, per-word highlighting, voice switching, next-page preloading. Replaced Rust `tts-rs` ONNX bindings with `kokoro-en` (pure Rust phonemizer via misaki-lean, no espeak-ng subprocess needed).
- **LAN sync re-architected** — Switched from blocking synchronous file payloads to async encrypted stream chunks. Reduced OOM risk on Android. Eliminated "Double JSON" serialization overhead.
- **Import system rewritten** — Concurrency-controlled batch import with SHA-256 content hash deduplication. Magic byte format detection. Filename metadata extraction.
- **Settings schema migrated** — Versioned Zustand migrations for all persisted stores (TTS, vault, sync, reading progress).
- **Cross-platform build pipeline** — GitHub Actions CI/CD produces Linux (.deb, .AppImage), macOS (Intel + Apple Silicon .dmg), Windows (.msi, .exe), and Android (.apk) from a single codebase.

### Removed

- Playwright e2e tests and related devDependencies (replaced by expanded Vitest coverage).

### Known Limitations

- iOS is not currently supported (Tauri does not target iOS)
- User is responsible for data backups (export bundle recommended for migration)
- No Cross-device network sync beyond local LAN

---

## [1.0.0-beta.5] - 2026-03-27

### Changed

- Overhauled LAN Sync performance — blocking synchronous file payloads → async encrypted stream chunks, reducing OOM on Android
- Re-architected data serialization — eliminated "Double JSON" stringification lags

### Fixed

- Sync race conditions during rapid data pushes
- SQLite-to-disk blocking timeout on tokio thread

## [1.0.0-beta.4] - 2026-03-24

### Fixed

- Reader title truncation on mobile
- Feeds page overlap with sync button
- Added spinning animation to sync button for active state feedback

## [1.0.0-beta.3] - 2026-03-23

### Added

- OS file association support ("Open With") via Tauri events
- Import failure alerts in library

### Fixed

- Storage read timeout for large books
- Mobile reader back button routing
- Redundant navigation prevention

## [1.0.0-beta.2] - 2026-03-09

### Added

- Encrypted LAN device sync with QR pairing
- Linux packaging scripts

### Fixed

- Sync security and tombstone propagation
- Linux local install fallback

## [1.0.0-beta.1] - 2026-02-27

### Added

- **Reader Engine** — EPUB, MOBI, AZW/AZW3, FB2, CBZ, PDF support. Foliate-based reflowable rendering. PDF.js with annotation support. RSS feed reader.
- **Library Management** — Import from local files, folder scanning, shelves/collections, favorites, ratings, tags, sorting, search.
- **Annotations** — Color-coded highlights (6 colors), notes, bookmarks, annotation panel. PDF: highlights, freehand drawing, text notes. Overlayer: highlight, underline, strikethrough, squiggly.
- **Vocabulary** — Built-in dictionary, StarDict support, vocabulary review.
- **Markdown Export** — Obsidian/Logseq vault sync, per-book pages, vocabulary export, customizable naming.
- **Neural TTS** — Kokoro ONNX engine, 6 voices, streaming playback, per-word highlighting.
- **Reading Statistics** — Daily activity, reading time, streaks, reading speed, heatmap.
- **Search** — Full-text in-book search, library search, RSS article search.
- **Cross-Platform** — Desktop (Linux, macOS, Windows) + Android + Web fallback.
- **Theming** — Light/dark/sepia reader themes. Custom fonts, margins, spacing, alignment, hyphenation.
- **Multi-format support** — EPUB, MOBI, AZW, AZW3, FB2, CBZ, CBR, PDF, TXT, RSS articles.
