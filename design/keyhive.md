# Keyhive

A keyhive repo's documents are encrypted with [keyhive](https://github.com/inkandswitch/keyhive) and synced through the repo's one sync server, which runs keyhive too. The code is in `src/keyhive.ts` (the machine's hive), `src/protected.ts` (repos, the codec, access), `src/apps.ts` (published app keys) and `src/contacts.ts`.

## Model

```
repo group ─[relay]──→ sync server        stores and forwards, can't read
           ─[read|edit|admin]→ contacts
           ─[read]───→ an app's Anyone     public to that app's key holders
doc ───────→ repo group                    each doc is generated with the group as a parent
```

- _One hive per machine._ Its signing key is `~/.pushwork/key`, which also signs for Subduction, so a peer's keyhive id is its Subduction peer id. Its state is `~/.pushwork/hive/archive`.
- _One group per repo._ `init --keyhive` makes it and gives the server `relay` (or `--server-access`). Every doc is generated in it, so access is set once, on the group.
- _Ids._ Keyhive document ids are 32 bytes and plain Automerge ids 16 (`url.ts` `isProtected`). The root URL alone says a repo is protected; the config records nothing about keyhive.

## Encryption

`codec(hive)` is the `Docs` codec of a keyhive repo:

- _Encode_ encrypts each commit or fragment blob to its doc, listing the blob's parents as predecessors, so a reader can walk back from one blob to the ones before it. Keyhive refuses a predecessor whose key it has neither written nor read; the blob is then encrypted without predecessors.
- _Decode_ takes all of a doc's blobs at once. Each is decrypted with the doc's current key where possible, and `tryCausalDecrypt` follows the keys it carries to its ancestors. That opens blobs written before the reader had access.

Reads and writes are gated on `canRead(doc)`. A published key's holder (and a relay) doesn't hold the document itself: `hasDocument` is false and `getDocument` returns nothing, though it can read, and with an edit key write. Its repo group is found through `reachableDocs`.

New members can only open history through a change made after they joined, so granting read or more adds an empty change to every doc of the repo (`docs.touch`) before syncing.

## Sync

Subduction runs the keyhive protocol (`new Subduction({ keyhive })`); pushwork hands it a `KeyhiveAccess` over the hive, with every call going through one queue (`serial`), because Subduction's calls on the hive aren't serialized against pushwork's own.

`Docs.syncKeyhive()` runs rounds with the server until one moves nothing either way:

- Each round is a full sync (`fullSyncKeyhiveWithPeer`), which the server always answers. A digest check between peers already in sync gets no reply.
- Subduction only starts a round; it's over once frames stop arriving for 300 ms (`onKeyhiveOutcome` reports each frame).
- A round the server took something new in from is followed by another. The server picks what to send before ingesting what was sent, and what was sent can open more: a key holder's own delegation is what makes the server serve it.

`Docs.open` syncs keyhive before anything is read, and `Docs.sync` before documents, since the server accepts a doc's writes only once it has the membership allowing them.

## Access

| Operation | Keyhive |
| --- | --- |
| `keyhive access <contact> <level>` | the contact's card received if new, any existing membership revoked, then `addMember(contact, group, level)` |
| `keyhive access <contact> none` | `revokeMember` |
| `keyhive access` | the group's direct members, named from contacts, apps, you and the server |
| reading | `canRead(doc)`; opening online without it is an error ("no longer have access"), and leaves the files alone |
| writing (`sync` with local edits, `save`, `--nuclear`) | `accessForDoc(you, doc)` at least `edit`, and the group known |

Without edit access, `sync` only pulls and refuses while there are local edits.

## Public access

Public access follows keyhive's published-keys pattern: each app has an Anyone group and publishes a key for it. Pushwork ships the keys of the apps it knows (`APPS`); other apps keep theirs in a plain document anyone can fetch (its _key doc_, `{ publishedKey: <base64> }`).

```
app owner ─[admin]→ Anyone ─[read]→ key's reader ─[relay]→ each holder
repo group ─[read]→ Anyone               "public to the app"
```

- _Making an app_ (`keyhive apps create`): your identity creates Anyone, makes the key, and writes it to a new key doc. That identity is the only one that can withdraw the key.
- _A built-in app_ (`scripts/app-key.ts`): the same, by an identity that is discarded once the key is made. The key can't be withdrawn, only rotated: the replaced key goes in the app's `retired` list, and `keyhive public` takes retired keys off a repo whenever it changes that repo's public access.
  - A read key (`publish`): holders read as the key's reader, whom nobody can act as.
  - An edit key (`issuePublishedKey` at Edit, `--edit`): every holder gets Edit, acting as the key's identity. Before encrypting to a doc for the first time in a session, the codec calls `addSelfTo(doc)`, which joins a holder to the doc's keys and does nothing for anyone already in them.
- _Adding an app_ (`keyhive apps add`): fetch the key doc and keep the key in `~/.pushwork/apps.json`, which adds to and overrides `APPS`.
- _Holding a key:_ every hive open calls `importPublishedKey` for each key, shipped or stored, since the archive doesn't keep a key's reader secret. Importing again is safe.
- _Reaching the server:_ no server is given anything on Anyone. A holder sends every peer Anyone's ops along with what keyhive picks for it (`eventsForAgent` in `src/keyhive.ts`). Without them, a server never learns of a holder's import: keyhive picks Anyone's ops only for peers it knows are in Anyone, and before the clone the holder doesn't know that the repo puts the server there. The ops are public, as the key is.
- _Making a repo public_ adds the app's Anyone to the repo group at `read` or `edit`, and touches every doc as for a new member. Holders get the lesser of that and what the key gives.

## Local state

- A writer holds `~/.pushwork/hive/archive.lock` (its pid) from open to close and writes the whole archive back on close; a lock left by a process that died is taken over.
- Commands that change no docs (`status`, `diff`, `heads`, `cut`, `paste`) open the hive as a reader: no lock, nothing written back.

## The server

The sync server's contact card is fetched from `/keyhive/contact-card` on its host whenever something needs to grant it access (`init --keyhive`, `keyhive access`). It isn't pinned.
