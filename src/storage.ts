// SedimentreeStorage in the on-disk layout of the Rust crate sedimentree_fs_storage 0.16:
//   root/trees/{hex id[0..2]}/{hex id[2..32]}/{commits|fragments}/{hex id}/{hex digest}.meta|.blob
import * as fs from "fs/promises";
import * as path from "path";
import { blake3 } from "@noble/hashes/blake3.js";
import { log } from "./log.js";
import type {
	CommitId,
	SedimentreeId,
	SedimentreeStorage,
	StoredCommit,
	StoredFragment,
} from "@automerge/automerge-subduction";

const debug = log("storage");
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const isId = (name: string) => /^[0-9a-f]{64}$/.test(name);

type Stored = { signed: Uint8Array; blob: Uint8Array };
type CommitRecord = { commitId: CommitId; signedCommit: Uint8Array; blob: Uint8Array };
type FragmentRecord = { fragmentHead: CommitId; signedFragment: Uint8Array; blob: Uint8Array };

// Signed<T> is schema(4) | issuer(32) | fields | signature(64); files are named by blake3(schema | fields).
// The Rust crate reads the smallest complete stem without checking it, so the name only matters for dedup.
function payloadDigest(signed: Uint8Array): string {
	const payload = new Uint8Array(signed.length - 96);
	payload.set(signed.subarray(0, 4));
	payload.set(signed.subarray(36, signed.length - 64), 4);
	return hex(blake3(payload));
}

async function names(dir: string): Promise<string[]> {
	return fs.readdir(dir).catch(e => {
		if (e.code === "ENOENT") return [];
		throw e;
	});
}

async function size(file: string): Promise<number> {
	return fs.stat(file).then(
		s => s.size,
		e => {
			if (e.code === "ENOENT") return -1;
			throw e;
		},
	);
}

// Windows can't open a directory to sync it, and NTFS journals the renames anyway
async function fsyncDir(dir: string) {
	if (process.platform === "win32") return;
	const handle = await fs.open(dir, "r");
	await handle.sync().finally(() => handle.close());
}

async function writeSynced(file: string, data: Uint8Array) {
	const handle = await fs.open(file, "w");
	await handle
		.writeFile(data)
		.then(() => handle.sync())
		.finally(() => handle.close());
}

// Subduction 0.23 fails a whole load on a record it can't decode, so, like the Rust crate,
// skip one that isn't a signed sedimentree record ("ST" magic) carrying its blob's digest.
function intact(meta: Uint8Array, blob: Uint8Array): boolean {
	if (meta.length < 100 || meta[0] !== 0x53 || meta[1] !== 0x54) return false;
	return Buffer.from(meta).indexOf(Buffer.from(blake3(blob))) >= 0;
}

// the smallest stem with both a .meta and a .blob
async function stem(dir: string): Promise<string | undefined> {
	const files = await names(dir);
	return files
		.filter(f => f.endsWith(".meta") && files.includes(f.slice(0, -5) + ".blob"))
		.map(f => f.slice(0, -5))
		.sort()[0];
}

let nonce = 0;

/** Remembers, across runs, which fragment heads a server holds (see Docs.layout). */
export type SentStorage = {
	loadSent(id: SedimentreeId, server: string): Promise<string[]>;
	saveSent(id: SedimentreeId, server: string, heads: string[]): Promise<void>;
};

export const remembersSent = (storage: SedimentreeStorage): storage is SedimentreeStorage & SentStorage =>
	"loadSent" in storage && "saveSent" in storage;

export class FsStorage implements SedimentreeStorage, SentStorage {
	private constructor(readonly root: string) {}

	static async open(root: string): Promise<FsStorage> {
		await fs.mkdir(path.join(root, "trees"), { recursive: true });
		return new FsStorage(root);
	}

	private tree(id: SedimentreeId) {
		return path.join(this.root, "trees", id.slice(0, 4), id.slice(4));
	}

	private commits(id: SedimentreeId) {
		return path.join(this.tree(id), "commits");
	}

	private fragments(id: SedimentreeId) {
		return path.join(this.tree(id), "fragments");
	}

	// outside trees/, so the layout stays the Rust crate's
	private sentFile(id: SedimentreeId) {
		return path.join(this.root, "sent", id);
	}

	// the first line is the server
	async loadSent(id: SedimentreeId, server: string): Promise<string[]> {
		const text = await fs.readFile(this.sentFile(id), "utf8").catch(e => {
			if (e.code === "ENOENT") return "";
			throw e;
		});
		const [from, ...heads] = text.split("\n").filter(Boolean);
		return from === server ? heads.filter(isId) : [];
	}

	async saveSent(id: SedimentreeId, server: string, heads: string[]) {
		const file = this.sentFile(id);
		await fs.mkdir(path.dirname(file), { recursive: true });
		const tmp = `${file}.${process.pid}-${nonce++}.tmp`;
		await writeSynced(tmp, new TextEncoder().encode([server, ...heads].join("\n") + "\n"));
		await fs.rename(tmp, file);
	}

	// the blob is renamed into place before the meta: a .meta means the pair is complete
	private async writePair(dir: string, meta: Uint8Array, blob: Uint8Array) {
		const file = path.join(dir, payloadDigest(meta));
		if ((await size(`${file}.meta`)) === meta.length && (await size(`${file}.blob`)) === blob.length) return;
		await fs.mkdir(dir, { recursive: true });
		const tmp = `${file}.${process.pid}-${nonce++}`;
		await writeSynced(`${tmp}.blob.tmp`, blob);
		await writeSynced(`${tmp}.meta.tmp`, meta);
		await fs.rename(`${tmp}.blob.tmp`, `${file}.blob`);
		await fs.rename(`${tmp}.meta.tmp`, `${file}.meta`);
		await fsyncDir(dir);
		await fsyncDir(path.dirname(dir));
	}

	private async read(dir: string): Promise<Stored | null> {
		const found = await stem(dir);
		if (found === undefined) return null;
		const file = path.join(dir, found);
		const [signed, blob] = await Promise.all([fs.readFile(`${file}.meta`), fs.readFile(`${file}.blob`)]);
		if (intact(signed, blob)) return { signed: new Uint8Array(signed), blob: new Uint8Array(blob) };
		debug("skipping %s: not a record of its blob", dir);
		return null;
	}

	// only ids with a complete pair: an interrupted write leaves an empty directory behind
	private async listIds(dir: string): Promise<CommitId[]> {
		const ids = (await names(dir)).filter(isId);
		const complete = await Promise.all(ids.map(async name => (await stem(path.join(dir, name))) !== undefined));
		return ids.filter((_, i) => complete[i]);
	}

	private async readAll(dir: string): Promise<Stored[]> {
		const items = await Promise.all((await names(dir)).filter(isId).map(name => this.read(path.join(dir, name))));
		return items.filter(item => item !== null);
	}

	private async clear(dir: string) {
		await fs.rm(dir, { recursive: true, force: true });
		await fs.mkdir(dir, { recursive: true });
	}

	async saveSedimentreeId(id: SedimentreeId) {
		await fs.mkdir(this.commits(id), { recursive: true });
		await fs.mkdir(this.fragments(id), { recursive: true });
	}

	async deleteSedimentreeId(id: SedimentreeId) {
		await fs.rm(this.tree(id), { recursive: true, force: true });
		await fs.rm(this.sentFile(id), { force: true });
	}

	async containsSedimentreeId(id: SedimentreeId) {
		return (await size(this.tree(id))) >= 0;
	}

	async loadAllSedimentreeIds(): Promise<SedimentreeId[]> {
		const trees = path.join(this.root, "trees");
		const ids: SedimentreeId[] = [];
		for (const bucket of await names(trees)) {
			for (const leaf of await names(path.join(trees, bucket))) {
				if (isId(bucket + leaf)) ids.push(bucket + leaf);
			}
		}
		return ids;
	}

	async saveCommit(id: SedimentreeId, head: CommitId, signed: Uint8Array, blob: Uint8Array) {
		await this.writePair(path.join(this.commits(id), head), signed.slice(), blob.slice());
		await this.saveSedimentreeId(id);
	}

	loadCommit(id: SedimentreeId, head: CommitId): Promise<StoredCommit | null> {
		return this.read(path.join(this.commits(id), head));
	}

	listCommitIds(id: SedimentreeId) {
		return this.listIds(this.commits(id));
	}

	loadAllCommits(id: SedimentreeId): Promise<StoredCommit[]> {
		return this.readAll(this.commits(id));
	}

	// exactly the records loadAllCommits returns, so the blob is still read to check it
	async loadAllCommitMetas(id: SedimentreeId): Promise<Uint8Array[]> {
		return (await this.readAll(this.commits(id))).map(r => r.signed);
	}

	async deleteCommit(id: SedimentreeId, head: CommitId) {
		await fs.rm(path.join(this.commits(id), head), { recursive: true, force: true });
	}

	deleteAllCommits(id: SedimentreeId) {
		return this.clear(this.commits(id));
	}

	async saveFragment(id: SedimentreeId, head: CommitId, signed: Uint8Array, blob: Uint8Array) {
		await this.writePair(path.join(this.fragments(id), head), signed.slice(), blob.slice());
		await this.saveSedimentreeId(id);
	}

	loadFragment(id: SedimentreeId, head: CommitId): Promise<StoredFragment | null> {
		return this.read(path.join(this.fragments(id), head));
	}

	listFragmentIds(id: SedimentreeId) {
		return this.listIds(this.fragments(id));
	}

	loadAllFragments(id: SedimentreeId): Promise<StoredFragment[]> {
		return this.readAll(this.fragments(id));
	}

	async loadAllFragmentMetas(id: SedimentreeId): Promise<Uint8Array[]> {
		return (await this.readAll(this.fragments(id))).map(r => r.signed);
	}

	async deleteFragment(id: SedimentreeId, head: CommitId) {
		await fs.rm(path.join(this.fragments(id), head), { recursive: true, force: true });
	}

	deleteAllFragments(id: SedimentreeId) {
		return this.clear(this.fragments(id));
	}

	async saveBatchAll(id: SedimentreeId, commits: CommitRecord[], fragments: FragmentRecord[]) {
		// copy before the first await
		const items = [
			...commits.map(c => [path.join(this.commits(id), c.commitId), c.signedCommit.slice(), c.blob.slice()] as const),
			...fragments.map(f => [path.join(this.fragments(id), f.fragmentHead), f.signedFragment.slice(), f.blob.slice()] as const),
		];
		await Promise.all(items.map(([dir, meta, blob]) => this.writePair(dir, meta, blob)));
		await this.saveSedimentreeId(id);
		return items.length;
	}
}
