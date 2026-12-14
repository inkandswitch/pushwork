# Pushwork Design

This directory contains design documents for pushwork: how a directory tree is mapped onto Automerge documents, how sync verdicts are reached, and how local state is managed.

## Documents

| Document | Purpose |
| --- | --- |
| [`shapes`](./shapes.md) | The Shape abstraction: encoding a directory tree as docs |
| [`sync`](./sync.md) | Sync flow, three-way merge, sync verdicts (SYNCED / PENDING) |
| [`artifacts`](./artifacts.md) | Artifact directories as heads-pinned, immutable subtrees |
| [`config`](./config.md) | The config file, and what happens to old versions |
| [`snarf`](./snarf.md) | Offline stash: `cut` / `paste` / `snarfs` |
| [`keyhive`](./keyhive.md) | Keyhive repos: encryption, keyhive sync, access, public access through app keys |

## Layers

```mermaid
block-beta
    columns 1
    CLI["CLI<br/>(commander + clack)"]
    Commands["Commands<br/>(init · clone · sync · save · status · diff · yoink · yeet · cut · paste)"]
    Shapes["Shapes<br/>(VfsNode ⇄ Automerge docs)"]
    Docs["Docs<br/>(find · create · change · save · sync · compact)"]
    Subduction["Subduction<br/>(FsStorage · one server connection)"]
```

## Core Model

Every pushwork repo is a tree of Automerge documents rooted at a single folder document, addressed by a shareable `automerge:` URL:

```
automerge:<root>                      ← the repo's identity
  ├── folder doc "src"
  │     ├── file doc "cli.ts"
  │     └── file doc "docs.ts"
  ├── folder doc "dist"  (heads-pinned ⇒ frozen artifact subtree)
  │     └── file doc "cli.js"  (heads-pinned link)
  └── file doc "README.md"
```

Sync is a decode → diff → merge → encode cycle:

1. _Decode_ the tree (via the configured [shape](./shapes.md)) into files by path, at the versions last written to disk.
2. _Diff_ that against the working directory (byte comparison).
3. _Merge_ each changed path three-way against the server's copy, pulled first.
4. _Encode_ the result back into documents, sync them, write the tree to disk (atomic writes), and report the [verdict](./sync.md).

## Design Principles

- **Shapes are pluggable** — the document layout is a strategy, not a hardcoded schema; `vfs` is the default and `patchwork-folder` interoperates with Patchwork.
- **Merge against what was synced** — live edits to a doc converge as a CRDT, but `sync` merges whole files three-way against the version last written to disk, and leaves conflict markers when both sides changed the same lines (see [`sync`](./sync.md)).
- **Honest verdicts** — the CLI only prints SYNCED when a sync round with the server for every document had nothing left to exchange; otherwise PENDING.
- **Immutability in the link layer** — artifact subtrees are frozen by pinning heads in URLs, not by content conventions.
- **Strict config versioning** — other config versions hard-error and point at `pushwork migrate`, which re-tracks the root URL without pushing anything.
- **Offline-first** — `save`, `status`, `diff`, `heads`, `cut`/`paste` all work without a network connection.
