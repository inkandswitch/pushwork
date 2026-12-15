---
"pushwork": minor
---

Add keyhive-protected repos: end-to-end encrypted, with access given per person or to an app's key holders

- `pushwork init --keyhive` encrypts every document to the repo's keyhive group; the sync server gets `relay` (`--server-access` to change it), so it stores and forwards what it can't read.
- `pushwork keyhive` prints your keyhive id and contact card; `keyhive contacts add|ls|rm` saves others' cards by name; `keyhive access [<contact> <level|none>]` lists or sets who has access. A reader's `sync` only pulls.
- Public access goes through apps' published keys: `init --keyhive --public-access read|edit [--public-app <app>]` or `keyhive public read|edit|none [--app <app>]` opens a repo to whoever has the app's key (default `patchwork`, whose read key ships with pushwork), up to what the key gives. `keyhive apps add|ls|rm|create [--edit]` manages apps' read and edit keys.
- Keyhive and documents sync with the repo's one sync server, which must run keyhive.
