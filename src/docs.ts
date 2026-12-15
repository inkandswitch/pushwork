import * as A from "@automerge/automerge";
import {
	Subduction,
	setSubductionLogLevel,
	type CommitId,
	type KeyhiveAccess,
	type PeerId,
	type SedimentreeId,
	type SedimentreeStorage,
	type Signer,
} from "@automerge/automerge-subduction";
import { log } from "./log";
import { remembersSent } from "./storage";
import { openWebSocket } from "./transport";
import {
	newDocumentId,
	parseAutomergeUrl,
	stringifyAutomergeUrl,
	toSedimentreeId,
	type AutomergeUrl,
	type DocumentId,
} from "./url";

const debug = log("docs");
// for connecting and for each sync round
const TIMEOUT_MS = 10_000;
const SYNC_ROUNDS = 6;
const SYNC_OPTIONS = { subscribe: false, timeoutMilliseconds: TIMEOUT_MS };

// a fragment checkpoint is the first 12 bytes of a commit id
const checkpoint = (commitId: string) => commitId.slice(0, 24);

// keyhive only; plain docs store blobs as they are
export type Codec = {
	encode(id: DocumentId, head: string, parents: string[], bytes: Uint8Array): Promise<Uint8Array>;
	/**
	 * A doc's blobs, as stored (head, bytes), to its plaintexts. All of them at once: a blob
	 * can carry the keys of the blobs before it, and some only open with those.
	 */
	decode(id: DocumentId, blobs: (readonly [string, Uint8Array])[]): Promise<Uint8Array[]>;
};

export type DocsOptions = {
	storage: SedimentreeStorage;
	signer: Signer;
	server?: string;
	codec?: Codec;
	newId?: () => Promise<DocumentId>;
	/** A keyhive for Subduction to sync with the server (its signer must be `signer`'s key). */
	keyhive?: KeyhiveAccess;
	/** Runs after close, e.g. to write back the keyhive the docs were opened with. */
	onClose?: () => Promise<void>;
};

/** How a keyhive sync with the server went. */
export type KeyhiveSync = { ok: boolean; ingested: boolean; error?: string };

export type SyncReport = {
	online: boolean;
	error?: string;
	connectMs?: number;
	synced: number;
	unsynced: AutomergeUrl[];
};

type Entry = { doc: A.Doc<unknown>; dirty: boolean; touched: boolean };
// one per keyhive frame Subduction handles; a round is several
type KeyhiveOutcome = { ingested: boolean; confirmed: boolean; at: number };

// a keyhive round is over once its frames stop coming for this long
const KEYHIVE_QUIET_MS = 300;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
type Result = { ok: boolean; received: boolean; error?: string };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const bare = (id: DocumentId) => stringifyAutomergeUrl(id);

function concat(chunks: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
	let at = 0;
	for (const c of chunks) {
		out.set(c, at);
		at += c.length;
	}
	return out;
}

// runs at most n of the given tasks at once
export function limiter(n: number) {
	let active = 0;
	const queue: (() => void)[] = [];
	return async <T>(task: () => Promise<T>): Promise<T> => {
		if (active < n) active++;
		else await new Promise<void>(resolve => queue.push(resolve));
		try {
			return await task();
		} finally {
			const next = queue.shift();
			if (next) next();
			else active--;
		}
	};
}

type Connection = { peer?: PeerId; error?: string; connectMs?: number };

async function connect(node: Subduction, server: string): Promise<Connection> {
	const start = performance.now();
	const signal = AbortSignal.timeout(TIMEOUT_MS);
	const timedOut = () => new Error(`timed out connecting to ${server}`);
	try {
		const transport = await openWebSocket(server, signal).catch(e => {
			throw signal.aborted ? timedOut() : e;
		});
		const handshake = node.connectTransport(transport, { serviceName: new URL(server).host });
		const timeout = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(timedOut()), { once: true }));
		// whichever loses the race settles unobserved
		handshake.catch(() => {});
		timeout.catch(() => {});
		const peer = await Promise.race([handshake, timeout]).catch(async e => {
			await transport.disconnect();
			throw e;
		});
		return { peer, connectMs: Math.round(performance.now() - start) };
	} catch (e) {
		debug("offline: %s", message(e));
		return { error: message(e) };
	}
}

export class Docs {
	private entries = new Map<DocumentId, Entry>();
	private loading = new Map<DocumentId, Promise<Entry>>();
	private results = new Map<DocumentId, Result>();
	// the fragment heads each doc's server holds as loose commits (see layout)
	private sent = new Map<DocumentId, Set<string>>();
	// docs with a fragment held back until its head reaches the server
	private waiting = new Set<DocumentId>();
	private limit = limiter(16);
	// set once the server leaves a keyhive round unanswered: it doesn't run keyhive
	private keyhiveError?: string;

	private constructor(
		readonly node: Subduction,
		private options: DocsOptions,
		private connection: Connection,
		private outcomes: KeyhiveOutcome[],
	) {}

	static async open(options: DocsOptions): Promise<Docs> {
		if (!/subduction/.test(process.env.DEBUG ?? "")) setSubductionLogLevel("error");
		const outcomes: KeyhiveOutcome[] = [];
		const node = new Subduction({
			signer: options.signer,
			storage: options.storage,
			keyhive: options.keyhive,
			onKeyhiveOutcome: options.keyhive
				? (_peer, ingested, confirmed) => outcomes.push({ ingested, confirmed, at: performance.now() })
				: undefined,
		});
		const docs = new Docs(node, options, options.server ? await connect(node, options.server) : {}, outcomes);
		// pull membership and keys before anything is decrypted or written
		if (options.keyhive && docs.online) {
			const r = await docs.syncKeyhive();
			if (!r.ok) debug("initial keyhive sync: %s", r.error);
		}
		return docs;
	}

	/**
	 * Sync keyhive with the server until a round moves nothing either way. Each round is a
	 * full comparison, which the server always answers (a digest check between peers in sync
	 * gets no reply, so there'd be nothing to wait for). Subduction only starts the round; it
	 * is over once its frames stop arriving.
	 *
	 * A round the server took something new in from is followed by another: it chose what to
	 * send before taking that in, and what we sent can open more to us (a published key's
	 * holder becomes one in the server's eyes only once it has the holder's delegation).
	 */
	async syncKeyhive(): Promise<KeyhiveSync> {
		const peer = this.peer;
		if (!this.options.keyhive) return { ok: true, ingested: false };
		if (!peer) return { ok: false, ingested: false, error: "offline" };
		if (this.keyhiveError) return { ok: false, ingested: false, error: this.keyhiveError };
		let ingested = false;
		for (let round = 0; round < SYNC_ROUNDS; round++) {
			const from = this.outcomes.length;
			const start = performance.now();
			try {
				await this.node.fullSyncKeyhiveWithPeer(peer);
			} catch (e) {
				return { ok: false, ingested, error: message(e) };
			}
			for (;;) {
				await sleep(50);
				const now = performance.now();
				const last = this.outcomes.at(-1);
				if (this.outcomes.length > from && last && now - last.at >= KEYHIVE_QUIET_MS) break;
				if (now - start >= TIMEOUT_MS) {
					if (this.outcomes.length === from) this.keyhiveError = "the server didn't answer the keyhive sync";
					return { ok: false, ingested, error: this.keyhiveError ?? "the keyhive sync timed out" };
				}
			}
			const frames = this.outcomes.slice(from);
			debug("keyhive round %d: %s", round, frames.map(o => `${o.ingested ? "I" : "-"}${o.confirmed ? "C" : "-"}`).join(","));
			if (!frames.some(o => o.ingested || o.confirmed)) return { ok: true, ingested };
			ingested ||= frames.some(o => o.ingested);
		}
		return { ok: true, ingested };
	}

	/** Automerge's updateText, for use inside `change` by code (such as a custom shape) that can't import pushwork's Automerge. */
	readonly updateText = A.updateText;

	get peer(): PeerId | undefined {
		return this.connection.peer;
	}

	get online(): boolean {
		return this.peer !== undefined;
	}

	async find<T>(url: AutomergeUrl): Promise<A.Doc<T>> {
		const { documentId, heads } = parseAutomergeUrl(url);
		const entry = await this.entry(documentId);
		if (!heads) return entry.doc as A.Doc<T>;
		if (!A.hasHeads(entry.doc, heads) && this.online && !this.results.has(documentId)) {
			await this.syncDoc(documentId);
		}
		if (!A.hasHeads(entry.doc, heads)) throw new Error(`heads not found: ${url}`);
		return A.view(entry.doc, heads) as A.Doc<T>;
	}

	async create<T>(init: T): Promise<AutomergeUrl> {
		const id = (await this.options.newId?.()) ?? newDocumentId();
		const doc = Object.keys(init as object).length
			? A.from(init as Record<string, unknown>)
			: A.emptyChange(A.init());
		this.entries.set(id, { doc, dirty: true, touched: false });
		return bare(id);
	}

	/** Add an empty change to a document, so it has one encrypted under the current keys. */
	async touch(url: AutomergeUrl): Promise<void> {
		const entry = await this.entry(parseAutomergeUrl(url).documentId);
		entry.doc = A.emptyChange(entry.doc);
		entry.dirty = true;
	}

	async change<T>(url: AutomergeUrl, fn: A.ChangeFn<T>): Promise<void> {
		const { documentId, heads } = parseAutomergeUrl(url);
		if (heads) throw new Error(`cannot change a pinned url: ${url}`);
		const entry = await this.entry(documentId);
		const before = A.getHeads(entry.doc).join();
		entry.doc = A.change(entry.doc as A.Doc<T>, fn);
		if (A.getHeads(entry.doc).join() !== before) entry.dirty = true;
	}

	async heads(url: AutomergeUrl): Promise<string[]> {
		return A.getHeads(await this.find(url));
	}

	async pin(url: AutomergeUrl): Promise<AutomergeUrl> {
		const { documentId } = parseAutomergeUrl(url);
		return stringifyAutomergeUrl(documentId, A.getHeads((await this.entry(documentId)).doc));
	}

	urls(): AutomergeUrl[] {
		return [...this.entries.keys()].map(bare);
	}

	async save(): Promise<void> {
		const dirty = [...this.entries].filter(([, e]) => e.dirty);
		await Promise.all(
			dirty.map(([id, entry]) =>
				this.limit(async () => {
					entry.dirty = false;
					entry.touched = true;
					await this.write(id, entry.doc);
				}),
			),
		);
	}

	async sync(urls = this.urls()): Promise<SyncReport> {
		if (!this.online) return this.report();
		await this.save();
		// the server accepts a doc's writes only once it has the membership that allows them
		if (this.options.keyhive) {
			const r = await this.syncKeyhive();
			if (!r.ok) debug("keyhive sync before docs: %s", r.error);
		}
		const ids = urls.map(url => parseAutomergeUrl(url).documentId);
		await Promise.all(ids.map(id => this.syncDoc(id)));
		// a fragment held back until its head reached the server (see write) can go now
		const held = ids.filter(id => this.waiting.has(id) && this.results.get(id)?.ok);
		for (const id of held) {
			const entry = this.entries.get(id);
			if (entry) entry.dirty = true;
		}
		if (held.length) {
			await this.save();
			await Promise.all(held.map(id => this.syncDoc(id)));
		}
		return this.report();
	}

	/** Whether this session's last sync of `url` finished with nothing left to move either way. */
	pulled(url: AutomergeUrl): boolean {
		return this.results.get(parseAutomergeUrl(url).documentId)?.ok ?? false;
	}

	report(): SyncReport {
		const unsynced = [...this.results].filter(([, r]) => !r.ok).map(([id]) => bare(id));
		return {
			online: this.online,
			error: this.connection.error,
			connectMs: this.connection.connectMs,
			synced: this.results.size - unsynced.length,
			unsynced,
		};
	}

	// whatever fails, the node is closed and onClose runs (it writes the keyhive archive back)
	async close(): Promise<void> {
		try {
			await this.save();
			for (const [id, entry] of this.entries) {
				if (entry.touched) await this.compact(id, entry.doc);
			}
		} finally {
			try {
				await this.node.close();
				this.node.free();
			} finally {
				await this.options.onClose?.();
			}
		}
	}

	private entry(id: DocumentId): Promise<Entry> {
		const cached = this.entries.get(id);
		if (cached) return Promise.resolve(cached);
		let pending = this.loading.get(id);
		if (!pending) {
			pending = this.load(id).finally(() => this.loading.delete(id));
			this.loading.set(id, pending);
		}
		return pending;
	}

	private async load(id: DocumentId): Promise<Entry> {
		let doc = await this.read(id);
		if (!doc && this.online) {
			await this.syncDoc(id);
			doc = await this.read(id);
		}
		if (!doc) throw new Error(`document not found: ${bare(id)}`);
		const entry = { doc, dirty: false, touched: this.results.get(id)?.received ?? false };
		this.entries.set(id, entry);
		return entry;
	}

	private async read(id: DocumentId): Promise<A.Doc<unknown> | undefined> {
		const blobs = await this.blobs(id);
		if (!blobs.length) return undefined;
		return A.loadIncremental(A.init(), concat(blobs));
	}

	// read storage directly (not getBlobs) so the codec can see each blob's id
	private async blobs(id: DocumentId): Promise<Uint8Array[]> {
		const sid = toSedimentreeId(id);
		const { storage, codec } = this.options;
		const { commits, fragments } = await this.onDisk(sid);
		const load = (ids: CommitId[], one: (sid: SedimentreeId, head: CommitId) => Promise<{ blob: Uint8Array } | null>) =>
			Promise.all(ids.map(async head => [head, (await one.call(storage, sid, head))?.blob] as const));
		const all = [...(await load(commits, storage.loadCommit)), ...(await load(fragments, storage.loadFragment))];
		const items = all.filter((item): item is readonly [CommitId, Uint8Array] => item[1] !== undefined);
		if (!codec) return items.map(([, blob]) => blob);
		return codec.decode(id, items);
	}

	private async onDisk(sid: SedimentreeId) {
		const { storage } = this.options;
		const [commits, fragments] = await Promise.all([storage.listCommitIds(sid), storage.listFragmentIds(sid)]);
		return { commits, fragments, commitIds: new Set(commits), fragmentIds: new Set(fragments) };
	}

	// What to store for a doc: its loose commits, and the fragments it can store whole.
	// Subduction never sends a peer the children of a fragment head it holds (upstream bug),
	// so a fragment that ends at a head is stored as loose commits until the head has children.
	// A server only sees that a fragment covers the loose commits before it when it holds the
	// fragment's head and the commits before it, linked up as loose commits; otherwise it keeps
	// them for good, loads them all, and sends them back to every peer that has compacted them
	// away. But a node that holds a fragment never offers its head, and a server that holds a
	// fragment never asks for it, so every fragment's head is stored as a loose commit too, and
	// a fragment is stored as loose commits until its head has reached the server. Without a
	// server there is nothing to wait for.
	private layout(id: DocumentId, doc: A.Doc<unknown>, fragmentIds: Set<string>) {
		const heads = A.getHeads(doc);
		const sent = this.sent.get(id);
		const ready = (m: A.FragmentMeta) => !this.options.server || (sent?.has(m.head) ?? false);
		const levels = A.getFragmentMetadata(doc, { start: 1 });
		const whole = (m: A.FragmentMeta) => !heads.includes(m.head) && (fragmentIds.has(m.head) || ready(m));
		const fragments = levels.filter(whole);
		const covered = new Set(fragments.flatMap(m => m.members));
		const deferred = levels.filter(m => !whole(m)).flatMap(m => m.members);
		const loose = [...new Set([...deferred.filter(h => !covered.has(h)), ...levels.map(m => m.head)])].map(h => ({
			head: h,
			level: 0,
			boundary: A.inspectChange(doc, h)!.deps,
			checkpoints: [],
			members: [h],
		}));
		const held = levels.some(m => !heads.includes(m.head) && !whole(m));
		return { commits: [...A.getFragmentMetadata(doc, 0), ...loose], fragments, held };
	}

	private async write(id: DocumentId, doc: A.Doc<unknown>) {
		const sid = toSedimentreeId(id);
		const { commitIds, fragmentIds } = await this.onDisk(sid);
		await this.loadSent(id);
		const layout = this.layout(id, doc, fragmentIds);
		const commits = layout.commits.filter(m => !commitIds.has(m.head));
		const fragments = layout.fragments.filter(m => !fragmentIds.has(m.head));
		if (layout.held) this.waiting.add(id);
		else this.waiting.delete(id);
		const encode = async (metas: A.FragmentMeta[]) => {
			const bytes = A.bundleFragmentMetadata(doc, metas);
			const { codec } = this.options;
			if (!codec) return bytes;
			return Promise.all(bytes.map((b, i) => codec.encode(id, metas[i].head, metas[i].boundary, b)));
		};
		const [commitBytes, fragmentBytes] = await Promise.all([encode(commits), encode(fragments)]);
		await this.node.add(
			sid,
			{
				commits: commits.map((m, i) => ({ head: m.head, parents: m.boundary, blob: commitBytes[i] })),
				fragments: fragments.map((m, i) => ({
					head: m.head,
					boundary: m.boundary,
					checkpoints: m.checkpoints.map(checkpoint),
					blob: fragmentBytes[i],
				})),
			},
			{ sync: "localOnly" },
		);
	}

	// synced means a round where nothing moved either way; a server that keeps asking is refusing our writes.
	private syncDoc(id: DocumentId): Promise<Result> {
		return this.limit(async () => {
			const sid = toSedimentreeId(id);
			const result: Result = { ok: false, received: false };
			for (let round = 0; round < SYNC_ROUNDS; round++) {
				// what was on disk before the round, so a save during it isn't counted as sent
				const before = await this.onDisk(sid);
				const r = await this.node.syncWithPeer(this.peer!, sid, SYNC_OPTIONS);
				debug("round %d %s %o", round, bare(id), { ok: r.success, sent: r.stats.totalSent, recv: r.stats.totalReceived, remote: r.stats.remoteHeads.length, errs: r.transportErrors });
				if (!r.success) {
					result.error = r.transportErrors[0]?.message ?? "not authorized / not found";
					break;
				}
				result.received ||= r.stats.totalReceived > 0;
				if (r.stats.totalSent === 0 && r.stats.totalReceived === 0) {
					await this.markSent(id, before);
					if (!(await this.hasHeads(id, r.stats.remoteHeads))) {
						result.error = "remote heads not found";
						break;
					}
					result.ok = true;
					break;
				}
			}
			if (!result.ok) debug("unsynced %s: %s", bare(id), result.error ?? "server kept requesting");
			const entry = this.entries.get(id);
			if (result.received && entry) {
				// read entry.doc after the await: a change made meanwhile is kept
				const blobs = concat(await this.blobs(id));
				entry.doc = A.loadIncremental(entry.doc, blobs);
				entry.touched = true;
			}
			this.results.set(id, result);
			return result;
		});
	}

	private async loadSent(id: DocumentId) {
		const { storage, server } = this.options;
		if (this.sent.has(id) || !server) return;
		const heads = remembersSent(storage) ? await storage.loadSent(toSedimentreeId(id), server) : [];
		this.sent.set(id, new Set(heads));
	}

	// After a quiet round the server holds every loose commit that was on disk before it. Only a
	// commit whose hash starts with a zero byte can head a fragment, and once its fragment is
	// stored there is nothing left to wait for, so only those still waiting are kept.
	private async markSent(id: DocumentId, disk: { commitIds: Set<string>; fragmentIds: Set<string> }) {
		const { storage, server } = this.options;
		await this.loadSent(id);
		const old = this.sent.get(id)!;
		const heads = [...old, ...disk.commitIds].filter(h => h.startsWith("00") && !disk.fragmentIds.has(h));
		const next = new Set(heads);
		this.sent.set(id, next);
		if (remembersSent(storage) && (next.size !== old.size || [...next].some(h => !old.has(h)))) {
			await storage.saveSent(toSedimentreeId(id), server!, [...next].sort());
		}
	}

	// Stored ids answer without decoding; a head inside a fragment needs the doc.
	private async hasHeads(id: DocumentId, heads: CommitId[]): Promise<boolean> {
		const { commitIds, fragmentIds } = await this.onDisk(toSedimentreeId(id));
		if (heads.every(h => commitIds.has(h) || fragmentIds.has(h))) return true;
		const doc = await this.read(id);
		return !!doc && A.hasHeads(doc, heads);
	}

	// Delete what the doc's layout no longer stores, once everything it does store is on disk.
	private async compact(id: DocumentId, doc: A.Doc<unknown>) {
		const sid = toSedimentreeId(id);
		const { storage } = this.options;
		const { commits, fragments, commitIds, fragmentIds } = await this.onDisk(sid);
		await this.loadSent(id);
		const layout = this.layout(id, doc, fragmentIds);
		if (!layout.commits.every(m => commitIds.has(m.head))) return;
		if (!layout.fragments.every(m => fragmentIds.has(m.head))) return;
		const live = new Set([...layout.commits, ...layout.fragments].map(m => m.head));
		const stale = (c: CommitId) => !live.has(c) && A.hasHeads(doc, [c]);
		for (const c of commits) if (stale(c)) await storage.deleteCommit(sid, c);
		for (const f of fragments) if (stale(f)) await storage.deleteFragment(sid, f);
	}
}
