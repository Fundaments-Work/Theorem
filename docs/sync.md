# P2P Device Sync

Theorem syncs books, annotations, settings, vocabulary and RSS data directly between your own devices, with no server. This document describes how it works and what protects it.

## Why iroh

- **iroh** gives every device a long-lived Ed25519 identity (its *node ID*) and QUIC connections that prove it: a connection can only come from the device holding that node's private key. Addresses (LAN, relay) are only hints for reaching a node; they never establish identity.
- **iroh-docs** is the CRDT document store: both sides write concurrently and converge.
- **iroh-gossip** spreads live changes and presence (`NeighborUp` / `NeighborDown`) between paired devices.
- **iroh-blobs** carries doc entry content. Book files use our own protocol (`theorem-file/v1`), downloaded on demand.
- **iroh-mdns-address-lookup** finds paired devices on the same LAN.

Sync is always compiled in (no feature gate).

### Local networks and laptop hotspots

Already-paired devices can sync over a laptop-hosted IPv4 hotspot without
internet access. Discovery must send and receive multicast on the hotspot
interface even when that interface is not the default route, or appears after
Theorem starts. A saved IP address from another network is only a hint.

`iroh-mdns-address-lookup` 0.6.1 updates its advertised IP records on endpoint
publications, but its `Discoverer::new_interactive` uses the default multicast
interface and does not update interface membership with those records.
`swarm-discovery` 0.6.3 provides `DropGuard::add_interface_v4` and
`remove_interface_v4`: these join/leave the main receive socket's multicast
group and add/remove sockets whose outgoing multicast is pinned to each IPv4
interface. The Cargo patch at `src-tauri/vendor/iroh-mdns-address-lookup/`
calls those APIs when the published IPv4 address set changes. Non-local public
NAT candidates are ignored by swarm-discovery when their interface bind fails.
IPv6 retains upstream's default-interface behavior. See the vendored
`THEOREM.md` for provenance and upgrade instructions.

The Linux scenario
`paired_devices_sync_on_a_non_default_interface_without_internet` verifies
multicast delivery specifically on loopback with `IP_MULTICAST_ALL=0`, then
exchanges data between already-paired real nodes using a discovered address;
relays and internet address lookup are absent. Two ordinary local discovery
instances alone would not reproduce the interface bug: they can discover one
another through the machine's default interface. This is an automated network
regression test; a physical laptop hotspot and phone still need manual testing.

## Security model

The design follows KDE Connect and Syncthing (identity = public key, explicit approval, pinning) rather than LocalSend, whose address-based device trust allowed impersonation (CVE-2025-54792).

| Threat | Protection |
|---|---|
| A stranger on the same network connects | Every connection, incoming **and outgoing**, on every protocol (docs, blobs, gossip, book files) is closed right after the handshake unless the other node is paired: an iroh endpoint hook, `PeerGate` (`src-tauri/src/sync_access.rs`). The pairing protocol is the only exception, and it demands a secret. |
| Someone pairs without permission | Pairing needs the one-time secret in the QR code (256 bits, valid 10 minutes, single use, burned after 5 wrong guesses, replaced by a new QR code, withdrawn when the QR dialog closes). The device showing the QR code then asks the user to **approve**; both screens show the same 6-digit code, derived from both node IDs and the secret, so a photographed QR code or a device in the middle shows different digits. |
| A device lies about who it is | The paired identity is the connection's verified node ID, never a field of the request. |
| Memory exhaustion by a pairing message | Messages are capped at 64 KiB (checked before allocating) and time out. |
| A peer asks for a file that is not a book | A request names a book ID (`[A-Za-z0-9._-]`, no `..`, ≤128 chars), never a path. Only files in `book-cache/`, or outside the app's data folder with a book extension, are served, after resolving symlinks. The database, the sync key and settings are never sent. |
| A paired device plants data | Incoming books lose device-local fields (`filePath`, `storagePath`, `audioTrack.filePath`, `syncedWithoutFile`, `sourceFolders`; a cover only as an inline `data:image/`); book IDs that are not plain IDs are skipped (offline duplicate imports deduplicate by `contentHash` / `blobHash`); only the synced keys (`settings`, `reading_stats`, `collections`, `rss_feeds`, `collection:*`, `cover:*`) reach `kv_store`; downloads go to `book-cache/{id}.book`, a path Rust derives itself, capped at 4 GiB. |
| A device is lost or retired | Unpairing first tells the other device (`?unpaired` over the book protocol, 4 s at most), which then forgets this one too. It removes the device from the allowlist and revokes any pairing-time permission, then restarts the sync engine, which closes connections already open to it (the gate only checks new ones). The doc shared with it is recorded in `sync-docs-to-drop.json` and deleted as the engine starts, before anything opens it. Each pairing has its own doc, so a removed device never had the docs shared with other devices. A removed device that was offline learns it on its next attempt: it is refused (close code 403), says "The other device has removed this device" and forgets that device (`sync-peer-removed`). The refusal comes over a connection authenticated as that device, so no one else can make a device forget its pairing. |
| The sync key leaks to other local users | `iroh-key` is written `0600` (existing keys are tightened at start), and a key that fails to read is never silently replaced (that would unpair every device). |

Tests: `sync_access.rs` (IDs, paths, symlinks, secrets, allowlist, and two endpoints over loopback proving the gate on the wire), `iroh_sync.rs` `pairing_tests` (the full pairing exchange with the user's answer scripted: accept, decline, wrong/expired secrets, spoofed identity, oversized frames), `database/sync_merge.rs` (planted paths, bad IDs, kv keys).

Sync scenarios (`src-tauri/src/sync_scenarios.rs`) run real iroh nodes, each with its own data folder, over loopback: three devices A–B–C (A and C not paired) with edits, conflicts, deletions while a device is off, expired deletion records, a deletion met by a device still holding the older entry (whichever starts the exchange), a copy passed on through the middle device, and unpairing; highlights of one book edited on two devices at once, deleted on one and edited on another, deleted while a device is off for months, and taken with their book; a device on an older version (one entry per annotation) paired with this one, and three devices moving to per-book entries one after another; an exchange cut off midway; pairing and sync through a local relay with no direct addresses; and, ignored by default, a 5,000-book / 50,000-highlight library (`cargo test --release --lib scenarios::a_large_library -- --ignored --nocapture`). The app's TypeScript layer (provisioning, merging, deletion records) is modelled there after the rules below; a device can also run as a version before protocol 3.

## Pairing

```
Device A (shows QR)                      Device B (scans)
  generate_pairing_qr()
    opens a pairing session (secret S)
    waits ≤3 s for the relay
    QR v2: nodeId, deviceId, name,
           dialable addrs, relay URL, S
                       ── scan / paste ──►  submit_pairing_code()
                                              rejects QR v1 ("update Theorem")
                                              lets A connect back for 2 min
                       ◄── theorem-sync/v1 ── connect to A's node ID (TLS proves it)
                                              pairing-progress {step:"confirm", code}
  redeem S (single use)                       shows the 6-digit code
  pairing-confirm-request
    {requestId, deviceName, code}
  user taps Accept ──► respond_pairing_request(requestId, true)
  saves B (node ID from the connection),
  creates the shared doc, returns a
  write ticket  ──────────────────────────►  saves A, imports the doc
```

Both sides also exchange their sync protocol (`SYNC_PROTOCOL`, currently 6). Declining, closing the dialog or waiting 90 s refuses. The approval is asked once per pairing; afterwards the device is recognised by its key on every connection. Only Device Sync shows a QR code, and leaving the page or closing the code withdraws its secret, so a request cannot arrive where the prompt would not be seen. `close_pairing_qr` withdraws the secret when the QR dialog closes. Paired devices are stored in `sync-paired-devices.json` keyed by `device_id`; every change goes through `SyncTransportState::persist_paired`, which also updates the allowlist. A file that cannot be parsed is kept as `sync-paired-devices.json.corrupt` instead of being overwritten.

## Sync lifecycle

### 1. Start (`iroh_start`)

Binds the endpoint (with `PeerGate`), starts the accept loop: blobs store, gossip, docs engine, then the router for blobs, gossip, docs, pairing and book files. For each paired device it opens (or re-imports from the stored ticket) the shared doc, subscribes to its events and starts live sync. Opening a store that is briefly locked by an engine still shutting down is retried before it is treated as corrupt. `iroh_start` only restarts an engine that gave up; one that is merely slow (a phone waking the app) is left alone.

### 2. Provision (`provisionToIrohDocs`)

Writes local state into the docs, one entry per item: `book:{id}` (without file paths), `cover:{id}` (covers too large to inline), `collection:{id}`, `vocab:{id}`, `rss_feed:{id}`, `rss_article:{id}`, `tomb:{entityType}:{entityId}` (deletion records), plus `settings` and `reading_stats`; annotations as one entry per book (below). Only entries that changed since the last provisioning are sent (`_provisionedValues`, short hashes), in batches of 400 (`docs_set_entries`), a book's annotations kept in one batch. Rust skips an entry equal to the one this device already wrote under that key: rewriting it would date it now, as if just edited, which is how a device used to bring back items deleted while it was away.

**Annotations, one entry per book** (sync protocol 3, `src-tauri/src/sync_annotations.rs`). The app still sends `anno:{bookId}:{annotationId}` (`global` for no book); Rust puts each into this device's entry for that book, `annos:{bookId}:`, which holds the book's annotations by ID, as the app wrote them, and a deletion marker (ID and time, ms) for each one this device deleted: `{"annotations":{…},"deleted":{"a2":1761400000000}}`. A book's entry is rewritten only when one of its annotations changed. 50,000 highlights in 5,000 books are 5,000 entries instead of 50,000, and storing entries is what makes a large first exchange slow (see Measured). The key ends in `:` because iroh-docs keys are paths: writing a key removes the same device's older entries under it, so `annos:b1` would wipe `annos:b12` (the book part never contains `:`).

Reading combines **per annotation** every device's book entry and every per-annotation entry (from older versions, or left from before), by the record's own stamps (`updatedAt`, then `createdAt`; a marker's time; for an emptied per-annotation entry, when it was emptied; when it was written only if a record has none). The newer change wins; on a tie a deletion wins. So an annotation missing from one device's entry is not deleted, and edits to different highlights of one book on two devices both survive. The app receives the result as before, `anno:` entries and `deleted` keys, and merges it with its own rules (newer `updatedAt`, `baseUpdatedAt` conflicts in the native merge). A changed book entry delivers only the annotations it holds.

Devices on protocol 2 read only `anno:` entries: to their docs this device also writes those, alongside the book entries. Where both sides read book entries, no `anno:` entry is written any more, and those already in the doc stay: removing them is not safe (an emptied entry reads as a deletion, and a prefix deletion does not hold, see Deletions). They never win wrongly, because this device's book entry always holds its newer change and the merge goes by stamps, not by kind of entry. On start each device copies its own emptied `anno:` entries into its book entries as markers of the same time (`fold_single_deletions`), so those deletions hold even if an empty entry is lost. A new pairing gets a new doc, with book entries only.

Edits between rounds go through the store→docs bridge (`subscribeZustandToIrohDocs`) with the same keys. Entities just received from a peer are not written back.

Older versions read only whole-list entries (`annotations`, `collections`, `vocabulary`, `rss_feeds`, `rss_articles`, `deletion_tombstones`). They are still written while a paired device runs one (protocol below 2, or never reported), and Rust sends them only to that device's doc. Once a device reports protocol 2, this device deletes its own list entries from the doc they share. Versions on protocol 2 ignore the `annos:` entries.

Provisioning also removes this device's doc entries for deleted items and its expired deletion records (`docs_purge_entities`, `docs_retain_own_entries`; see Deletions).

### 3. A sync round (`runDeviceSync`)

1. Provision.
2. `docs_sync_now(peer)` first probes the peer over the book protocol (`probe_peer`): a hello (`?hello {"name","protocol"}`, never a book ID) answered with the peer's own (`HELLO {...}`). An answer means reachable and still paired, and both devices save the other's current name and protocol, so a rename shows on the other device by the next round. Close code 403 means it removed this device (forgotten here too); no answer within 6 s, connecting included, means offline. Only then is the peer queued for reconciliation. The probe exists because iroh-docs checks the connection teardown before the sync result, so a refused sync and a completed one both end with "Failed to close connection"; after the probe, a teardown-only error counts as synced.
3. Wait for **that peer's** `docs-sync-finished` (filtered by its node ID). `synced: false`, or nothing within 30 s, means the peer was not reached: the round returns `success: false` ("Peer offline") and the data stays dirty for the next round. The 30 s count from the last sign that the exchange is still going: entries arriving from that peer (`docs-sync-activity`, the receiving side) or, when the 30 s are up, the peer still answering a probe (the sending side sees no entries); 20 minutes at most, and 10 minutes when the peer only answers probes without any entry arriving (iroh-docs reports nothing, and starts no second exchange, while it believes one is running; the message then asks to restart both apps). The status line names the step, counts the entries received and says how long it has been waiting. A large library's first exchange takes minutes (see Measured). `lastSyncAt` is recorded only for a finished exchange. When both devices ask for an exchange at the same moment (as when they meet), iroh-docs lets the request of the device with the smaller node ID through and turns the other away; that one ends as "Failed to close connection" too, so the device whose request was turned away may read before the exchange carrying the entries is over. Nothing is lost: what arrives after the read is delivered live (below). The scenarios therefore count an exchange as done when each end holds what the other held when it began, not when the first "finished" event arrives.
4. Hydrate: `docs_get_changed_entries` returns only keys whose content (the hashes of every device's copy, deletions included) changed since the last read the app acknowledged, and in `deleted` the items whose newest entry is a deletion (see Deletions). Content, not timestamps, so a device with a wrong clock is never skipped. Every device's entry of a key is read, not only the one written last (see Merge). An entry whose content has not arrived is left out and read again next time; the read waits for such content once (150 ms), never per entry, and fetches it from the paired devices (3 s at most): iroh-docs asks for an entry's content only when the entry arrives, so content lost to an exchange cut off midway was otherwise never asked for again. The read is acknowledged (`docs_ack_entries`) only after the merge was persisted; otherwise it comes again. The first read after start, and one every 30 minutes, is full.
5. Merge (below).

Rounds never overlap: a second caller waits for the running round (and shares its result for the same peer). Cancelling is a generation counter, so a cancel with nothing running (unpairing) cannot block the next round or download. `cancelRunningSync` also ends the running round's waits at once, skips the devices and the cloud round queued after it, and stops a native cloud round (`cloud_sync_cancel`, carrying the round id so a cancel arriving before the native wait starts still stops that round and not a later one). A device round checks cancellation before starting `docs_sync_now`, so a cancel during listener setup never begins an exchange. An exchange the engine already started finishes in the background and its entries are delivered live. A provisioning left behind by a cancel finishes before the next one starts.

### 4. Merge

With several paired devices, each key's copies are combined in Rust (annotations per annotation, see Provision): records (`annotation:`, `collection:`, `cover:`, `rss_article:`, `rss_feed:`, `tomb:`, `vocab:`) take whole the copy with the newest change by the record's own stamps (`metadataUpdatedAt`, `updatedAt`, `lastReadAt`, `deletedAt`, `addedAt`, `createdAt`), by when it was written only when those tie or are missing. When it was written misleads: a device passing on an item it received (the middle one of three) writes its copy at its next provisioning, possibly after another device's newer edit it has not read yet; objects merge field by field with newer copies winning; lists (from older devices) are concatenated for the app to deduplicate. The app folds `tomb:`, `rss_feed:` and `vocab:` entries into the lists its merge works on.

`sqlite_merge_sync_entries` then writes SQLite **in one transaction**, and `mergeIncomingData` updates the stores. Shelves, deletion records, settings and reading statistics are part of that transaction too: the native merge writes them into the state the app loads (`zustand:theorem-library`, `zustand:theorem-settings`; `sync_app_state.rs`), so nothing is lost when the app closes before it wrote its own copy, a push right after a pull already includes the pull, and `theorem sync` reaches the app. Entries are checked with the schemas in `sync-schemas.ts`, which accept what the native side writes: dates as epoch milliseconds and `null` for a missing value. All merges (rounds, live batches, progressive flushes, tombstones) run one at a time, and library changes are applied per ID onto the current store, so an edit made while a merge awaits survives it.

| Domain | Rule |
|---|---|
| Book details (title, author, description, publisher, language, ISBN, date, category, favourite, tags, rating, completion, series) | Edits are stamped (`metadataUpdatedAt`, set by the library actions when one of these changes). The newer stamp wins them as a unit, removals included. Without stamps on either side (older versions): union of tags, favourite if either, highest rating. |
| Reading position (progress, location) | The newer `lastReadAt` wins both together; on a tie, the higher progress with its own location. |
| Annotations | Newer `updatedAt` wins, or `createdAt` for one never edited; on a tie this device's copy stays (the same in SQLite). |
| Covers | Newer `coverUpdatedAt` wins; stored in `covers`. A removal is sent as an entry with `removed`. |
| Collections | Union of book IDs; newer name/description wins. A `collection_book` membership tombstone counts against each copy of the shelf that is not newer than it, so a later edit on one device does not bring the book back from another's old list, and a re-add wins. The latest removal of a pair is kept. |
| Vocabulary | The same word (normalized term + language) under two IDs becomes one, with both sides' meanings, providers, tags and contexts and the higher lookup count. For the same ID the newer `updatedAt` wins; a copy without dates never replaces one here. Earliest creation date kept. |
| Settings | Newer `_settingsUpdatedAt` wins, on every path (rounds and live). The date comes along with them. `deviceSync`, `vault`, `scanFolders` and `cli` stay this device's own. |
| Reading stats | Max of each stat, union of daily activity (365 days), streaks recomputed. A reading rhythm this version cannot read is skipped, not the rest. |
| RSS feeds / articles | By URL / ID. Read, favourite and saved are kept if either side has them; furthest progress; the longer text; a field the other side lacks is kept. Feed details come from the copy fetched last. An article that arrives before its feed waits under a blank, hidden feed row, which is neither shown nor sent. Both `feed` (desktop clients) and `rss_feed` (per-item entries) tombstones delete the feed, its articles and their content in SQLite. |
| Deletion tombstones | Union, pruned after 90 days. |

The same file added on two devices has two book IDs. Each device keeps its own and remembers the other's (`book_alias:{id}` in `kv_store`, never synced), so annotations and covers that arrive under the other ID are stored with the local book. Feeds with the same address work the same way (`rss_feed_alias:{id}`). A book tombstone's `contentHash` also deletes copies under other IDs, whatever the hash's letter case, except one added after the deletion.

Book copies are combined by field group before delivery: metadata follows
`metadataUpdatedAt`, reading position follows `lastReadAt` (higher progress on
a tie), and cover state follows `coverUpdatedAt`. A later reading event must
not hide another device's newer title or author edit. Missing optional fields
on the winning metadata copy are removals; SQLite removes them too, and FTS is
indexed from the final retained title and author.

### Cover edits (protocol 5)

Books optionally carry `coverUpdatedAt`; `cover:<id>` retains `{id, dataUrl}`
and adds optional `updatedAt` and `removed`. Replacements and removals advance
only the cover stamp; metadata and cover stamps increase even for two edits
within one millisecond. The reader accepts old unstamped entries, but they
cannot overwrite a stamped local edit. Cover copies are chosen by their own
stamp, so passing an older image on later cannot date it as newly edited.
Stamped tiny covers also get a separate entry. A removed cover carries an
image fallback for old peers, which continue reading `dataUrl` and ignore the
new fields; new peers delete the local image and retain the removal stamp.
The existing per-item, legacy-list and per-annotation compatibility paths stay
in use for old peers. No database schema migration is needed: the optional
book stamp is kept in the existing metadata JSON, with absence as the legacy
form. `tests/sync-covers.test.ts` covers stale and unstamped echoes, first live
edits, identical bytes and removals; real-node scenarios cover independent
metadata/reading changes and covers exchanged with current and legacy peers.

`book-edit-lock.ts` serializes the local editor and incoming cover writes per
book, including the image, display path and persisted edit stamp. Checking a
stamp only before an asynchronous image write allowed a local edit made during
that write to be overwritten afterwards. The controlled interleaving in the
cover tests verifies that the local edit runs after the incoming write and
remains the final image, including an intentional removal.

Unchanged books are not rewritten in SQLite.

### Conflicts

Two devices can change the same item before they sync, each without seeing the other's change. The newer change wins, as the rules above say. Before this version that happened silently; now the native merge recognises it and lists it in Settings → Device Sync.

Every edit records the version it was made on: books carry `metadataUpdatedAt` and `metadataBaseAt` (the previous `metadataUpdatedAt`), annotations `updatedAt` and `baseUpdatedAt`. An incoming copy whose stamp differs from the local one is a conflict only when the newer edit's base is older than the other edit, i.e. it was made without seeing it, and only for the fields where the two differ. Edits made one after the other, after a sync, never conflict.

`sync_conflicts` (SQLite) stores each conflict once (the full reads repeat entries): the item, which side's change is in use, and per differing field the value in use and the value replaced. Conflicts are listed for 30 days (`sqlite_list_sync_conflicts`) until dismissed (`sqlite_dismiss_sync_conflicts`; dismissed ones are not listed again). Live books and annotations are persisted through the native merge too, so a conflict is found whichever path merges first. A toast announces new conflicts once per burst and opens Device Sync; a round's summary counts them. In the list, "Use the replaced version" applies those values as a new edit (so it becomes the newest and syncs like any change), and "Keep the one in use" dismisses.

### 5. Deletions

`deletedAt` is an ISO date. Cloud Sync clients up to 1.6.4 could send epoch milliseconds for it; the app reads those (number or string) as the date they mean (`tombstone-format.ts`), and `rss_feed` as `feed`. Records are checked one by one, so one this version cannot read never discards the others in a batch.

A deletion creates a tombstone (deletion record, `tomb:` entry) that syncs and stops the item being re-inserted, including by the native merge, which skips tombstoned books and annotations even when the same batch still carries their entries. Tombstones expire after 90 days; their `tomb:` entries leave the doc with them. Because an offline peer can come back after that with stale `book:`, `anno:` or `cover:` entries, each device also keeps a local, never-synced history of book deletions (`theorem_deleted_book_history` in `kv_store`; `deleted_book_history.rs` / `deleted-book-history.ts`). Entries stamped at or before the deleted book's time are dropped instead of recreating an empty book row; edits made after the deletion and books imported again after it are kept.

Deletions also live in the docs themselves, and those never expire. `docs_purge_entities` removes this device's entries for every tombstoned item (a book takes its cover and annotations with it); iroh-docs records each removal as an empty entry, kept and synced like any other. Annotations are not removed but marked: in this device's book entry, the record of a deleted annotation (every annotation, for a deleted book) becomes a deletion marker, read back as `deleted` like an empty entry. Markers never expire either, so the 90-day case below holds for highlights too. They are also sturdier than empty entries: when an entry arrives, iroh-docs 0.101 stores it unless its author already holds a *non-empty* entry as new or newer at that key or at a key above it (`ranger::Store::put` checks `prefixes_of`, which leaves empty entries out); a book entry is never emptied, and an older copy of it never replaces a newer one.

That rule also lets an older copy undo an emptied entry, at its own key as well as under a prefix: entries are per author, so only a device's own entries are concerned, and a paired device that was away and still holds this device's older entry for an item deleted meanwhile replaces the deletion here when it sends that entry first in an exchange (the other device gets the deletion in the same exchange). The next full read here then brought the item back, and once deletion records expired nothing removed it again (`an_older_copy_of_a_deleted_entry_never_brings_it_back` in the scenarios). So each device keeps a ledger of the deletions it writes (`sync_deletions.rs`: doc, key and the entry's timestamp, appended to `iroh-docs/own-deletions.jsonl`, which goes with the docs it describes). An entry of this device's own author older than its recorded deletion of that key can only be such a copy: read as that deletion (`read_docs`), not delivered live, and put back exactly as it was, the same empty entry with the same timestamp, signed again with this device's keys and inserted through the docs engine's store actor (the docs API stamps every write with the current time, which would make the deletion look newer than edits made after it elsewhere). Nothing new travels: peers receive the entry they would have had. It is not put back over an entry this device wrote after the deletion, or over a longer key of its own as old as it (as when first written). Reads include these (`Query::single_latest_per_key().include_empty()`): a key whose newest entry in any doc is a deletion is reported as deleted (in `docs_get_changed_entries`, and live in `docs-entry-batch` after checking that nothing newer was written to the key). The app turns a deletion of an item it still has into a tombstone, unless the item changed here after it was deleted there (added, edited or read later), which keeps it, like an edit made after the deletion anywhere.

So a device that comes back after more than 90 days, when every tombstone has expired, still drops what was deleted meanwhile: its unchanged copies are not rewritten (above), so the deletions stay newest. Provisioning goes further: `docs_set_entries` never writes over a key whose newest entry is a deletion (even one this device never wrote, or changed since). It returns those items in `deleted` instead, and the app deletes them here too, unless the item changed here after the deletion, in which case it writes it again with `force` and it stays everywhere. Live edits (`docs_set_entry`) are always written: they are newer than any deletion. Tested with a real iroh-docs engine in `sync_commands.rs` (`a_device_back_after_months_does_not_bring_back_what_was_deleted`).

### 6. Live updates

Remote doc entries arrive as `docs-entry-batch` events `{ entries, deleted }` (Rust batches them, ~300 ms or 64 entries, newest value per key). An entry is dropped as our own echo only if it equals the value this device last wrote for that key. An `annos:` entry arrives as the combined state, in that doc, of the annotations it holds (`anno:` entries and `deleted` keys). `book:`, `anno:` and `collection:` entries are merged in 200 ms batches; others after 500 ms; deletion records (`tomb:`, the old list, and `deleted`) accumulate and are applied when idle, to the library, words, feeds and articles. Live books and annotations go through the native merge (which also finds conflicts; a direct save is the fallback), and deletions are applied to SQLite as well, so a restart before the next round loses nothing.

### 7. Auto sync

| Trigger | When |
|---|---|
| App start | after 5 s |
| Timer | every 2 min if something changed locally; forced every 10 min |
| Return to the app | forced, 30 s cooldown |
| Peer comes online (`docs-peer-online`) | forced, 30 s cooldown |
| Library edit | 2 s debounce; reading progress at most every 30 s |
| Tray / title bar "Sync now" | immediately, every paired device in turn |

Settings → Device Sync shows each paired device as Online/Offline, and when it last synced. While the page is open each device is probed every 20 s (`sync_probe_device`), and connections idle for 12 s count as gone (QUIC's default is 30 s; iroh sends a keep-alive every 5 s), so a device that vanished shows as offline within about 12 s.

## Device names

A device is named after the system: the computer name on desktop (the pretty hostname on Linux, `ComputerName` on macOS, `COMPUTERNAME` on Windows), maker and model on Android (`ro.product.manufacturer`, `ro.product.model`). The user can rename it in Device Sync (`set_device_name`, saved in `sync-device-name.txt`; empty goes back to the system name). Names are cleaned (control characters, spaces, 64 characters) and travel in the pairing messages and in every hello, so the other device's list follows a rename (`paired-devices-changed`).

## Book files

Books travel over `theorem-file/v1`, on demand, not with metadata.

- **Serving** (`FileTransferHandler`): only for allowed peers; one request line (≤512 bytes, 15 s) with a book ID; looks in `book-cache/{id}.book`, `book-cache/{id}`, `book-cache/{id}.*`, then the SQLite blob, then the paths the local library records. Every path passes `servable_book_path`. Replies `OK {size}\n{bytes}` or `ERR {msg}\n` (`PEER_BOOK_DELETED` for a tombstoned book).
- **Requesting** (`download_book_file(peerDeviceId, bookId)`, returns the saved path): validates the ID, streams 1 MB chunks to `book-cache/{id}.book.download.tmp` and renames it, emitting `download-progress` `{ book_id, progress, downloaded, total }`. Connect and stream-open time out after 15 s, reads after 120 s. `downloadBookOnDemand` tries the last peer first, then every paired device, and always clears its spinner.

## Commands

`iroh_start`, `iroh_stop`, `generate_pairing_qr`, `close_pairing_qr`, `submit_pairing_code`, `respond_pairing_request`, `get_device_identity`, `set_device_fingerprint`, `set_device_name`, `get_paired_devices` (without the doc's write ticket), `unpair_device`, `sync_probe_device`, `docs_create_sync_doc`, `docs_import_sync_doc`, `docs_set_entry`, `docs_set_entries`, `docs_retain_own_entries`, `docs_get_all_entries`, `docs_get_changed_entries`, `docs_ack_entries`, `docs_purge_entities`, `docs_sync_now`, `sync_provision_from_sqlite`, `sync_hydrate_from_docs`, `sync_run_round_rust`, `clear_sync_databases` (`sync_commands.rs`), `download_book_file` (`file_transfer.rs`), `sqlite_list_sync_conflicts`, `sqlite_dismiss_sync_conflicts` (`offload_commands.rs`).

Events: `pairing-progress`, `pairing-confirm-request`, `pairing-confirm-closed`, `pairing-completed`, `docs-entry-batch` `{ entries, deleted }`, `docs-pending-content-ready`, `docs-sync-finished` `{ peer, synced, received, sent }`, `docs-sync-activity` `{ peer }` (entries arriving from that peer, at most every 2 s), `docs-peer-online` / `docs-peer-offline` `{ peer }`, `sync-peer-presence` `{ peer, online }`, `sync-peer-removed` `{ deviceId, deviceName }`, `paired-devices-changed`, `doc-reimported`, `sync-doc-missing`, `download-progress`. In the app: `theorem:sync-conflicts` (a window event) when a merge found conflicts.

## Measured

Desktop (Linux, debug build) with the Android 15 emulator behind its NAT, 2026-10-22 (device names: the desktop's hostname, "Google sdk_gphone64_x86_64" for the emulator):

| What | Result |
|---|---|
| Pairing, from Accept to paired on both sides | 0.2–0.4 s |
| Wrong secret / old code / used code / closed QR / 5 wrong guesses | refused before the user is asked |
| Sync round, nothing changed | 50–110 ms (changed-only reads) |
| Sync round with changes | 130–250 ms |
| Change made while the phone was off, after a cold start of the app | 14.7 s (≈6 s app start + 5 s startup delay) |
| Book download, 27 KB / 40 MB | 29 ms / 4.5 s (8.9 MB/s), checksums equal |
| Round with the peer offline | "Peer offline" after 6.1 s (was 30 s), data kept dirty |
| Settings label after the phone app was killed | Offline after 7 s during a round, 14.8 s without one (was 30 s); Online 6.8 s after the app starts |
| Round after the other device unpaired this one | "removed this device" in 0.4 s |
| Unpairing with both online | 1.7 s; the other device drops this one at once and says so |
| Unpairing a device that is off | 6.1 s (3 s notice + engine restart); it forgets this device 14.9 s after it next starts |
| Rename | reaches the other device in the next round (0.6 s) |
| Annotation added / deleted on the desktop, live | on the phone after 2.2 s / gone after 3.5 s |
| Book deleted while the phone was off, deletion record then expired (the 90-day case) | dropped by the phone 10.3 s after it started, not sent back |
| Favourite on the phone in airplane mode, tag on the desktop 5 s later | one conflict on each side (phone: "your change was replaced"); "Use the replaced version" on the phone reached the desktop live, no new conflict |
| First round after pairing (3 books) | 113 ms; doc holds only per-item entries |

Large library, 2026-10-25 (`a_large_library`, release build, two devices in one process on loopback; 5,000 books with descriptions and cover references, 50,000 highlights, 17 MiB). Before: one entry per highlight (protocol 2, 55,000 entries); after: one per book (protocol 3, 10,000 entries), same machine and day:

| What | One per highlight | One per book |
|---|---|---|
| First provisioning (all written, batches of 400) | 37.5 s | 10.2 s |
| Provisioning again with nothing changed (every app start) | 2.3 s | 0.8 s |
| First exchange, until the other device holds everything | 340 s; its docs engine answers nothing else meanwhile (iroh-docs storing the entries, not the content downloads: the same without them) | 62 s |
| Round with nothing changed: exchange / read | 0.08 s / 0.12 s | 0.02 s / 0.02 s |
| Full read of every item (first after start, then every 30 min) | 3.3 s | 0.7 s |
| One edit: exchange / read on the other device | 0.11 s / 0.12 s | 0.02 s / 0.02 s |
| Purge after a deleted book / a deleted highlight (every group of this device read) | 0.00 s / – | 0.00 s / 0.42 s |
| Data folder per device | 88–96 MiB | 36–40 MiB |
| Peak memory, both devices together | 436 MiB | 254 MiB |

Through a local relay with no direct addresses (`devices_sync_through_a_relay_alone`, `pairing_works_through_a_relay_alone`): pairing 1.0 s, exchanges 2.3–2.8 s; both inside the 6 s probe. A relay over the internet adds its round trips; that needs a real network test: two devices on different networks (say a phone on mobile data and a desktop on Wi-Fi, mDNS off with `THEOREM_DISABLE_MDNS=1`), then pairing, a round, and Settings → Device Sync's Online label.

| Security check | Result |
|---|---|
| Unpaired stranger fetching `../theorem.db`, `../iroh-key`, the docs protocol | refused at the handshake, never reaches a handler |

## Reading rhythm extension (protocol 4)

Protocol 4 adds optional `reading_stats.rhythm` version 1 alongside the existing
statistics fields. Old fields continue to be written and read for older peers.
The Rust `reading_rhythm` rules combine counters by local date and unique reader
source, taking the maximum for repeated copies of each source, then adding
independent sources. Awards are a union of stable day/week identities, never a
sum of a peer's XP total. Effective-week goal conflicts have deterministic
ordering. Every native doc copy is merged before delivery: generic shallow
object merging would otherwise discard another author's counters.

Frontend merge evaluates the extension before replacing the statistics snapshot,
inside the existing remote-apply path, so it does not echo an unchanged received
state. Missing extensions from older peers retain local rhythm data; malformed
or unsupported versions cannot overwrite valid local progress. An old peer
cannot record new reading counters or reliably forward unknown extensions, so
upgraded devices should pair directly rather than rely on an old intermediary.
No book ownership/path is carried by rhythm counters; deleting a book neither
removes earned awards nor recreates the book through sync.

The real-node `reading_rhythm_converges_after_offline_reading_and_legacy_statistics`
scenario covers three nodes, contributions accumulated without exchange, both
exchange orders, replay, and a later legacy statistics payload. Pure Rust and
browser-bridge tests cover goal conflicts, replay, invalid data and thresholds.

### mDNS dependency updates

The vendored 0.6.1 upstream now compares published endpoint content when
deduplicating observations and derives lookup deadlines from discovery cadence.
Its upstream source and tests are retained. It still does not join IPv4 multicast
interfaces from endpoint publications, so Theorem reapplies the existing
`add_interface_v4` / `remove_interface_v4` patch. Advertised address records alone
do not change multicast membership. The non-default-interface scenario above
must continue passing on upgrades.

### Matching the docs and blobs crates

`iroh-docs` 0.101 depends on `iroh-blobs` 0.103 and exposes its `Store` and
`Hash` types in its public API. Keep Theorem’s direct blobs dependency on that
same compatible release line. Upgrading only blobs to 0.104 introduces two
versions; their nominal Rust types differ and fail compilation in sync entry
reads, deletion handling and document engine construction (Dependabot #176).
The [published docs manifest](https://docs.rs/crate/iroh-docs/0.101.0/source/Cargo.toml)
and the failed PR’s compiler diagnostics establish
this requirement. Dependabot ignores blobs >=0.104 until a coordinated docs
and blobs upgrade can remove the ignore and pass the existing sync scenarios.
No persisted format or sync protocol changes are part of this maintenance.

### Prefix deletion & sibling preservation (`iroh-docs` 0.101)

In `iroh-docs` 0.101.0 (`src/sync.rs`, `src/ranger.rs`, `src/api/actor.rs`), `Replica::insert` rejects empty entries (`InsertError::EntryIsEmpty`), so only `doc.del(author, prefix)` inserts empty deletion markers. Because `doc.del` removes every entry whose key starts with `prefix`, `purge_single_entries` snapshots longer non-deleted sibling keys (for example `book:10` when deleting `book:1`), runs `doc.del`, waits strictly past `t_del`, and re-inserts those siblings via `doc.set_hash`. That satisfies the Willow prefix timestamp contract (`entry.value() > prefix_entry.value()`), keeping siblings intact locally and across peers.

Writing `annos:{bookId}:` likewise avoids `own_group` falling back to an empty group when `entry.content_hash() != Hash::EMPTY` has a missing or unparseable blob (`sync_annotations.rs` returns a retryable error rather than overwriting prior annotations).

### Module Layering & Acyclicity

Both the Rust and TypeScript sync layers maintain strict downward dependency ordering with no circular imports:

- **Rust**: `sync_state.rs` owns shared transport state (`SyncState`), device identity/pairing metadata, and diagnostics, imported downward by `sync_commands.rs` + `sync_commands/{pairing,doc_ops,doc_merge}.rs`, `sync_annotations.rs`, and `file_transfer.rs` (zero upward dependency from leaf modules back into `sync_commands`). `database.rs` serializes SQLite merge transactions across P2P and Cloud lanes through `MERGE_LOCK` (`with_merge_connection` / `DataStore::with_merge_async`, always acquired before borrowing from `DB_POOL` so Android's 2-connection pool never deadlocks) and runs async DB operations via `tokio::task::spawn_blocking`.
- **TypeScript**: `sync-runtime-state.ts` (peer presence/round coordination & independent `p2pDirty`/`cloudDirty` flags) → `sync-merge-engine.ts` (incoming entry reconciliation) → `sync-live-events.ts` (debounced live batches) → `sync-provision.ts` (outbox diffing & purge) → `sync-orchestrator.ts` (public coordinator, background scheduler, & Cloud/P2P `prefetchRecentBooks`) → `src/core/services/SyncService.ts` (unified UI state machine and deterministic summary precedence).

## Optional Encrypted Cloud Sync

Alongside offline P2P device sync (`iroh`), Theorem includes an optional end-to-end encrypted **Theorem Cloud Sync** client (`https://sync.fundaments.work`, account portal at `https://cloud.fundaments.work`, and browser reader at `https://read.fundaments.work`):

- **Desktop & mobile (`src/core/lib/cloud-sync.ts`):** Signs in via RFC 8628 device flow, derives an Argonaut-wrapped DEK from a passphrase/recovery key inside `theorem-sync-core`, pushes/pulls zstd-compressed encrypted deltas + blinded entity/object HMACs, and optionally syncs encrypted book blobs via R2 presigned/gateway URLs.
- **Module boundaries (`sync-orchestrator.ts`, `sync-bootstrap.ts`, `book-blob-resolver.ts`, `SyncService.ts`):** `bootstrapTransportHost` keeps P2P responder readiness, the live store bridge, and Cloud event listeners active independently of `deviceSync.autoSyncEnabled` so one transport's background policy never disables passive P2P receiving. `syncAllPairedDevices` (invoked by `SyncService.syncNow` from the titlebar quick-sync button and Settings) and background `autoSyncRound` run the sequential P2P transport lane and the Cloud Sync lane concurrently while serializing all state merges through `withMergeLock` / Rust `MERGE_LOCK`. `theorem sync now [--p2p | --cloud]` includes unlocked Cloud Sync alongside paired P2P devices by default. When fetching a `syncedWithoutFile` book, `book-blob-resolver.ts` coalesces callers per `bookId`, probes paired peers with bounded concurrency (`sync_probe_device`) before transferring over `file_transfer.rs` (`download.<pid>.<seq>.tmp`), falls back to Cloud download, ignores stale `PEER_BOOK_DELETED` when Cloud holds a verified `ready` blob, and exposes typed `BookBlobError` states (`quota_exceeded`, `key_locked`, `rate_limited`, etc.) without poll loops.
- **Web reader (`src/core/lib/web-cloud-sync.ts`):** Authenticates via same-site HttpOnly session cookies, executes `theorem-sync-core` crypto/delta primitives via `wasm_cloud_*` bindings, stream-encrypts book blobs in 2 MiB chunks via `wasm_cloud_encrypt_blob_chunk` into a `Blob` (without bumping `metadataUpdatedAt`), deduplicates external objects per pull, flushes store persistence before advancing cursor state in IndexedDB (`theorem-web-cloud-state:*`), maps HTTP `429` to `rate_limited` and HTTP `413` to `quota_blocked`, and mirrors the native client's `blobHash`-withholding rules on Free/oversized books.
- **Key epoch:** the server's `keyEpoch` (`GET /v1/me`, 0 = no key yet) decides between setup and unlock. `cloud_auth_status { refresh: true }` records it locally (offline, the recorded value stands), signing in never lowers it (even while the key is locked), and a 409 from key setup refreshes it and fails with kind `conflict`, so the UI shows unlock and reset. When the key was reset on another device, both clients drop their pull position and push markers (and native clients emit `cloud-key-epoch-changed` and strip stale `blobHash` values from `syncedWithoutFile` books): the reset emptied the cloud, so everything is pulled and offered again. An untagged persisted position with a cursor or markers is treated as another key's position; a fresh one is tagged. A held key without a recorded epoch is checked against the server's key-check tag before it is used.
- **Rounds:** `cloud_sync_now { roundId }` emits `cloud-sync-progress` (`{ phase, done, total }`) and resolves with `cancelled` / `failure` next to `pulledEntries`, because pulled entries are never pulled again and must reach the stores however the round ended. Every caller goes through `runCloudSync` (`sync-orchestrator.ts`), which does that. `cloud_sync_cancel { roundId }` targets that round, including one whose native wait has not started. The browser client records push markers only after `/v1/sync/push/commit` succeeds, so a failed or retried commit uploads the entries again. It remembers each book file it uploaded as a `blob:<bookId>` marker in its sync markers, so an imported book that already has a `blobHash` still uploads once and unchanged files are not encrypted again. Book uploads stop after two network failures in a row and resume in a later round.
- **Checkpoints:** when the server's history was compacted (`activeCheckpointSeq` beyond this device's cursor), both the native client and the web client (`wasm_cloud_decrypt_checkpoint`) download the checkpoint at `checkpointDownloadUrl`, decrypt it with the checkpoint domain AAD (`delta:{uid}:{keyEpoch}:checkpoint`) and merge the snapshot before pulling deltas after `activeCheckpointSeq`. A checkpoint that fails to download or authenticate stops the round without moving the cursor. After a clean round with at least 50 new deltas since the active checkpoint, the native client compacts a snapshot of entries confirmed in `cloud_provision_state` (entries over 16 KiB stay external objects already in the cloud, inline entries are capped at 12 MiB, ciphertext at 64 MiB) through `/v1/sync/checkpoint/prepare`, a presigned upload and `/v1/sync/checkpoint/commit`; a checkpoint failure is logged and never fails the round, and internal compaction is exempt from the server's Free-tier daily push cap.
- **What a native round pushes and pulls:** entries this device holds exactly as it just pulled them are marked as uploaded, not sent back. A change set over `MAX_DELTA_INLINE_BYTES` goes out as several deltas; one from an older version is read up to `MAX_PULLED_DELTA_BYTES` and fails with an error above that. An entry over 16 KiB is a separate object: when its download fails the round ends with an error and the cursor stays, so the next round tries again, while an object the server no longer has (404/410) or that cannot be decrypted is skipped, and an older version of that entry in the same pull is used if there is one. Up to six objects download at a time, after all change sets of the pull, only the newest one of each entry and each object once; `cloud-sync-progress` counts change sets and then objects in one `done` / `total`. A push holds at most `MAX_PUSH_OBJECTS` (1,000, the server's limit) objects and `MAX_PUSH_OBJECT_BYTES` (64 MiB); more go out as further pushes. This device's own deletions of books, annotations, vocabulary, feeds and articles take part in every merge. `settings` and `reading_stats` pulled in a round are not pushed in that round: the app merges them after it, so SQLite still holds the copy from before (on a new device, the defaults). Upload markers of items this device no longer has are dropped, so an item restored after its deletion synced is uploaded again.
- **Book files:** encrypted and uploaded, or downloaded and decrypted, one 2 MiB chunk at a time; a download replaces the book file only when it is complete. Files over 60 MiB record `remote_status = 'skipped_too_large'`, and Free accounts (`blobQuotaBytes === 0`) or HTTP 413 responses record `remote_status = 'quota_blocked'` in `cloud_blob_state` (queried via `cloud_book_blob_status`), automatically retrying `'quota_blocked'` entries once quota increases while stripping unuploaded `blobHash` values from outbound Cloud metadata deltas without touching local P2P `blobHash`. `cloud_blob_state` tracks `metadata_committed_seq` and `key_epoch`, promoting `metadata_committed_seq` only after `push_local_delta` commits the updated `blobHash` to Cloud Sync; edits changing an EPUB's file invalidate `cloud_blob_state` (`remote_status = 'pending'`), unrelated metadata saves preserve existing `blobHash` unless invalidated or blocked, `download_book_with_clients` never hashes `contentHash` in place of `blobHash`, and deleting an unshared local book queues `DELETE /v1/sync/blobs/{blobHmac}` on the next Cloud round with a 24-hour GC grace window on the server. A downloaded book is recorded as one the cloud has.
- **Timeouts and sessions:** transfers have no limit on their whole length; they fail when nothing arrives for 60 s, or nothing is sent for 120 s. A request refused with 401 refreshes the session once and is sent again. A refresh finishes even when its round is cancelled, because it spends the old refresh token. `429` while waiting for sign-in approval adds 5 s to the pause between polls (RFC 8628).
- **Event stream:** `cloud_start_event_stream` reconnects when the stream is silent for 60 s (the server's keepalive is 25 s), and stops when the refreshed session is refused too. `cloud-sync-seq-advanced { seq }` is emitted for a position above the recorded one, and for `seq: 0`, which means that the key was reset. The position is recorded right after each push, and an event that arrives during a round is judged after it, so a device is not told about its own push.
- **Network changes** (`iroh_network_change`) also drop the pooled HTTP connections, which belong to an interface that is gone.
- **Sign-out** cancels the running round and waits for it to stop before it clears the account, so the round cannot write it back.
- **Errors:** Cloud Sync commands reject with `{ kind, message }` (`StructuredAppError`), which `cloud-sync.ts` turns into `CloudSyncError`; branch on `errorKind`, not on the text.
- **Tier & auto-sync gating:** Free accounts (`plan = free`) keep `autoSync: false` (manual **Sync now**, 32 MiB metadata quota, zero blob quota, and 30 pushes/day limit) so users only sync when requested. Paid/Beta tiers unlock encrypted book file sync (`blobQuotaBytes > 0`) and background auto-sync (`autoSync: true`). The app asks once per start and after a coupon. `cloud_auth_status` returns the value as `autoSync` (`null` = not known); `{ refresh: true }` asks the server and keeps the answer on this device for later starts.
- **Settings & Titlebar UI (`SyncService.ts`, `SyncSummaryHeader.tsx`, `CloudSyncSection.tsx`, `DeviceSync.tsx`):** `SyncSummaryHeader` and `AppTitlebar` surface unified status (`syncing`, `actionRequired`, `partialError`, `synced`, `idle`) above the dedicated **Cloud Sync** and **Local Peer Devices** panels, explicitly noting when the 30/day Free Cloud limit is reached while keeping local P2P sync active.
