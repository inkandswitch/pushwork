// Keyhive-protected repos: every doc is a keyhive document in the repo's group, and every
// blob is encrypted to it.
//
//   repo group ─[relay]→ sync server     stores and forwards, can't read
//              ─[...]──→ members         contacts given access, Anyone groups of apps
//   doc ──────→ repo group                each doc is generated with the group as a parent
//
// Ids: keyhive document ids are 32 bytes, plain Automerge ids 16 (url.ts isProtected), so a
// repo's root URL says whether it's protected and nothing else needs recording.

import bs58check from "bs58check";
import {
	ChangeId,
	ContactCard,
	DocumentId as KeyhiveDocumentId,
	Encrypted,
	GroupId,
	Identifier,
	MemberedId,
	Power,
} from "@keyhive/keyhive";
import type { Codec } from "./docs";
import type { Hive } from "./keyhive";
import type { DocumentId } from "./url";

export type AccessLevel = "relay" | "read" | "edit" | "admin";
export const ACCESS_LEVELS: readonly AccessLevel[] = ["relay", "read", "edit", "admin"];

export const isAccessLevel = (s: string): s is AccessLevel => (ACCESS_LEVELS as readonly string[]).includes(s);

/** A new group for a repo's docs, with the sync server given `serverAccess` (relay by default). */
export async function createGroup(hive: Hive, server: Identifier, serverAccess: AccessLevel = "relay"): Promise<string> {
	return hive.run(async () => {
		const group = await hive.keyhive.generateGroup([]);
		await hive.keyhive.addMember(server, MemberedId.group(group), Power.fromString(serverAccess));
		return hex(group.toBytes());
	});
}

/** A function making new doc ids in `group`, for `Docs`' `newId`. */
export const newIdIn = (hive: Hive, group: string) => () =>
	hive.run(async () => {
		const ref = new ChangeId(crypto.getRandomValues(new Uint8Array(32)));
		const doc = await hive.keyhive.generateDocument([groupId(group).toIdentifier()], ref, []);
		return bs58check.encode(doc.toBytes()) as DocumentId;
	});

/** The group a doc was generated in (hex), if this hive knows it. */
export const groupOf = (hive: Hive, id: DocumentId) =>
	hive.run(async () => {
		// a published key's holder doesn't hold the doc itself, but reaches it
		const want = hex(docId(id).toBytes());
		const doc =
			(await hive.keyhive.getDocument(docId(id))) ??
			(await hive.keyhive.reachableDocs()).find(s => hex(s.doc.docId.toBytes()) === want)?.doc;
		for (const { who } of (await doc?.members()) ?? []) {
			if (await hive.keyhive.hasGroup(new GroupId(who.toBytes()))) return hex(who.toBytes());
		}
		return undefined;
	});

/** Whether this machine can read `id`, as itself or through an imported published key. */
export const canRead = (hive: Hive, id: DocumentId) => hive.run(() => hive.keyhive.canRead(docId(id)));

/** Whether this machine's identity can write `id`. */
export const canWrite = (hive: Hive, id: DocumentId) =>
	hive.run(async () => (await hive.keyhive.accessForDoc(new Identifier(hive.id), docId(id)))?.atLeast(Power.edit()) ?? false);

/** A contact card in base64, as `pushwork keyhive` prints it; throws if it isn't one. */
export const parseCard = (card: string) => ContactCard.fromBytes(new Uint8Array(Buffer.from(card.trim(), "base64")));
export const cardText = (card: ContactCard) => b64(card.toBytes());
/** A card's holder's keyhive id, base64. */
export const cardId = (card: string) => b64(parseCard(card).id.toBytes());

/** Give `card`'s holder `level` on `group`, replacing what it had; "none" revokes it. */
export async function setMember(hive: Hive, group: string, card: ContactCard, level: AccessLevel | "none") {
	await hive.run(async () => {
		if (!(await hive.keyhive.hasIndividual(card.individualId))) await hive.keyhive.receiveContactCard(card);
	});
	await setAccess(hive, group, card.id, level);
}

/** Give `who` (an individual, or a group such as an app's Anyone) `level` on `group`; "none" revokes it. */
export const setAccess = (hive: Hive, group: string, who: Identifier, level: AccessLevel | "none") =>
	hive.run(async () => {
		const { keyhive } = hive;
		const membered = MemberedId.group(groupId(group));
		const want = hex(who.toBytes());
		const current = (await (await keyhive.getGroup(groupId(group)))?.members())?.find(m => hex(m.who.toBytes()) === want);
		const had = current && accessLevel(current.can);
		if (had === level || (!had && level === "none")) return;
		if (had) await keyhive.revokeMember(who, true, membered);
		if (level !== "none") await keyhive.addMember(who, membered, Power.fromString(level));
	});

/** A direct member of a repo's group: its keyhive id (base64) and access. */
export type Member = { id: string; access: AccessLevel };

export const members = (hive: Hive, group: string) =>
	hive.run(async (): Promise<Member[]> => {
		const g = await hive.keyhive.getGroup(groupId(group));
		if (!g) throw new Error(`keyhive doesn't know group ${group}`);
		return (await g.members()).map(m => ({ id: b64(m.who.toBytes()), access: accessLevel(m.can) }));
	});

/** The docs `group` is a member of: every doc of its repo this hive knows. */
export const groupDocs = (hive: Hive, group: string) =>
	hive.run(async () => {
		const out: DocumentId[] = [];
		for (const { doc } of await hive.keyhive.reachableDocs()) {
			if ((await doc.members()).some(m => hex(m.who.toBytes()) === group)) {
				out.push(bs58check.encode(doc.docId.toBytes()) as DocumentId);
			}
		}
		return out;
	});

const accessLevel = (p: Power) => p.toString().toLowerCase() as AccessLevel;

/** Encrypts each blob to its doc, and decrypts a doc's blobs together. */
export function codec(hive: Hive): Codec {
	const { keyhive, run } = hive;
	// docs this session has made sure it can encrypt to
	const joined = new Set<string>();
	return {
		encode: (id, head, parents, blob) =>
			run(async () => {
				const doc = docId(id);
				// An edit key's holder is a writer no member has added to the doc's keys: it joins
				// them itself. Returns false for a member already in, so it's safe for anyone.
				if (!joined.has(id)) {
					if (await keyhive.canRead(doc)) await keyhive.addSelfTo(doc).catch(() => false);
					joined.add(id);
				}
				if (!(await keyhive.canRead(doc))) throw new Error(`cannot encrypt ${id}: this keyhive can't read it`);
				const write = async (preds: string[]) =>
					(await keyhive.tryEncrypt(doc, changeId(head), preds.map(changeId), blob)).encryptedContent().toBytes();
				// keyhive refuses a parent whose key it has neither written nor read; without
				// them, a reader reaches this blob through the doc's key alone
				return write(parents).catch(e => (parents.length ? write([]) : Promise.reject(e)));
			}),

		// Each blob is decrypted with the doc's key where it can be, and the ancestors it lists
		// with the keys it carries: that opens blobs written before this reader had access.
		// Each blob's plaintext comes back once.
		decode: (id, blobs) =>
			run(async () => {
				const doc = docId(id);
				// not hasDocument: a published key's holder reads without holding the doc itself
				if (!(await keyhive.canRead(doc))) return [];
				// a fragment's head is stored as a loose commit too; an ancestor loads as that
				const byRef = new Map<string, Uint8Array>();
				for (const [head, blob] of blobs) if (!byRef.has(head)) byRef.set(head, blob);
				const seen = new Set<Uint8Array>();
				const out: Uint8Array[] = [];
				for (const [head, blob] of blobs) {
					if (seen.has(blob)) continue;
					const encrypted = parseBlob(blob);
					if (!encrypted || hex(encrypted.contentRef()) !== head) continue;
					const loaded = new Map([[head, blob]]);
					const load = (ref: ChangeId) => {
						const h = hex(ref.toBytes());
						const b = byRef.get(h);
						if (!b || seen.has(b)) return undefined;
						loaded.set(h, b);
						return b;
					};
					const decryption = await keyhive.tryCausalDecrypt(doc, encrypted, load).catch(() => null);
					for (const block of decryption?.complete() ?? []) {
						const b = loaded.get(hex(block.contentRef.toBytes()));
						if (!b || seen.has(b)) continue;
						seen.add(b);
						out.push(block.content());
					}
				}
				return out;
			}),
	};
}

function parseBlob(blob: Uint8Array): Encrypted | null {
	try {
		return Encrypted.fromBytes(blob);
	} catch {
		return null;
	}
}

export const docId = (id: DocumentId) => new KeyhiveDocumentId(bs58check.decode(id));
export const groupId = (group: string) => new GroupId(new Uint8Array(Buffer.from(group, "hex")));
const changeId = (head: string) => new ChangeId(new Uint8Array(Buffer.from(head, "hex")));
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
