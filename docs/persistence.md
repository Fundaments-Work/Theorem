# Persistence

## Why Two Storage Layers

Zustand's `persist` middleware is great for small structured state (UI preferences, book metadata). It automatically serializes/deserializes on app open/close, handles migrations, and integrates with React's reactivity.

But it's terrible for large binary data. Serializing a 100MB book file into JSON every time state changes would be catastrophic. And foliate-js position snapshots (the `locations` field) can reach 50-100MB across opened books.

So: **Zustand for structured metadata, SQLite for blobs.**

## SQLite Schema

File: `~/.local/share/work.fundamentals.theorem/theorem.db`

### Table: `books`
Book registration stub. The `data` BLOB is written empty (`X''`); the actual book file lives only in `book-cache/{id}.book`. Legacy full BLOBs are reclaimed on startup.

### Table: `covers`
Cover images stored as raw bytes (`data` BLOB) and validated image MIME type (`mime`), served directly via `theorem-cover://`. Legacy `data_url` strings are migrated into binary `data`/`mime` rows during background maintenance.

### Table: `kv_store`
String key-value store. Used by:
- **Zustand persist adapter** (`persist-storage.ts`) — serializes all 6 persisted stores as JSON blobs (`useImportStore` is transient and recovered via `native-import-job:v1`)
- **StarDict/MDict manifests** — stores dictionary metadata (`theorem-stardict:{id}:manifest`)
- **Sync provisioning flag** — tracks whether the device has been provisioned to iroh-docs

### Table: `blob_store`
Binary key-value store. Used by:
- **Book locations** — foliate-js position snapshots (`locations:{bookId}`)

> Dictionary binaries used to live here under `theorem-stardict:{id}:*`; they are now read from disk and the legacy BLOBs are reclaimed on startup.

### Table: `materialized_books`
Tracks which books have been materialized to the `book-cache/` directory. The `source_updated_at` column allows invalidation when the source book data changes.

### Table: `book_metadata`
Per-book JSON metadata snapshot. Written with the full serialized `Book` on metadata edits and sync; read by the Rust CLI.

### Table: `book_annotations`
Per-book annotation records. Each row is one annotation. The `annotation_json` column stores the full annotation object. Indexed by `book_id` for fast per-book queries.

### Table: `books_fts`
FTS5 virtual table for full-text search across book titles and authors. Updated on import and re-indexed on batch operations. FTS5 cannot index the `id` column, so `WHERE id = ?` reads the whole table; each row therefore has a rowid derived from its book id (`fts_rowid` in `database/books.rs`) and is replaced or deleted by that. `reconcile_books_fts` moves rows from older versions to their rowid at the next start.

## Connection Management

A single r2d2 connection pool (max 4 connections on desktop, 2 on Android) manages all SQLite access:

**PRAGMAs applied on every connection acquisition:**
- `busy_timeout = 5000` — Wait up to 5 seconds for locked tables
- `cache_size = -8000` — 8MB page cache
- `mmap_size = 268435456` — 256MB memory-mapped I/O
- `temp_store = MEMORY` — Temp tables in memory
- `journal_size_limit = 67108864` — WAL file capped at 64MB

**Schema-level PRAGMAs (set once at migration):**
- `journal_mode = WAL` — Write-Ahead Logging for concurrent read/write
- `synchronous = NORMAL` — Durability with WAL, good balance
- `foreign_keys = ON`

All connections go through `with_connection(app, |conn| operation(conn))` which acquires a connection from the pool and handles errors. No raw `Connection::open()` calls in hot paths. Frontend SQLite calls (`src/core/lib/sqlite-storage.ts`) run concurrently over Tauri IPC into `offload_commands.rs` blocking workers backed by WAL + `r2d2`: **only** `kv_store` key writes/reads preserve FIFO ordering per key slot in Rust (`KvSlotGuard`), so library window queries (`sqliteQueryBooksWindow`), searches, and annotation reads never queue behind KV writes (replacing the former JS `invokeSqliteInOrder` chain).

**Code layout.** `database.rs` holds the pool, the PRAGMAs, `with_connection` and `DataStore`; `database/` has one module per domain (`schema`, `books`, `covers`, `kv`, `annotations`, `sync_merge`, `sync_app_state`, `sync_conflicts`, `rss`, `reading`, `vocabulary`, `storage`, `legacy`, `files`), all re-exported as `crate::database::*`.

**Errors.** `with_connection` returns `crate::error::AppError`, classifying SQLite failures by result code: `Busy` (busy or locked), `Corrupt` (malformed or not a database), `Constraint`, `Io` (cannot open, I/O failure, disk full, read-only, permission denied), `NotFound` (including no rows), `InvalidInput` (bad parameters, too big), else `Internal`. The text sent to the app is unchanged ("SQLite operation failed: …"); the interface reads the kind with `errorKind()` (`src/core/lib/error-kind.ts`) to show a hint for a busy or damaged library. See "Errors" in AGENTS.md.

## Backups, Snapshots and Startup Safety

`src-tauri/src/db_backup.rs` owns everything that copies the database. It opens connections of its own only where SQLite's online backup API needs them (a destination it can write, a snapshot file); reading the live database for a backup still goes through `with_connection`.

### Startup guard

`setup()` (`setup.rs`) calls `db_backup::run_startup_guard` instead of calling `run_schema_migrations` directly:

1. If a check is due — the app version changed since the last check (the only time migrations have work to do), the last check is 24 h old, or the clock moved backwards — run `PRAGMA quick_check`.
2. If it passes, copy the database with the backup API to `db-snapshots/theorem-<unix-seconds>-v<version>.db` (a single file in rollback-journal mode) and keep only the two newest. A damaged database never replaces a good snapshot. When the version changed, the copy is made here, before migrations: it is their rollback point. On a same-version daily check there is nothing to migrate, so the copy is left to the background maintenance (`snapshot_deferred` on the health, taken by `run_deferred_snapshot` as the maintenance thread's first step), and the check is recorded in `db-health.json` only once the copy exists; a start that ends sooner checks again next time.
3. Run the startup migrations. A damaged database is not migrated, and the deferred maintenance below never runs on it.
4. The outcome is kept as the database health: `ok`, `corrupt` or `migration_failed`, with the message and the snapshots on offer. `db-health.json` records when the last check passed and for which version.

`main.tsx` asks `db_health_status` before rendering. When the database needs attention it renders the recovery screen instead of the app, and store writes are suspended so nothing is written over the damaged file. The screen offers each snapshot, a backup file, or "continue anyway" (`db_health_dismiss`, then a reload).

**Why not every start.** `quick_check` reads every page, so its cost grows with the database. Measured on a synthetic library (covers, metadata, annotations, RSS bodies, FTS) with a warm page cache: 56 MB took 24 ms to check and 72 ms to snapshot; 566 MB took 210 ms and 635 ms. A cold cache or a phone's flash is slower. Once a day plus every update keeps the cost off almost every start while still checking before each migration. Detecting an unclean shutdown was rejected as the trigger: Android ends the process without a clean exit almost every time, so it would mean checking on every start there. A database that breaks between checks still surfaces: SQLite errors from migrations that mention corruption are reported as `corrupt`.

Disk cost: two snapshots, each about the size of the database (covers are stored in it).

Settings → Data & Storage can delete a selected automatic copy after showing
its date, version and size in a confirmation. `db_delete_snapshot` validates
the snapshot name and regular file type, removes that file on a worker, and
refreshes the recovery list. It never opens or replaces the live database.
Exported `.theorem-backup` archives remain under the user's file manager.

### Deferred maintenance (`db_maintenance.rs`)

`setup()` runs before the window can paint (on Android, inside the activity's start). Since 1.6.0 it runs only the startup guard above with `database::run_startup_migrations`: the schema, the versioned one-shot migrations (v1.5.3, v1.5.4, v1.5.9) and the RSS time-unit repair, which the interface reads at startup. When the guard reports `ok`, `db_maintenance::spawn_startup_maintenance` starts a thread that, two seconds later, runs on pooled connections:

1. covers still stored as data URLs → bytes + MIME (64 rows per transaction; a row is converted only if it still holds the URL that was read);
2. legacy `books.data` BLOBs → `book-cache/{id}.book` (written aside and linked into place, never over a file the app wrote meanwhile);
3. legacy StarDict BLOBs in `blob_store` → `dictionaries/{id}/` (each file renamed into place, `dict.ifo` last, so a lookup never sees half a dictionary). Before 1.6.0 this step read a `value` column `blob_store` does not have, and always failed;
4. the `syncedWithoutFile` heal (compare-and-set on the metadata JSON it read); healed books are sent to the interface as `library-books-healed`, which clears the flag on the books the library already loaded (`src/core/lib/healed-books.ts`);
5. legacy directory clean-up;
6. `reconcile_books_fts`, in one `IMMEDIATE` transaction so its read of the library cannot go stale before it writes.

Every step is logged and skipped on failure (it runs again next start); nothing here can mark the database unhealthy. Until a step has run, readers cope with the old form: the cover protocol decodes data URLs, book reads fall back to the BLOB, a lookup simply misses a dictionary not yet on disk.

**VACUUM.** Reclaimed BLOBs leave free pages. `VACUUM` rewrites the whole file and blocks every writer while it runs (3–4 s on the 406 MB library below), so it is never run while the app may be writing: the reclaim sets `maintenance:vacuum_pending` in `kv_store` (never synced), and the thread runs `VACUUM` only after neither `theorem.db` nor its WAL has been written for 20 s, giving up after 15 minutes and trying again next start. The CLI and restore have no window and still run everything inline, `VACUUM` included (`run_schema_migrations`).

**Measured** (`cargo test --lib db_maintenance::bench -- --ignored --nocapture`, crate and SQLite at opt-level 3, NVMe): 20,000 books with 12 kB covers as data URLs, 200 legacy 200 kB book BLOBs, a StarDict dictionary in `blob_store`, 2,000 books flagged `syncedWithoutFile`, 50,000 annotations, 2,000 RSS articles in the legacy blob; 406 MB. Database work in `setup()`:

| Start | Before (cold / warm cache) | After (cold / warm) |
|---|---|---|
| First start after upgrading (check + snapshot due, everything to migrate) | 9,618 / 10,269 ms | 2,885 / 1,253 ms |
| New version, nothing to migrate (check + snapshot due) | 4,331 / 932 ms | 4,013 / 1,314 ms |
| Everyday start (no check due) | 386 / 127 ms | 4.4 / 1.1 ms |

Since the daily snapshot moved off the path, a same-version daily check costs only `quick_check` before the window (same benchmark, rerun with the "daily check, same version" row; debug build): 4,053 → 3,150 ms cold and 1,078 → 321 ms warm, with the snapshot (834 / 861 ms) taken by the maintenance thread instead. On a version change the snapshot stays before migrations.

The background pass took 9–10 s on the upgrade start (mostly the cover conversion) and the deferred `VACUUM` 3.6–4.0 s. What remains on the path when a check is due is the guard itself: `quick_check` (~160 ms here) and above all the snapshot (0.7 s warm, up to ~3 s cold for 406 MB).

### Backup archive (`.theorem-backup`)

A zip written entry by entry to `<target>.partial`, then renamed. Nothing larger than a copy buffer is held in memory.

| Entry | Content |
|-------|---------|
| `manifest.json` (first) | `format`, `formatVersion`, `appVersion`, `createdAt`, `platform`, `schema` (tables, `user_version`), `counts` (books, annotations, vocabulary, feeds, articles, sessions, book/audiobook/dictionary files, missing book files), `includesDictionaries`, `totalBytes` |
| `theorem.db` | Backup-API snapshot with the device identity stripped, then `VACUUM`ed (deflated) |
| `book-cache/<id>.book` | One per book in `book_metadata`/`books` whose file is on this device (stored, not recompressed) |
| `audiobooks/...` | Generated companion audiobooks |
| `dictionaries/...` | Only when the user asks for them |

**Never included**: `iroh-key`, `sync-identity.json`, `sync-paired-devices.json`, `iroh-docs/`, `iroh-blobs/`, models, caches. Inside the database, the settings' `deviceSync` (device id, name, paired devices and their sync doc tickets) is emptied, OPDS catalogs lose their `auth`, and `theorem_sync_provisioned` is deleted. The snapshot is `VACUUM`ed afterwards because free pages copied from the live file can still hold older copies of those values.

Attached audiobooks that live outside the app folder (`audioTrack` pointing at the user's own files) are not copied.

### Restore

1. Validate the manifest (format, format version, not made by a newer Theorem).
2. Extract `theorem.db` to `restore-staging/`, run `quick_check`, require the Theorem tables, and compare book and annotation counts with the manifest.
3. Extract staged files whose names map to `book-cache/<safe-name>.book`, `audiobooks/...` or `dictionaries/...` into `restore-staging/` (anything else, `..` components, absolute paths and drive letters are skipped). The book file count must match the manifest.
4. Keep the current database as `theorem.db.pre-restore` (backup API checkpointed before snapshot, or a raw copy when too damaged to read).
5. Copy this device's own `deviceSync` and catalog credentials into the incoming database, and drop its provisioned flag so the restored library is pushed to the sync document again. The Cloud Sync account is kept too, but its cursor starts at 0 and its upload markers are cleared: the restored library lacks whatever was pulled after the backup.
6. Replace the live database **first** (`replace_live_database` via backup API so pool connections stay valid and see the new data without restarting, falling back to disk replacement only if no pool has opened the file yet).
7. Install staged media files into `book-cache/`, `audiobooks/`, and `dictionaries/` only **after** the database replacement succeeds (`apply_restored_dir`), preventing partial restores from leaving unreferenced files.
8. Run migrations (for an older backup) and reload the webview.

Before restoring, the frontend flushes pending store writes, then suspends persistence and clears `theorem-unload:` snapshots so nothing from the old library is written over the restored one.

## Zustand Store Persistence

Each store defines:
- `version` — Bump on schema change, triggers `migrate` callback
- `partialize` — Strips non-serializable or redundant fields (e.g., `locations`, file paths, `data:` cover URLs, computed caches)
- `migrate` — Version migration functions (e.g., `0to1`, `1to2`)
- `onRehydrateStorage` — Post-rehydration behavior

The persist adapter (`src/core/lib/persist-storage.ts`) wraps Tauri's SQLite KV store on desktop and mobile. The browser build stores in IndexedDB (database `theorem-persist`, store `kv`, via `idb-keyval`): localStorage's ~5 MB quota cannot hold a real library. A value still in localStorage from older builds is moved to IndexedDB on first read, and localStorage is only used for the last-chance unload snapshot (`theorem-unload:<name>`) and in browsers without IndexedDB. A write that fails is logged and reported through `onPersistWriteFailure`, which the app shows as a toast.

## Data Flow: What Goes Where

| Data | Storage | Why |
|------|---------|-----|
| Book metadata (title, author, progress) | Zustand `libraryStore` | Needs reactivity for library UI |
| Companion audiobook (`audioTrack`: file path, position, speed, chapters) | Zustand `libraryStore` (optional `Book` field) | Synced with the book record; generated audiobooks live at `app_data_dir()/audiobooks/<id>.ogg` |
| Book binary | filesystem `book-cache/{id}.book` (the `books.data` BLOB is a stub) | Binary, not reactive |
| Book cover | SQLite `covers` (`data` BLOB + validated `mime`, served via `theorem-cover://`) | Binary, not reactive |
| Foliate locations | SQLite `blob_store` | Too large for Zustand |
| Annotations | SQLite `book_annotations` (per-book) + Zustand `libraryStore.annotations` (global index) | Per-book for fast queries, global for sync |
| Settings | Zustand `settingsStore` | Small, reactive |
| Reading stats | Zustand `settingsStore` | Small, reactive |
| Vocabulary terms | Zustand `vocabularyStore` | Moderate, reactive |
| RSS feeds & articles | Zustand `rssStore` | Moderate, reactive |
| Dictionary files | filesystem `dictionaries/{id}/` (manifest in `kv_store`) | Binary |
| Sync pairs | filesystem `sync-paired-devices.json` | Small, not reactive |
| Sync data | iroh-docs CRDT doc | Managed by iroh |
