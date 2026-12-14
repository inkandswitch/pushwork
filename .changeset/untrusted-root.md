---
"pushwork": patch
---

Refuse unsafe writes from a repo's docs

- `clone`, `sync` and `merge` refuse a root doc that lists a path outside the repo (such as `../x`), and write nothing.
