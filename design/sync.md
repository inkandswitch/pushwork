# Sync

pushwork runs one Subduction node per command (`src/docs.ts`). Documents are loaded from `.pushwork/storage`, changed in memory, saved back, and synced with the server one document at a time. Nothing is kept between commands except what is on disk.

`pushwork sync` pulls first, then writes each locally changed file as a three-way decision against the server's copy (`src/merge.ts`). It never asks the CRDT to merge two edits that were computed from whole-file snapshots.

## Flow

```mermaid
sequenceDiagram
    participant W as Working dir
    participant D as Docs (.pushwork/storage)
    participant S as Sync server

    Note over W,D: 1. base = .pushwork/last-sync.json (each file's doc at the heads written to disk)
    W->>D: walk tree; changed paths = disk ≠ base
    Note over D,S: 2. Pull: the folder docs, then each changed file
    D->>S: syncWithPeer, once per document
    S-->>D: the server's copies (theirs)
    D->>D: decide per path (base, ours, theirs); apply edits to the folder as it is now
    Note over D,S: 3. Push: syncWithPeer for every loaded document → verdict
    D->>W: write the tree to disk (conflicted / unconfirmed paths left as they are)
    D->>D: record what was written → last-sync.json; compact, disconnect
```

The steps of `sync`, in order (`syncWorkdir` in `src/pushwork.ts`):

1. Read the base: each file in `last-sync.json`, at its recorded heads. Walk the working directory; every path that differs from the base is changed. Paths still holding conflict markers from an earlier sync are held back.
2. Pull the folder docs, then the doc of every changed path. A path whose server copy isn't confirmed pulled (`docs.pulled`) is deferred: left as it is on disk and in the record, so the next sync tries it again.
3. Decide each changed path against base and theirs (see [Decisions](#decisions)).
4. Apply those edits to the folder as it is now, so a path another peer added since the pull is kept, and re-encode the tree.
5. Sync every loaded document. If artifact pins moved during the sync, re-pin and sync the folders that hold them again.
6. Warn about any file that doesn't read back as written: it was also changed on the server between our pull and our push, so Automerge merged the two edits.
7. Write the tree to disk, except held, deferred and conflicted paths. Record what was written in `last-sync.json` and the unresolved paths in `conflicts.json`.
8. Close: save, compact, disconnect.

`save` writes local changes into the replica offline, as Automerge edits against the replica, and materializes. The next `sync` pushes them as concurrent CRDT edits, not three-way, since there was no server copy to compare against. `yeet` is an explicit overwrite and pulls before writing.

### Why three-way

Before, sync diffed the disk against the local replica and applied the difference with `updateText` before pulling. When the same change reached the server by another route (two checkouts of one git commit, a `.pushwork` copied between checkouts, a replica that missed a publish), the CRDT kept both copies of every insert: `answeringPlugins` became `aansweringPluginsPlugins`. And because the replica keeps receiving changes after the tree is written, a base read from it could be newer than the disk, so a later sync read the difference as a local edit and reverted someone else's change. Both are fixed by construction: the base is exactly what was written to disk, and every edit is computed against a server copy confirmed pulled.

A checkout with no `last-sync.json` (synced before it existed) uses the replica as its base for one sync.

### Decisions

For each path whose disk copy differs from the base:

| base / ours / theirs | Result |
| --- | --- |
| ours = theirs | nothing to write (the same change is already there) |
| theirs = base | ours is written (or the path is removed) |
| both changed, text, line merge clean | the merge is written, computed against theirs |
| both changed the same or adjacent lines | _conflict_: nothing written; markers on disk |
| both changed, binary or artifact | ours replaces theirs, with a warning |
| deleted here, changed there | theirs stands and comes back to disk, with a warning |
| changed here, deleted there | ours is written back, with a warning |

A conflict leaves `<<<<<<< local` / `||||||| base` / `=======` / `>>>>>>> server` blocks in the file, lists it in `.pushwork/conflicts.json`, prints `conflict<TAB>path` in porcelain output, and makes `sync` exit 1. A listed file still holding its opening marker is not synced; once the markers are gone the next sync merges the resolution against the server's copy as it was at the conflict.

## The verdict

A document is synced when one `syncWithPeer` round sends nothing and receives nothing, and pushwork holds every head the server reported for it (as a stored commit or fragment, or inside the decoded doc). pushwork tries up to six rounds per document. A server that keeps asking for data it never accepts (a write it refuses) never reaches a quiet round.

| Verdict | Condition |
| --- | --- |
| `OFFLINE` | The connection failed. |
| `SYNCED` | Every document reached a quiet round. |
| `PENDING` | At least one didn't. `--porcelain` lists them; the next sync retries them. |

The server's heads are sedimentree heads (loose commits and fragment heads), not the Automerge frontier, so they are only checked for being held, never compared with local heads.

## Storage and compaction

Each document is a sedimentree: loose commits plus fragments that cover runs of history. `save` writes the commits and fragments Automerge reports that aren't on disk yet. On close, every document that was saved or received data this run is compacted: blobs on disk that the live fragment set no longer needs are deleted, provided everything in that set is already on disk.

> [!NOTE]
> Subduction 0.23 sends a compacted document's covered commits back when the server got them as loose commits before the fragment that covers them, which is the usual order. The result is still correct, and the next close compacts them away again, but it costs bandwidth on documents with long histories. It is an upstream bug; two tests in `test/unit/docs.test.ts` are marked `it.fails` until a release fixes it.

## Offline commands

`save`, `status`, `diff`, `heads`, `cut`, `paste` and `snarfs` never open a connection. The next `sync` publishes whatever they produced.
