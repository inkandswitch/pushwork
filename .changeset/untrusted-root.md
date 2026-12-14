---
"pushwork": patch
---

Refuse unsafe writes from a repo's docs and into existing directories

- `clone`, `sync` and `merge` refuse a root doc that lists a path outside the repo (such as `../x`), and write nothing.
- `clone` refuses a directory that already has files, and points to `merge` or `track`.
- A file left in conflict keeps its `user.automerge.url` xattr and its file mode when the markers are written.
