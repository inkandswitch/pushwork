# pushwork

## 2.3.0

### Minor Changes

- 8ca5c29: Merge local changes three-way against the server's copy on sync, so the same change from two checkouts lands once instead of duplicating, and report overlapping edits as conflicts (exit 1) instead of interleaving them.
