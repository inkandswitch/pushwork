# Sync

## Flow

`pushwork sync` pulls first, then writes each locally changed file as a three-way decision against the server's copy (`src/merge.ts`). It never asks the CRDT to merge two edits that were computed from whole-file snapshots.

```mermaid
sequenceDiagram
    participant W as Working dir
    participant L as Local repo (.pushwork/storage)
    participant S as Sync server

    Note over W,L: 1. base = .pushwork/last-sync.json (each file's doc at the heads written to disk)
    W->>L: walk tree; changed paths = disk ≠ base
    Note over L,S: 2. Pull: folder (waitForServerSync), then each changed file (waitForPulled)
    S-->>L: server's copies (theirs)
    L->>L: decide per path (base, ours, theirs); apply edits to the folder as it is now
    Note over L,S: 3. Push: waitForServerSync on the root folder doc → verdict
    S-->>L: every file pulled (waitForPulled, advisory)
    L->>W: write the tree to disk (conflicted / unconfirmed paths left as they are)
    L->>L: record what was written → last-sync.json
```

### Why three-way

Before, sync diffed the disk against the local replica and applied the difference with `updateText` before pulling. When the same change reached the server by another route (two checkouts of one git commit, a `.pushwork` copied between checkouts, a replica that missed a publish), the CRDT kept both copies of every insert: `answeringPlugins` became `aansweringPluginsPlugins`. And because the replica keeps receiving changes after the tree is written, a base read from it could be newer than the disk, so a later sync read the difference as a local edit and reverted someone else's change. Both are fixed by construction: the base is exactly what was written to disk, and every edit is computed against a server copy confirmed pulled.

### Decisions

For each path whose disk copy differs from the base:

| base / ours / theirs | Result |
| --- | --- |
| ours = theirs | nothing to write (the same change is already there) |
| theirs = base | ours is written (or the path is removed) |
| both changed, text, line merge clean | the merge is written, computed against theirs |
| both changed the same or adjacent lines | **conflict**: nothing written; markers on disk |
| both changed, binary or artifact | ours replaces theirs, with a warning |
| deleted here, changed there | theirs stands and comes back to disk, with a warning |
| changed here, deleted there | ours is written back, with a warning |

A conflict leaves `<<<<<<< local` / `||||||| base` / `=======` / `>>>>>>> server` blocks in the file, lists it in `.pushwork/conflicts.json`, prints `conflict<TAB>path` in porcelain output, and makes `sync` exit 1. A listed file still holding its opening marker is not synced; once the markers are gone the next sync merges the resolution against the server's copy as it was at the conflict.

A changed path whose server copy can't be confirmed pulled is left alone on disk and in the record, so the next sync tries it again.

`save` (offline) still writes local changes into the replica as Automerge edits; the next `sync` pushes them as concurrent CRDT edits, not three-way, since there was no server copy to compare against. `yeet` is an explicit overwrite and pulls before writing.

Key properties:

- `repo.find` is what triggers delivery.
- The connection wait (`waitForConnection`) starts immediately after `openRepo` so local tree work overlaps the Subduction handshake.
- A checkout with no `last-sync.json` (synced before it existed) uses the replica as its base for one sync.

## The Sync Verdict

The CLI must not claim SYNCED unless the server demonstrably has our data. `syncVerdict` (in `repo.ts`) judges against the _server's_ advertised state, not a local-settle heuristic:

| Condition | Meaning |
| --- | --- |
| _local-quiet_ | Our heads haven't changed for `idleMs` (local writes flushed) |
| _pull-complete_ | We hold every commit the server advertised (`containsHeads`) |
| _push-confirmed_ | The server advertised our current frontier back to us |

```
SYNCED  = local-quiet ∧ pull-complete ∧ push-confirmed
PENDING = local-quiet ∧ pull-complete ∧ ¬push-confirmed
```

> [!NOTE]
>
> Server heads are Subduction _sedimentree_ heads (loose-commit and fragment-boundary ids), NOT the Automerge frontier — they are never compared to `handle.heads()` for equality. Pull-completeness asks "do we already contain everything advertised?"; push-confirmation asks "is our frontier a subset of what the server advertises?".

### Known false negative

A server that compacts our change into a fragment may re-advertise it under a different id, so push-confirmation fails and the CLI shows PENDING even though the data landed. This is deliberate — a conservative false-PENDING replaced the old false-SYNCED. Only a server-ack (`awaitSynced()`-style) API in automerge-repo closes the gap completely.

### Stuck-doc nudge

If we're behind for `resyncAfterMs` (default 6 s) and the scheduler isn't catching us up, `waitForServerSync` re-arms a single fresh sync round via `repo.resyncSubduction(documentId)` — once per document per run (`claimResync`).

## Backends

| Backend | Selection | Verdict basis |
| --- | --- | --- |
| Subduction (default) | unflagged | server-advertised heads (above) |
| Legacy WebSocket relay | `--legacy`/`--no-sub` | local head-stability settle only |

The backend is persisted per-repo in the config; both share the same `automerge-repo` API surface.

## Offline Commands

`save`, `status`, `diff`, `heads`, `cut`/`paste`, and `nuclearizeRepo` open the repo offline (`openRepo(..., { offline: true })`) and never contact the server; the next online `sync` publishes whatever they produced.
