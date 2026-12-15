// Keyhive for protected repos: one keyhive per machine, shared by every repo.
//
//   ~/.pushwork/key            signs for keyhive and for Subduction, so a peer's keyhive id is its peer id
//   ~/.pushwork/hive/archive   the keyhive state, written back on close by the one command holding its lock
//
// Subduction runs the keyhive sync protocol itself (its `keyhive` option); this module
// hands it a KeyhiveAccess over the hive, and fetches the server's contact card, which
// subduction servers serve at /keyhive/contact-card.

import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import type { KeyhiveAccess } from "@automerge/automerge-subduction";
import { Archive, CiphertextStore, ContactCard, Identifier, Keyhive, Signer } from "@keyhive/keyhive";
import { log } from "./log";

const debug = log("keyhive");

/** Runs keyhive calls one at a time: Subduction's calls on the hive aren't serialized against ours. */
export type Serial = <T>(f: () => Promise<T>) => Promise<T>;

export function serial(): Serial {
	let tail: Promise<unknown> = Promise.resolve();
	return f => {
		const run = tail.then(f);
		tail = run.catch(() => {});
		return run;
	};
}

export const archiveFile = () => path.join(os.homedir(), ".pushwork", "hive", "archive");

export type Hive = {
	keyhive: Keyhive;
	run: Serial;
	/** This hive's keyhive id: its signing key's verifying key. */
	id: Uint8Array;
	/** For Subduction's `keyhive` option. */
	access: KeyhiveAccess;
	/** The Anyone groups of the published keys imported, whose ops go to every peer (see `access`). */
	apps: Identifier[];
	/** Write the archive back (unless opened as a reader) and release the lock. */
	close(): Promise<void>;
};

/**
 * Open this machine's keyhive. A writer holds the archive's lock from open to close and
 * writes the whole archive back on close; a reader (`status`, `diff`, …) does neither.
 */
export async function openHive(seed: Uint8Array, { reader = false, file = archiveFile() } = {}): Promise<Hive> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	const unlock = reader ? undefined : await lock(file);
	try {
		const signer = Signer.memorySignerFromBytes(seed);
		const store = CiphertextStore.newInMemory();
		const bytes = await fs.readFile(file).catch(e => {
			if (e.code === "ENOENT") return null;
			throw e;
		});
		const keyhive = bytes
			? await new Archive(new Uint8Array(bytes)).tryToKeyhive(store, signer, () => {})
			: await Keyhive.init(signer, store, () => {});
		const run = serial();
		const header = (await keyhive.toArchive()).toBytes().slice(0, ARCHIVE_HEADER);
		let closed = false;
		const apps: Identifier[] = [];
		return {
			keyhive,
			run,
			id: keyhive.id.toBytes(),
			access: access(keyhive, run, header, apps),
			apps,
			async close() {
				if (closed) return;
				closed = true;
				if (!unlock) return;
				try {
					const tmp = `${file}.${process.pid}.tmp`;
					await fs.writeFile(tmp, (await run(() => keyhive.toArchive())).toBytes(), { mode: 0o600 });
					await fs.rename(tmp, file);
				} finally {
					await unlock();
				}
			},
		};
	} catch (e) {
		await unlock?.();
		throw e;
	}
}

/** A keyhive with no archive or lock, for tests and test servers. */
export async function inMemoryHive(seed: Uint8Array = crypto.getRandomValues(new Uint8Array(32))): Promise<Hive> {
	const keyhive = await Keyhive.init(Signer.memorySignerFromBytes(seed), CiphertextStore.newInMemory(), () => {});
	const run = serial();
	const header = (await keyhive.toArchive()).toBytes().slice(0, ARCHIVE_HEADER);
	const apps: Identifier[] = [];
	return { keyhive, run, id: keyhive.id.toBytes(), access: access(keyhive, run, header, apps), apps, close: async () => {} };
}

// An archive starts with a 4-byte magic and a format byte (subduction_keyhive's native
// `is_current_archive` checks the same).
const ARCHIVE_HEADER = 5;

/**
 * The hive as Subduction's keyhive protocol uses it: everything is bytes, and every call
 * goes through `run`.
 *
 * A peer is sent the events keyhive picks for it, and the ops of every app's Anyone this hive
 * holds a key for. A server learns of a holder's import only that way: before it has the
 * repo, the holder doesn't know the server is in Anyone. Those ops are public, as the key is.
 */
function access(keyhive: Keyhive, run: Serial, header: Uint8Array, apps: Identifier[]): KeyhiveAccess {
	const principal = (id: Uint8Array) => keyhive.getPrincipal(new Identifier(id));
	return {
		id: () => keyhive.id.toBytes(),
		contactCard: () => run(async () => (await keyhive.contactCard()).toBytes()),
		totalOps: () => run(async () => BigInt((await keyhive.stats()).totalOps)),
		pendingEventHashes: () => run(async () => [...(await keyhive.pendingEventHashes())] as Uint8Array[]),
		isKnownAgent: id => run(() => keyhive.hasAgent(new Identifier(id))),
		// called for both sides of a pair on every sync request: answer from keyhive's cache
		eventsForAgent: id =>
			run(async () => {
				const events = await keyhive.cachedEventsForAgent(await principal(id));
				for (const app of apps) {
					for (const [k, v] of await keyhive.cachedEventsForAgent(await keyhive.getPrincipal(app))) events.set(k, v);
				}
				return events;
			}),
		signBytes: payload => run(async () => (await keyhive.trySign(payload)).toBytes()),
		ingestEvents: events => run(async () => (await keyhive.ingestEventsBytes(events)) as Uint8Array[]),
		receiveContactCard: card =>
			run(async () => {
				await keyhive.receiveContactCard(ContactCard.fromBytes(card));
				// a card's bytes are its prekey op's KH frame, which is the event wanted back
				return card;
			}),
		toArchive: () => run(async () => (await keyhive.toArchive()).toBytes()),
		isCurrentArchive: archive => archive.length >= ARCHIVE_HEADER && header.every((b, i) => archive[i] === b),
		ingestArchive: archive => run(() => keyhive.ingestArchive(new Archive(archive))),
	};
}

/** Where a sync server serves its keyhive contact card: the same host, over http(s). */
export const contactCardUrl = (server: string) => {
	const url = new URL(server);
	url.protocol = url.protocol === "wss:" ? "https:" : "http:";
	url.pathname = "/keyhive/contact-card";
	url.search = "";
	return url.toString();
};

/** The sync server's keyhive contact card, fetched fresh each run. */
export async function fetchServerCard(server: string, timeoutMs = 10_000): Promise<ContactCard> {
	const url = contactCardUrl(server);
	const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) }).catch(e => {
		throw new Error(`could not fetch ${server}'s keyhive contact card from ${url}: ${e instanceof Error ? e.message : e}`);
	});
	if (!res.ok) throw new Error(`${server} has no keyhive contact card (${url}: HTTP ${res.status}); does it speak keyhive?`);
	const card = ContactCard.fromBytes(new Uint8Array(await res.arrayBuffer()));
	debug("server card %s from %s", Buffer.from(card.id.toBytes()).toString("hex").slice(0, 16), url);
	return card;
}

/** Make the server known to the hive (it's the relay members grant to). */
export async function receiveServerCard(hive: Hive, card: ContactCard): Promise<Identifier> {
	await hive.run(async () => {
		if (!(await hive.keyhive.hasIndividual(card.individualId))) await hive.keyhive.receiveContactCard(card);
	});
	return card.id;
}

const alive = (pid: number) => {
	try {
		return pid > 0 && process.kill(pid, 0);
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM";
	}
};

// `file.lock` holds the owner's pid; one left by a run that died is taken over
export async function lock(file: string): Promise<() => Promise<void>> {
	const lockFile = `${file}.lock`;
	const tmp = `${lockFile}.${process.pid}`;
	await fs.writeFile(tmp, String(process.pid));
	try {
		for (let stale = false; ; stale = true) {
			const taken = await fs.link(tmp, lockFile).then(
				() => true,
				e => {
					if (e.code === "EEXIST") return false;
					throw e;
				},
			);
			if (taken) return () => fs.rm(lockFile, { force: true });
			const pid = Number(await fs.readFile(lockFile, "utf8").catch(() => 0));
			const inUse = (owner: number) =>
				new Error(`${file} is in use by pushwork pid ${owner} (delete ${lockFile} if that process is gone)`);
			if (stale || alive(pid)) throw inUse(pid);
			// Take the stale lock by moving it aside: one process's rename wins. Another may have
			// taken it over since we read it, so check what was moved before discarding it.
			const aside = `${lockFile}.stale.${process.pid}`;
			const moved = await fs.rename(lockFile, aside).then(
				() => true,
				e => {
					if (e.code === "ENOENT") return false;
					throw e;
				},
			);
			if (moved) {
				const owner = Number(await fs.readFile(aside, "utf8").catch(() => 0));
				if (owner !== pid && alive(owner)) {
					await fs.link(aside, lockFile).catch(() => {});
					await fs.rm(aside, { force: true });
					throw inUse(owner);
				}
				await fs.rm(aside, { force: true });
			}
		}
	} finally {
		await fs.unlink(tmp);
	}
}
