import * as fs from "fs/promises";
import * as path from "path";
import { createMemoryStorage } from "@automerge/automerge-subduction";
import {
	addApp,
	type App,
	appAnyone,
	createApp,
	DEFAULT_PUBLIC_APP,
	importAppKeys,
	listApps,
	removeApp,
	retiredAnyones,
} from "./apps.js";
import { ATTRIBUTES_FILE, readAttributes } from "./attributes.js";
import {
	CONFIG_VERSION,
	configExists,
	type PushworkConfig,
	pushworkDir,
	readConfig,
	readOldConfig,
	storageDir,
	writeConfig,
} from "./config.js";
import { contactCard, listContacts } from "./contacts.js";
import { Docs, type SyncReport } from "./docs.js";
import { byteEq, type FileTree, walkDir, writeFileAtomic, writeFileMkdir } from "./fs-tree.js";
import { loadIgnore } from "./ignore.js";
import { loadSeed, signerFrom } from "./key.js";
import { fetchServerCard, type Hive, openHive, receiveServerCard } from "./keyhive.js";
import { log } from "./log.js";
import { decide, hasConflictMarkers } from "./merge.js";
import {
	type AccessLevel,
	canRead,
	canWrite,
	cardText,
	codec,
	createGroup,
	docId,
	groupDocs,
	groupOf,
	type Member,
	members,
	newIdIn,
	parseCard,
	setAccess,
	setMember,
} from "./protected.js";
import { loadCustomShape } from "./shapes/custom.js";
import {
	applyFileEntry,
	type File,
	installShape,
	isInArtifactDir,
	listShapes,
	makeFileEntry,
	normalizeArtifactDir,
	patchworkFolderShape,
	readFileEntry,
	removeShape,
	resolveShape,
	type Shape,
	type UnixFileEntry,
	vfsShape,
} from "./shapes/index.js";
import {
	appendSnarf,
	decodeBytes,
	encodeBytes,
	listSnarfs,
	type Snarf,
	takeSnarf,
} from "./snarf.js";
import { FsStorage } from "./storage.js";
import {
	type AutomergeUrl,
	type DocumentId,
	encodeHeads,
	isProtected,
	isValidAutomergeUrl,
	parseAutomergeUrl,
	stringifyAutomergeUrl,
	stripHeads,
} from "./url.js";
import { readUrlAttr, writeUrlAttrs } from "./xattr.js";

const dlog = log("pushwork");

export const DEFAULT_SERVER = "wss://subduction.sync.inkandswitch.com";

const DEFAULT_ARTIFACT_DIRECTORIES = ["dist"];

/** Called at phase boundaries of long operations so the CLI can show progress. */
export type Reporter = (phase: string) => void;
const noReport: Reporter = () => {};

/** Surfaces a non-fatal warning to the user. */
export type Warn = (message: string) => void;
const noWarn: Warn = () => {};

/** Whether a repo-relative posix path is an artifact (immutable, heads-pinned). */
type IsArtifact = (posixPath: string) => boolean;

type Files = Map<string, File>;

/** The server's verdict plus the root doc's heads (bs58check, as in URLs). */
export type SyncSummary = SyncReport & { url: AutomergeUrl; heads: string[] };

export type RepoSummary = {
	url: AutomergeUrl;
	files: number;
	sync: SyncSummary;
};

/** A sync's result: the server's verdict, plus the paths left in conflict. */
export type SyncResult = SyncSummary & { conflicts: string[] };

export type InitOpts = {
	dir: string;
	shape: string;
	artifactDirectories?: readonly string[];
	online?: boolean; // default: true
	syncServer?: string;
	/** Protect the repo with keyhive; the sync server gets `serverAccess` (default relay) on its group. */
	keyhive?: {
		serverAccess?: AccessLevel;
		/** Make it public to this app (default Patchwork): readable, or editable, by whoever has the app's key. */
		publicApp?: string;
		/** What the app's key holders may do; default read. They get no more than the app's key gives. */
		publicAccess?: PublicLevel;
	};
};

export type CloneOpts = {
	url: string;
	dir: string;
	shape: string;
	artifactDirectories?: readonly string[];
	syncServer?: string;
	// Asked whether to download and run the root doc's `.pushworkStrategy` as a
	// custom shape. Returning false (or omitting it) falls back to `shape`.
	onStrategyDoc?: (info: {
		url: AutomergeUrl;
		viewCode: () => string;
	}) => Promise<boolean> | boolean;
};

export type Diff = {
	added: string[];
	modified: string[];
	deleted: string[];
	renamed: { from: string; to: string }[];
};

export type Change = {
	path: string;
	kind: "added" | "modified" | "deleted" | "renamed";
	/** A renamed file's old path. */
	from?: string;
	before?: Uint8Array;
	after?: Uint8Array;
};

// A keyhive repo's docs are encrypted with this machine's hive, and new ones are made in
// the repo's group (unknown to a machine that can read the repo but not add to it).
type Protection = { hive: Hive; group?: string };

async function openDocs(root: string, server?: string, prot?: Protection): Promise<Docs> {
	try {
		return await Docs.open({
			storage: await FsStorage.open(storageDir(root)),
			signer: signerFrom(await loadSeed()),
			server,
			...(prot && {
				keyhive: prot.hive.access,
				codec: codec(prot.hive),
				newId: prot.group ? newIdIn(prot.hive, prot.group) : noGroup,
				onClose: () => prot.hive.close(),
			}),
		});
	} catch (e) {
		await prot?.hive.close();
		throw e;
	}
}

/** This machine's hive, with the keys of the apps it knows imported (the archive doesn't keep them). */
async function openMachineHive(opts: { reader?: boolean } = {}): Promise<Hive> {
	const hive = await openHive(await loadSeed(), opts);
	try {
		await importAppKeys(hive);
		return hive;
	} catch (e) {
		await hive.close();
		throw e;
	}
}

const noGroup = async (): Promise<never> => {
	throw new Error("this machine's keyhive doesn't know this repo's group, so it can't add files to it");
};

/**
 * This machine's hive, set up for a new keyhive repo: the repo's group, with the sync
 * server (its card fetched now) given `serverAccess` so it can store and forward.
 */
async function protectNewRepo(server: string | undefined, opts: NonNullable<InitOpts["keyhive"]>): Promise<Protection> {
	if (!server) throw new Error("--keyhive needs the sync server, which is given access to the repo's group; drop --offline");
	// before the hive's lock is taken: fails fast for an app this machine has no key for
	const anyone = opts.publicApp ? await appAnyone(opts.publicApp) : undefined;
	const hive = await openMachineHive();
	try {
		const relay = await receiveServerCard(hive, await fetchServerCard(server));
		const group = await createGroup(hive, relay, opts.serverAccess);
		if (anyone) await setAccess(hive, group, anyone, opts.publicAccess ?? "read");
		return { hive, group };
	} catch (e) {
		await hive.close();
		throw e;
	}
}

// A reader (status, diff, cut, …) changes no docs, so it leaves the keyhive archive alone.
async function openRepo(cwd: string, { online = false, reader = false } = {}) {
	const root = path.resolve(cwd);
	const config = await readConfig(root);
	const server = online ? (config.syncServer ?? DEFAULT_SERVER) : undefined;
	const rootId = parseAutomergeUrl(config.rootUrl).documentId;
	if (!isProtected(rootId)) return { root, config, docs: await openDocs(root, server) };
	const hive = await openMachineHive({ reader });
	const group = await groupOf(hive, rootId).catch(async e => {
		await hive.close();
		throw e;
	});
	const docs = await openDocs(root, server, { hive, group });
	// opening online synced keyhive, so a revocation has reached this hive by now
	if (docs.online && !(await canRead(hive, rootId))) {
		await docs.close();
		throw new Error("you no longer have access to this keyhive repo; the files here are left as they were");
	}
	return { root, config, docs, hive, group };
}

// A server can rebuild what it sends a peer in the background after taking something in
// from it (such as a key holder's delegation), so a clone that can't read yet syncs keyhive
// again a few times before taking no for an answer.
async function canReadSoon(docs: Docs, hive: Hive, id: DocumentId): Promise<boolean> {
	for (const wait of [0, 500, 1500, 3000]) {
		if (wait) {
			await new Promise(resolve => setTimeout(resolve, wait));
			await docs.syncKeyhive();
		}
		if (await canRead(hive, id)) return true;
	}
	return false;
}

// In a keyhive repo only those with edit access, who know its group, write.
async function writable(repo: { config: PushworkConfig; hive?: Hive; group?: string }): Promise<boolean> {
	if (!repo.hive) return true;
	return repo.group !== undefined && (await canWrite(repo.hive, parseAutomergeUrl(repo.config.rootUrl).documentId));
}

const READ_ONLY = "read-only repo: you can read it but not edit it";

// The tree as last saved, with every file's bytes. Offline; the caller calls close.
async function loadSavedTree(cwd: string) {
	const { root, config, docs } = await openRepo(cwd, { reader: true });
	const close = () => docs.close();
	try {
		const shape = await resolveShape(config.shape);
		const files = await readSaved(docs, shape, config.rootUrl);
		return { root, config, docs, shape, files, close };
	} catch (e) {
		await close();
		throw e;
	}
}

async function summarize(docs: Docs, url: AutomergeUrl): Promise<SyncSummary> {
	return { ...docs.report(), url, heads: encodeHeads(await docs.heads(url)) };
}

// A `.pushworkattributes` with artifact rules wins over config.json's artifactDirectories.
async function resolveIsArtifact(
	root: string,
	configDirs: readonly string[],
	warn: Warn = noWarn,
): Promise<IsArtifact> {
	const attrs = await readAttributes(root);
	if (attrs?.hasArtifactRules) {
		if (configDirs.length > 0) {
			warn(
				`${ATTRIBUTES_FILE} defines artifact paths and overrides ` +
					`artifactDirectories [${configDirs.join(", ")}] from .pushwork/config.json`,
			);
		}
		return (p) => attrs.isArtifact(p);
	}
	return (p) => isInArtifactDir(p, configDirs);
}

export async function init(
	opts: InitOpts,
	report: Reporter = noReport,
	warn: Warn = noWarn,
): Promise<RepoSummary> {
	const root = path.resolve(opts.dir);
	const online = opts.online ?? true;
	dlog("init root=%s shape=%s online=%s", root, opts.shape, online);
	if (await configExists(root)) {
		throw new Error(`pushwork already initialized at ${root}`);
	}
	// An existing `.pushworkattributes` is authoritative; keep config.json's list empty.
	const attrs = await readAttributes(root);
	if (attrs?.hasArtifactRules && opts.artifactDirectories?.length) {
		warn(
			`${ATTRIBUTES_FILE} defines artifact paths; ignoring --artifact-dir ` +
				`[${opts.artifactDirectories.join(", ")}]`,
		);
	}
	const artifactDirs = attrs?.hasArtifactRules
		? []
		: normalizeDirs(opts.artifactDirectories ?? DEFAULT_ARTIFACT_DIRECTORIES);
	const isArtifact: IsArtifact = attrs?.hasArtifactRules
		? (p) => attrs.isArtifact(p)
		: (p) => isInArtifactDir(p, artifactDirs);

	const server = online ? (opts.syncServer ?? DEFAULT_SERVER) : undefined;
	const docs = await openDocs(root, server, opts.keyhive && (await protectNewRepo(server, opts.keyhive)));
	try {
		const shape = await resolveShape(opts.shape);
		report("Reading working tree");
		const fsFiles = await walk(root);
		report(`Encoding ${plural(fsFiles.size, "file")}`);
		const url = await writeFiles(docs, shape, fsFiles, undefined, isArtifact, {
			title: path.basename(root) || undefined,
		});
		dlog("init root doc %s", url);
		if (docs.online) report(`Publishing ${plural(fsFiles.size, "file")} to the sync server`);
		await docs.sync();
		await writeConfig(root, {
			version: CONFIG_VERSION,
			rootUrl: url,
			shape: opts.shape,
			artifactDirectories: artifactDirs,
			...(opts.syncServer ? { syncServer: opts.syncServer } : {}),
		});
		// the disk is exactly what was just encoded
		const files = await readSaved(docs, shape, url);
		await writeUrlAttrs(root, files);
		await writeLastSync(root, await recordOf(docs, files));
		return { url, files: fsFiles.size, sync: await summarize(docs, url) };
	} finally {
		await docs.close();
	}
}

type Attach = "clone" | "track" | "merge";

// Sets up `opts.dir` to follow an existing url. clone makes the directory match
// it; track leaves the directory alone; merge writes the files only the url has.
async function attach(opts: CloneOpts, mode: Attach, report: Reporter): Promise<RepoSummary> {
	if (!isValidAutomergeUrl(opts.url)) {
		throw new Error(`invalid automerge URL: ${opts.url}`);
	}
	const url = stripHeads(opts.url);
	const root = path.resolve(opts.dir);
	dlog("%s url=%s root=%s shape=%s", mode, url, root, opts.shape);
	if (await configExists(root)) {
		throw new Error(`pushwork already initialized at ${root}`);
	}
	// clone makes the directory match the url, which would delete files already there
	if (mode === "clone") {
		const present = (await fs.readdir(root).catch(() => [] as string[])).filter(name => name !== ".pushwork");
		if (present.length > 0) {
			throw new Error(
				`${root} isn't empty; \`pushwork merge\` keeps its files and the url's, \`pushwork track\` keeps its files as they are`,
			);
		}
	}
	const fresh = await fs.stat(pushworkDir(root)).then(() => false, () => true);
	await fs.mkdir(pushworkDir(root), { recursive: true });
	try {
		return await attachRepo(opts, url, root, mode, report);
	} catch (e) {
		// don't leave a half-made .pushwork behind
		if (fresh) await fs.rm(pushworkDir(root), { recursive: true, force: true });
		throw e;
	}
}

async function attachRepo(opts: CloneOpts, url: AutomergeUrl, root: string, mode: Attach, report: Reporter): Promise<RepoSummary> {
	const server = opts.syncServer ?? DEFAULT_SERVER;
	const rootId = parseAutomergeUrl(url).documentId;
	const hive = isProtected(rootId) ? await openMachineHive() : undefined;
	const docs = await openDocs(root, server, hive && { hive });
	try {
		if (!docs.online) {
			throw new Error(`could not connect to ${server}: ${docs.report().error}`);
		}
		// opening synced keyhive, so this hive knows what the server let it see
		if (hive && !(await canReadSoon(docs, hive, rootId))) {
			const known = await hive.run(() => hive.keyhive.hasDocument(docId(rootId)));
			throw new Error(
				known
					? `${url} is a keyhive repo you can't read: you have relay access at most, so its contents can't be decrypted here`
					: `${url} is a keyhive repo you don't have access to (or it doesn't exist)`,
			);
		}
		report("Fetching repository");
		const { shape, shapeName } = await resolveCloneShape(docs, url, root, opts);
		report("Downloading files");
		const remote = await readSaved(docs, shape, url);
		const files = remote.size;
		if (mode === "clone") {
			await materialize(root, remote);
			await writeLastSync(root, await recordOf(docs, remote));
		} else if (mode === "merge") {
			const present = await walk(root);
			const targets = new Map([...remote.keys()].map(p => [p, inRepo(root, p)]));
			for (const [posixPath, { bytes }] of remote) {
				if (present.has(posixPath)) continue;
				await writeFileMkdir(targets.get(posixPath)!, bytes);
			}
		}

		// If the repo carries its own artifact attributes, config.json defers to them.
		const attrs = await readAttributes(root);
		const artifactDirs = attrs?.hasArtifactRules
			? []
			: normalizeDirs(opts.artifactDirectories ?? DEFAULT_ARTIFACT_DIRECTORIES);
		await writeConfig(root, {
			version: CONFIG_VERSION,
			rootUrl: url,
			shape: shapeName,
			artifactDirectories: artifactDirs,
			...(opts.syncServer ? { syncServer: opts.syncServer } : {}),
		});
		return { url, files, sync: await summarize(docs, url) };
	} finally {
		await docs.close();
	}
}

export const clone = (opts: CloneOpts, report: Reporter = noReport) =>
	attach(opts, "clone", report);

export const MIGRATION_BACKUP = "pushwork_migration_backup_safe_to_delete";

/**
 * Upgrade a pushwork 2 repo in place. The old `.pushwork` contents move to
 * `.pushwork/${MIGRATION_BACKUP}/`, then the root url is tracked afresh.
 * Nothing is pushed: the next `sync` publishes whatever differs, so check `status` first.
 */
export async function migrate(
	cwd: string,
	opts: { syncServer?: string } = {},
	report: Reporter = noReport,
): Promise<RepoSummary> {
	const root = path.resolve(cwd);
	const old = await readOldConfig(root);
	if (!old) throw new Error("this repo is already up to date");
	const dir = pushworkDir(root);
	const backup = path.join(dir, MIGRATION_BACKUP);
	const moved = (await fs.readdir(dir)).filter((name) => name !== MIGRATION_BACKUP);
	await fs.mkdir(backup, { recursive: true });
	for (const name of moved) await fs.rename(path.join(dir, name), path.join(backup, name));
	try {
		return await attach(
			{
				url: old.rootUrl,
				dir: root,
				shape: old.shape,
				artifactDirectories: old.artifactDirectories,
				syncServer: opts.syncServer,
			},
			"track",
			report,
		);
	} catch (e) {
		await fs.rm(storageDir(root), { recursive: true, force: true });
		for (const name of moved) await fs.rename(path.join(backup, name), path.join(dir, name));
		await fs.rmdir(backup);
		throw e;
	}
}

/** Follow `opts.url` from `opts.dir` without touching the files in it. */
export const track = (opts: CloneOpts, report: Reporter = noReport) =>
	attach(opts, "track", report);

/**
 * Join `opts.dir` and `opts.url` without losing anything on either side: files
 * only the url has are written to disk, then a sync pushes the local files.
 * Where both have a file, the local copy wins.
 */
export async function merge(
	opts: CloneOpts,
	report: Reporter = noReport,
	warn: Warn = noWarn,
): Promise<RepoSummary> {
	const { url, files } = await attach(opts, "merge", report);
	const sync = await syncWorkdir(path.resolve(opts.dir), report, warn);
	return { url, files, sync };
}

type RootDoc = {
	"@patchwork"?: { type?: unknown };
	".pushworkStrategy"?: unknown;
};

// @patchwork.type picks a builtin shape; otherwise a `.pushworkStrategy` may be
// downloaded and run (with consent); otherwise opts.shape.
async function resolveCloneShape(
	docs: Docs,
	url: AutomergeUrl,
	root: string,
	opts: CloneOpts,
): Promise<{ shape: Shape; shapeName: string }> {
	const doc = await docs.find<RootDoc>(url);
	const type = doc["@patchwork"]?.type;
	if (type === "directory") return { shape: vfsShape, shapeName: "vfs" };
	if (type === "folder") return { shape: patchworkFolderShape, shapeName: "patchwork-folder" };

	const strategy = doc[".pushworkStrategy"];
	if (isValidAutomergeUrl(strategy)) {
		if (!opts.onStrategyDoc) {
			throw new Error(
				`root doc has no recognized @patchwork.type and declares a .pushworkStrategy (${strategy}); refusing to run it without confirmation. Pass --shape explicitly.`,
			);
		}
		const { bytes } = readFileEntry(await docs.find(strategy));
		const code = new TextDecoder().decode(bytes);
		if (await opts.onStrategyDoc({ url: strategy, viewCode: () => code })) {
			const dest = path.join(pushworkDir(root), "strategy.mjs");
			await fs.writeFile(dest, code, "utf8");
			return { shape: await loadCustomShape(dest), shapeName: path.relative(root, dest) };
		}
	}
	return { shape: await resolveShape(opts.shape), shapeName: opts.shape };
}

/**
 * Install a shape from a file, an http(s) url, or an automerge: url of a file
 * doc, so `--shape <name>` finds it. The name defaults to the source's file name.
 */
export async function shapeInstall(
	cwd: string,
	source: string,
	opts: { name?: string; syncServer?: string } = {},
): Promise<{ name: string; path: string }> {
	let code: string;
	let file: string;
	if (isValidAutomergeUrl(source)) {
		const docs = await openDetached(path.resolve(cwd), source, opts.syncServer);
		try {
			await docs.sync([stripHeads(source)]);
			const { bytes, entry } = readFileEntry(await docs.find(source));
			code = new TextDecoder().decode(bytes);
			file = entry.name;
		} finally {
			await docs.close();
		}
	} else if (/^https?:\/\//.test(source)) {
		const res = await fetch(source);
		if (!res.ok) throw new Error(`fetching ${source}: ${res.status} ${res.statusText}`);
		code = await res.text();
		file = path.posix.basename(new URL(source).pathname);
	} else {
		code = await fs.readFile(path.resolve(cwd, source), "utf8");
		file = path.basename(source);
	}
	const name = opts.name ?? file.replace(/\.[^.]*$/, "");
	return { name, path: await installShape(name, code) };
}

export async function url(cwd: string): Promise<AutomergeUrl> {
	const config = await readConfig(path.resolve(cwd));
	return config.rootUrl;
}

// Inside a repo, yoink/yeet use its server but not its storage: a doc the repo tracks
// that changed underneath it would look like a local edit to its next sync and be undone.
async function openDetached(root: string, url: AutomergeUrl, server?: string): Promise<Docs> {
	dlog("detached %s", url);
	if (isProtected(parseAutomergeUrl(url).documentId)) {
		throw new Error("a single keyhive doc can't be fetched on its own; clone its repo");
	}
	const config = (await configExists(root)) ? await readConfig(root) : undefined;
	return Docs.open({
		storage: createMemoryStorage(),
		signer: signerFrom(await loadSeed()),
		server: server ?? config?.syncServer ?? DEFAULT_SERVER,
	});
}

/**
 * Fetch one file doc and write its content to `destPath` (default: the doc's
 * own name). The written file is not linked to the doc.
 */
export async function yoink(
	cwd: string,
	docUrl: string,
	destPath?: string,
	server?: string,
): Promise<{ path: string; bytes: number; url: AutomergeUrl }> {
	if (!isValidAutomergeUrl(docUrl)) {
		throw new Error(`invalid automerge URL: ${docUrl}`);
	}
	const root = path.resolve(cwd);
	const docs = await openDetached(root, docUrl, server);
	try {
		await docs.sync([stripHeads(docUrl)]);
		const { bytes, entry } = readFileEntry(await docs.find(docUrl));
		const rel = destPath ?? entry.name;
		if (!rel) throw new Error(`doc ${docUrl} has no name field; pass a destination path`);
		const target = path.resolve(root, fromPosix(rel));
		if (!target.startsWith(root + path.sep)) {
			throw new Error(`destination escapes the repo: ${rel}`);
		}
		await writeFileMkdir(target, bytes);
		return { path: path.relative(root, target), bytes: bytes.length, url: docUrl };
	} finally {
		await docs.close();
	}
}

/** Write one file from disk into the file doc at `docUrl`, in place, and push it. */
export async function yeet(
	cwd: string,
	srcPath: string,
	docUrl: string,
	server?: string,
): Promise<{ path: string; bytes: number; url: AutomergeUrl; sync: SyncReport }> {
	if (!isValidAutomergeUrl(docUrl)) {
		throw new Error(`invalid automerge URL: ${docUrl}`);
	}
	const root = path.resolve(cwd);
	const bytes = new Uint8Array(await fs.readFile(path.resolve(root, fromPosix(srcPath))));
	const fresh = makeFileEntry(srcPath.split(path.sep).join("/"), bytes, false);
	const bare = stripHeads(docUrl);
	const docs = await openDetached(root, bare, server);
	try {
		await docs.sync([bare]);
		await docs.change<UnixFileEntry>(bare, (d) => applyFileEntry(d, fresh));
		const sync = await docs.sync([bare]);
		return { path: srcPath, bytes: bytes.length, url: bare, sync };
	} finally {
		await docs.close();
	}
}

export async function sync(
	cwd: string,
	opts: { nuclear?: boolean } = {},
	report: Reporter = noReport,
	warn: Warn = noWarn,
): Promise<SyncResult> {
	if (!opts.nuclear) return syncWorkdir(cwd, report, warn);
	const repo = await openRepo(cwd, { online: true });
	const { root, config, docs } = repo;
	try {
		if (!(await writable(repo))) throw new Error(READ_ONLY);
		report("Recreating documents");
		await nuclearize(docs, root, config, warn);
		if (docs.online) report("Publishing to sync server");
		await docs.sync();
		const shape = await resolveShape(config.shape);
		await writeLastSync(root, await recordOf(docs, await readSaved(docs, shape, config.rootUrl)));
		return { ...(await summarize(docs, config.rootUrl)), conflicts: [] };
	} finally {
		await docs.close();
	}
}

/**
 * Point the root doc (same URL) at freshly created copies of every file doc.
 * Anyone holding an old file URL keeps it; this repo stops referencing it.
 */
export async function nuclearizeRepo(cwd: string, warn: Warn = noWarn): Promise<void> {
	const repo = await openRepo(cwd);
	const { root, config, docs } = repo;
	try {
		if (!(await writable(repo))) throw new Error(READ_ONLY);
		await nuclearize(docs, root, config, warn);
	} finally {
		await docs.close();
	}
}

async function nuclearize(docs: Docs, root: string, config: PushworkConfig, warn: Warn) {
	const isArtifact = await resolveIsArtifact(root, config.artifactDirectories, warn);
	const shape = await resolveShape(config.shape);
	const saved = await shape.decode({ docs, root: config.rootUrl });
	await shape.encode({
		docs,
		files: bytesOf(saved),
		previousRoot: config.rootUrl,
		title: path.basename(root) || undefined,
		isArtifact,
		fresh: true,
	});
}

/**
 * `pushwork save`: write the working tree into the local replica without
 * contacting the server. Each changed file is diffed against the replica and
 * applied as an Automerge edit, so the next sync merges it with whatever the
 * server has as a concurrent CRDT edit (not three-way: there is no server
 * copy to compare against offline).
 */
export async function save(
	cwd: string,
	report: Reporter = noReport,
	warn: Warn = noWarn,
): Promise<void> {
	const repo = await openRepo(cwd);
	const { root, config, docs } = repo;
	dlog("save root=%s", root);
	try {
		if (!(await writable(repo))) throw new Error(READ_ONLY);
		const isArtifact = await resolveIsArtifact(root, config.artifactDirectories, warn);
		const shape = await resolveShape(config.shape);
		const saved = await readSaved(docs, shape, config.rootUrl);
		report("Scanning working tree");
		const fsFiles = await walk(root);
		report("Writing documents");
		const moved = await findMoves(root, saved, fsFiles);
		await writeFiles(docs, shape, fsFiles, saved, isArtifact, { previousRoot: config.rootUrl, moved });
		const files = await readSaved(docs, shape, config.rootUrl);
		await materialize(root, files);
		await writeLastSync(root, await recordOf(docs, files));
	} finally {
		await docs.close();
	}
}

/**
 * `pushwork sync`: pull first, then write each locally changed file as a
 * three-way decision against the server's current copy (merge.ts), so the
 * CRDT is never asked to merge two edits made up from whole-file snapshots.
 *
 * 1. base = the files as last written to disk (last-sync.json); ours = the disk.
 * 2. Pull the folder docs, then every file that changed locally.
 * 3. Per changed path: keep the server's copy, write ours, delete, write a
 *    line merge, or (both changed the same lines) leave the server alone and
 *    put conflict markers on disk.
 * 4. Apply those edits to the folder as it is now, push, then check each
 *    written file came back as written before writing the result to disk.
 *
 * A file holding pushwork's conflict markers is not synced until they're gone.
 */
async function syncWorkdir(cwd: string, report: Reporter, warn: Warn): Promise<SyncResult> {
	const repo = await openRepo(cwd, { online: true });
	const { root, config, docs } = repo;
	dlog("sync root=%s online=%s", root, docs.online);
	try {
		const isArtifact = await resolveIsArtifact(root, config.artifactDirectories, warn);
		const shape = await resolveShape(config.shape);
		const rootUrl = config.rootUrl;

		// The replica before anything is pulled: the base when there's no record.
		const saved = await readSaved(docs, shape, rootUrl);
		const previousRecord = await readLastSync(root);
		const base = previousRecord ? await readBase(docs, previousRecord, saved) : bytesOf(saved);
		report("Scanning working tree");
		const fsFiles = await walk(root);

		// Paths still holding conflict markers from an earlier sync are held back.
		const held = new Set<string>();
		for (const p of await readConflicts(root)) {
			const disk = fsFiles.get(p);
			if (disk && hasConflictMarkers(textDecoder.decode(disk))) {
				held.add(p);
				warn(`${p}: still has conflict markers, so it was not synced`);
			}
		}
		const touched = new Set<string>();
		for (const [p, bytes] of fsFiles) {
			if (!held.has(p) && !byteEq(base.get(p), bytes)) touched.add(p);
		}
		for (const p of base.keys()) if (!fsFiles.has(p)) touched.add(p);
		dlog("sync: %d paths changed locally, %d held", touched.size, held.size);
		// without edit access, sync only pulls, and only into a clean tree
		if (touched.size > 0 && !(await writable(repo))) throw new Error(`${READ_ONLY}; \`pushwork cut\` your changes first`);

		// Every decision is made against the server's copy, so it must be
		// confirmed pulled: the folder docs first, then each changed file. A
		// path whose server copy isn't confirmed is left as it is on disk and
		// in the record, so the next sync sees it changed again.
		const deferred = new Set<string>();
		const defer = (paths: Iterable<string>) => {
			for (const p of paths) {
				touched.delete(p);
				deferred.add(p);
			}
		};
		const theirs = new Map<string, { url?: AutomergeUrl; bytes: Uint8Array; text: boolean }>();
		if (touched.size > 0 && !docs.online) {
			warn(`offline, so ${plural(touched.size, "local change")} wasn't synced; \`pushwork save\` keeps it locally`);
			defer([...touched]);
		} else if (touched.size > 0) {
			report("Pulling from the server");
			const fileUrls = new Set([...saved.values()].flatMap((f) => (f.url ? [stripHeads(f.url)] : [])));
			await docs.sync(docs.urls().filter((u) => !fileUrls.has(u)));
			if (!docs.pulled(rootUrl)) {
				warn(`couldn't confirm the server's copy of the folder, so ${plural(touched.size, "local change")} wasn't synced; try again`);
				defer([...touched]);
			}
			const server = await readSaved(docs, shape, rootUrl);
			const wanted = [...touched].filter((p) => server.has(p));
			const urls = wanted.flatMap((p) => {
				const url = server.get(p)!.url;
				return url ? [stripHeads(url)] : [];
			});
			if (urls.length > 0) await docs.sync(urls);
			for (const p of wanted) {
				const { url, bytes } = server.get(p)!;
				if (!url) {
					theirs.set(p, { bytes, text: true });
					continue;
				}
				if (!docs.pulled(stripHeads(url))) {
					warn(`${p}: couldn't confirm the server's copy, so it was not synced; try again`);
					defer([p]);
					continue;
				}
				const { bytes: now, entry } = readFileEntry(await docs.find(url));
				theirs.set(p, { url, bytes: now, text: typeof entry.content === "string" });
			}
		}

		report("Merging local changes");
		const conflicts: string[] = [];
		const conflictBase: LastSync = new Map();
		const wrote = new Map<string, Uint8Array>();
		// This sync's changes to the folder: a path's new bytes, or null to remove it.
		const edits = new Map<string, Uint8Array | null>();
		for (const p of [...touched].sort()) {
			const ours = fsFiles.get(p);
			const server = theirs.get(p);
			const text =
				!isArtifact(p) &&
				(server ? server.text : true) &&
				(ours ? typeof makeFileEntry(p, ours, false).content === "string" : true);
			const d = decide(base.get(p), ours, server?.bytes, text);
			dlog("sync decide %s: %s", p, d.kind);
			if ("note" in d && d.note) warn(`${p}: ${d.note}`);
			if (d.kind === "delete") {
				edits.set(p, null);
			} else if (d.kind === "write") {
				edits.set(p, d.bytes);
				wrote.set(p, d.bytes);
			} else if (d.kind === "conflict") {
				conflicts.push(p);
				// The next sync compares the resolution with the server's copy as it was here.
				if (server?.url) {
					conflictBase.set(p, { url: stripHeads(server.url), heads: encodeHeads(await docs.heads(server.url)) });
				}
				// in place, not via a temp file: the file keeps its url xattr and its mode
				await writeFileMkdir(path.join(root, fromPosix(p)), d.disk);
			}
		}

		// Apply only those edits, to the folder as it is now: a path another
		// peer added since the pull is not ours to drop. Each write is computed
		// against the server's copy, which the pull just brought in.
		if (edits.size > 0) {
			const current = bytesOf(await readSaved(docs, shape, rootUrl));
			for (const [p, bytes] of edits) {
				if (bytes === null) current.delete(p);
				else current.set(p, bytes);
			}
			const moved = new Map(
				[...(await findMoves(root, saved, fsFiles))].filter(([to, from]) => edits.has(to) && !current.has(from)),
			);
			await shape.encode({ docs, files: current, previousRoot: rootUrl, isArtifact, moved });
		}

		if (docs.online) {
			report("Syncing with server");
			await docs.sync();
			// re-pinning changes the folder docs, which a reader can't write
			if ([...fsFiles.keys()].some(isArtifact) && (await writable(repo))) {
				const repinned = await refreshPins(docs, rootUrl, shape, isArtifact);
				if (repinned.length) await docs.sync(repinned);
			}
		}
		const final = await readSaved(docs, shape, rootUrl);
		const unsynced = docs.report().unsynced.length;
		if (docs.online && unsynced > 0) {
			warn(`${plural(unsynced, "document")} didn't finish syncing; the next sync brings them`);
		}

		// Each file we wrote should read back as written. One that doesn't
		// was also changed on the server between our pull and our push, so
		// Automerge merged the two edits: say so, since nobody has looked at it.
		for (const [p, bytes] of wrote) {
			const now = final.get(p)?.bytes;
			if (now && !byteEq(now, bytes)) {
				warn(`${p}: also changed on the server during this sync; the file now holds both edits merged character by character, so check it`);
			}
		}

		report(conflicts.length > 0 ? "Writing changes (conflicts left on disk)" : "Writing changes");
		const keep = new Set([...held, ...deferred, ...conflicts]);
		await materialize(root, final, keep);
		const record = await recordOf(docs, final);
		for (const p of keep) record.delete(p);
		for (const [p, entry] of conflictBase) record.set(p, entry);
		for (const p of [...held, ...deferred]) {
			const previous = previousRecord?.get(p);
			if (previous) record.set(p, previous);
		}
		await writeLastSync(root, record);
		const unresolved = [...held, ...conflicts].sort();
		await writeConflicts(root, unresolved);
		dlog("sync complete conflicts=%d", unresolved.length);
		return { ...(await summarize(docs, rootUrl)), conflicts: unresolved };
	} finally {
		await docs.close();
	}
}

const textDecoder = new TextDecoder();

/**
 * What the working tree was last written from: each path's file doc and the
 * heads (bs58, as in URLs) of the version put on disk. Kept in
 * `.pushwork/last-sync.json` by every command that writes the tree (init,
 * clone, sync, save, cut), and read by sync as the base of its three-way merge.
 *
 * The replica can't serve as the base: it can hold changes newer than the
 * disk, and a base newer than the disk reads as a local edit that undoes them.
 */
type LastSync = Map<string, { url: AutomergeUrl; heads: string[] }>;
const LAST_SYNC_FILE = "last-sync.json";
const CONFLICTS_FILE = "conflicts.json";

async function recordOf(docs: Docs, files: Files): Promise<LastSync> {
	const record: LastSync = new Map();
	for (const [p, { url }] of files) {
		if (url) record.set(p, { url: stripHeads(url), heads: encodeHeads(await docs.heads(url)) });
	}
	return record;
}

async function writeLastSync(root: string, record: LastSync): Promise<void> {
	const out: Record<string, { url: string; heads: string[] }> = {};
	for (const p of [...record.keys()].sort()) out[p] = record.get(p)!;
	await writeFileAtomic(
		path.join(pushworkDir(root), LAST_SYNC_FILE),
		new TextEncoder().encode(JSON.stringify(out, null, 1) + "\n"),
	);
}

async function readLastSync(root: string): Promise<LastSync | undefined> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(await fs.readFile(path.join(pushworkDir(root), LAST_SYNC_FILE), "utf8"));
	} catch {
		return undefined;
	}
	const record: LastSync = new Map();
	for (const [p, v] of Object.entries(parsed as Record<string, { url?: unknown; heads?: unknown }>)) {
		if (isValidAutomergeUrl(v?.url) && Array.isArray(v.heads) && v.heads.every((h) => typeof h === "string")) {
			record.set(p, { url: v.url, heads: v.heads });
		}
	}
	return record;
}

/**
 * The base of sync's three-way merge: each recorded file's doc at its
 * recorded heads, so whatever the replica has received since doesn't count.
 * A path the record can't be read for (no entry, or a doc without those heads)
 * falls back to the replica's copy.
 */
async function readBase(docs: Docs, record: LastSync, replica: Files): Promise<Map<string, Uint8Array>> {
	const base = new Map<string, Uint8Array>();
	for (const [p, { bytes }] of replica) if (!record.has(p)) base.set(p, bytes);
	await Promise.all(
		[...record].map(async ([p, { url, heads }]) => {
			try {
				base.set(p, readFileEntry(await docs.find(`${url}#${heads.join("|")}` as AutomergeUrl)).bytes);
			} catch (e) {
				dlog("base %s from the replica: %s", p, e instanceof Error ? e.message : e);
				const fallback = replica.get(p)?.bytes;
				if (fallback) base.set(p, fallback);
			}
		}),
	);
	return base;
}

async function readConflicts(root: string): Promise<string[]> {
	try {
		const parsed = JSON.parse(await fs.readFile(path.join(pushworkDir(root), CONFLICTS_FILE), "utf8"));
		return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string") : [];
	} catch {
		return [];
	}
}

async function writeConflicts(root: string, paths: string[]): Promise<void> {
	const file = path.join(pushworkDir(root), CONFLICTS_FILE);
	if (paths.length === 0) {
		await fs.rm(file, { force: true });
		return;
	}
	await writeFileAtomic(file, new TextEncoder().encode(JSON.stringify([...paths].sort(), null, 2) + "\n"));
}

export type HeadsEntry = {
	path: string; // "/" for the root doc, posix file path otherwise
	url: AutomergeUrl;
	heads: string[];
};

/**
 * Heads of the root doc and every file leaf. Offline. `pathspec` matches a
 * path exactly or as a folder prefix; "/" shows only the root doc.
 */
export async function heads(cwd: string, pathspec?: string): Promise<HeadsEntry[]> {
	const { config, docs, files, close } = await loadSavedTree(cwd);
	try {
		const entries: HeadsEntry[] = [];
		const add = async (p: string, url: AutomergeUrl) => {
			if (matchesPathspec(p, pathspec)) {
				entries.push({ path: p, url, heads: encodeHeads(await docs.heads(url)) });
			}
		};
		await add("/", config.rootUrl);
		for (const [p, { url }] of files) if (url) await add(p, url);
		return entries.sort((a, b) => a.path.localeCompare(b.path));
	} finally {
		await close();
	}
}

function matchesPathspec(p: string, spec?: string): boolean {
	if (!spec) return true;
	if (spec === "/") return p === "/";
	const trimmed = spec.replace(/\/$/, "");
	return p === trimmed || p.startsWith(trimmed + "/");
}

// Working-tree changes against the saved tree. Offline.
async function workdirChanges(cwd: string) {
	const saved = await loadSavedTree(cwd);
	try {
		const current = await walk(saved.root);
		const moved = await findMoves(saved.root, saved.files, current);
		return { ...saved, changes: changes(saved.files, current, moved) };
	} catch (e) {
		await saved.close();
		throw e;
	}
}

export async function status(cwd: string): Promise<{ diff: Diff }> {
	const { changes, close } = await workdirChanges(cwd);
	await close();
	const of = (kind: Change["kind"]) => changes.filter((c) => c.kind === kind);
	const paths = (kind: Change["kind"]) => of(kind).map((c) => c.path);
	return {
		diff: {
			added: paths("added"),
			modified: paths("modified"),
			deleted: paths("deleted"),
			renamed: of("renamed").map((c) => ({ from: c.from!, to: c.path })),
		},
	};
}

export async function diff(cwd: string, limitToPath?: string): Promise<Change[]> {
	const { changes, close } = await workdirChanges(cwd);
	await close();
	return limitToPath ? changes.filter((c) => c.path === limitToPath || c.from === limitToPath) : changes;
}

/**
 * Save the working tree's changes into a local snarf (`.pushwork/snarf/`,
 * never synced), then reset the working tree to the saved state.
 */
export async function cutWorkdir(
	cwd: string,
	opts: { name?: string } = {},
): Promise<{ id: number; entries: number }> {
	const { root, docs, files, changes, close } = await workdirChanges(cwd);
	try {
		if (changes.length === 0) throw new Error("nothing to cut: working tree clean");
		const snarf = await appendSnarf(root, {
			name: opts.name,
			entries: changes.map((c) => ({
				path: c.path,
				kind: c.kind,
				...(c.from ? { from: c.from } : {}),
				...(c.after ? { contentBase64: encodeBytes(c.after) } : {}),
			})),
		});
		await materialize(root, files);
		await writeLastSync(root, await recordOf(docs, files));
		return { id: snarf.id, entries: changes.length };
	} finally {
		await close();
	}
}

/**
 * Apply a snarf on top of the working tree and remove it. Refuses when the
 * working tree has unsaved changes.
 */
export async function pasteSnarf(
	cwd: string,
	selector?: string,
): Promise<{ id: number; entries: number; name?: string }> {
	const { root, changes, close } = await workdirChanges(cwd);
	await close();
	if (changes.length > 0) {
		throw new Error(
			"refusing to paste: working tree has uncommitted changes. run `pushwork save` or `pushwork cut` first.",
		);
	}
	const snarf = await takeSnarf(root, selector);
	if (!snarf) {
		throw new Error(selector ? `no snarf matches "${selector}"` : "nothing to paste: no snarfs");
	}
	for (const entry of snarf.entries) {
		const rel = fromPosix(entry.path);
		if (entry.kind === "deleted") {
			await fs.rm(path.join(root, rel), { force: true });
			await pruneEmptyDirs(root, path.dirname(rel));
			continue;
		}
		// a rename is replayed with one, so the file takes its url xattr along
		if (entry.kind === "renamed" && entry.from) {
			const from = fromPosix(entry.from);
			await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
			await fs.rename(path.join(root, from), path.join(root, rel)).catch(() => {});
			await pruneEmptyDirs(root, path.dirname(from));
		}
		if (entry.contentBase64 != null) {
			await writeFileMkdir(path.join(root, rel), decodeBytes(entry.contentBase64));
		}
	}
	return { id: snarf.id, name: snarf.name, entries: snarf.entries.length };
}

export async function showSnarfs(cwd: string): Promise<Snarf[]> {
	return listSnarfs(path.resolve(cwd));
}

const normalizeDirs = (dirs: readonly string[]) => [
	...new Set(dirs.map(normalizeArtifactDir).filter(Boolean)),
];

const walk = async (root: string) => walkDir(root, await loadIgnore(root));

// `moved` (new path to old, from findMoves) turns an added and a deleted file into a rename.
function changes(saved: Files, current: FileTree, moved = new Map<string, string>()): Change[] {
	const movedFrom = new Set(moved.values());
	const out: Change[] = [];
	for (const [p, after] of current) {
		const from = moved.get(p);
		const before = saved.get(from ?? p)?.bytes;
		if (from) out.push({ path: p, kind: "renamed", from, before, after });
		else if (!before) out.push({ path: p, kind: "added", after });
		else if (!byteEq(before, after)) out.push({ path: p, kind: "modified", before, after });
	}
	for (const [p, { bytes }] of saved) {
		if (!current.has(p) && !movedFrom.has(p)) out.push({ path: p, kind: "deleted", before: bytes });
	}
	return out.sort((a, b) => (a.path < b.path ? -1 : 1));
}

// Edited files change their doc in place, so file URLs stay stable.

// An added file carrying the url of a file that's gone (`mv` keeps xattrs) was moved
// there, and keeps its doc. A copy, whose original is still in place, gets a new one.
async function findMoves(root: string, saved: Files, current: FileTree): Promise<Map<string, string>> {
	const gone = new Map<string, string>();
	for (const [p, { url }] of saved) if (url && !current.has(p)) gone.set(stripHeads(url), p);
	const moved = new Map<string, string>();
	if (gone.size === 0) return moved;
	for (const p of [...current.keys()].sort()) {
		if (saved.has(p)) continue;
		const url = await readUrlAttr(root, p);
		const from = url && gone.get(stripHeads(url));
		if (!from) continue;
		dlog("moved %s -> %s", from, p);
		moved.set(p, from);
		gone.delete(stripHeads(url));
	}
	return moved;
}

// Re-pin artifact leaves to their docs' current (post-merge) heads. Returns the docs that moved.
// Encode the saved files again so artifacts pin to the heads sync brought in;
// returns the docs that changed.
async function refreshPins(
	docs: Docs,
	rootUrl: AutomergeUrl,
	shape: Shape,
	isArtifact: IsArtifact,
): Promise<AutomergeUrl[]> {
	const headsOf = async () =>
		new Map(await Promise.all(docs.urls().map(async (u) => [u, (await docs.heads(u)).join()] as const)));
	const files = bytesOf(await shape.decode({ docs, root: rootUrl }));
	const before = await headsOf();
	await shape.encode({ docs, files, previousRoot: rootUrl, isArtifact });
	const after = await headsOf();
	return [...after].filter(([u, h]) => before.get(u) !== h).map(([u]) => u);
}

const readSaved = (docs: Docs, shape: Shape, root: AutomergeUrl): Promise<Files> => shape.decode({ docs, root });

const bytesOf = (files: Files) => new Map([...files].map(([p, { bytes }]) => [p, bytes]));

// Write the working tree's files into a root (a new one without `previousRoot`),
// leaving the root alone when nothing changed.
async function writeFiles(
	docs: Docs,
	shape: Shape,
	fsFiles: FileTree,
	saved: Files | undefined,
	isArtifact: IsArtifact,
	{ previousRoot, title, moved }: { previousRoot?: AutomergeUrl; title?: string; moved?: Map<string, string> },
): Promise<AutomergeUrl> {
	if (previousRoot && saved && changes(saved, fsFiles).length === 0) return previousRoot;
	return shape.encode({ docs, files: fsFiles, previousRoot, title, isArtifact, moved });
}

// Make the working tree hold exactly `files`, each labelled with its doc's url.
// Paths in `keep` are left exactly as they are on disk: neither written nor deleted.
async function materialize(root: string, files: Files, keep: ReadonlySet<string> = new Set()): Promise<void> {
	// every path checked before anything is written
	const targets = new Map([...files.keys()].map(p => [p, inRepo(root, p)]));
	const present = await walk(root);
	for (const [posixPath, { bytes }] of files) {
		if (keep.has(posixPath) || byteEq(present.get(posixPath), bytes)) continue;
		await writeFileMkdir(targets.get(posixPath)!, bytes);
	}
	for (const posixPath of present.keys()) {
		if (files.has(posixPath) || keep.has(posixPath)) continue;
		await fs.rm(path.join(root, fromPosix(posixPath)), { force: true });
		await pruneEmptyDirs(root, path.dirname(fromPosix(posixPath)));
	}
	await writeUrlAttrs(root, [...files].filter(([p]) => !keep.has(p)));
}

const fromPosix = (p: string) => p.split("/").join(path.sep);

/**
 * A repo path, as a root doc lists it, made a path under `root`. A root doc comes from the
 * server and anyone who can edit it, so a path that could land outside the repo is refused.
 */
function inRepo(root: string, posixPath: string): string {
	const parts = posixPath.split("/");
	const target = path.resolve(root, ...parts);
	const bad = parts.some(s => s === "" || s === "." || s === ".." || /[\\\0]/.test(s));
	if (bad || !target.startsWith(path.resolve(root) + path.sep)) {
		throw new Error(`the repo lists a path that would be written outside it, so nothing was written: ${JSON.stringify(posixPath)}`);
	}
	return target;
}

async function pruneEmptyDirs(root: string, relDir: string): Promise<void> {
	for (let dir = relDir; dir && dir !== "." && dir !== path.sep; dir = path.dirname(dir)) {
		const full = path.join(root, dir);
		const entries = await fs.readdir(full).catch(() => null);
		if (!entries || entries.length > 0) return;
		await fs.rmdir(full);
	}
}


export const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

export { listShapes, removeShape };

// ---- keyhive identity and access

export type KeyhiveInfo = {
	/** This machine's keyhive id (base64). */
	id: string;
	/** A contact card for it, for others to give you access with (base64). */
	card: string;
};

/** This machine's keyhive id and a contact card for it. */
export async function keyhiveInfo(): Promise<KeyhiveInfo> {
	// each card carries a fresh share key, so the hive is opened to be written back
	const hive = await openHive(await loadSeed());
	try {
		const card = await hive.run(() => hive.keyhive.contactCard());
		return { id: Buffer.from(hive.id).toString("base64"), card: cardText(card) };
	} finally {
		await hive.close();
	}
}

/** This keyhive repo, online and with its group, for changing or reading who has access. */
async function openKeyhiveRepo(cwd: string) {
	const repo = await openRepo(cwd, { online: true });
	const fail = async (message: string): Promise<never> => {
		await repo.docs.close();
		throw new Error(message);
	};
	if (!repo.hive) return fail("not a keyhive repo");
	if (!repo.group) return fail("this machine's keyhive doesn't know this repo's group, so it can't change who has access");
	if (!repo.docs.online) return fail(`could not connect to the sync server: ${repo.docs.report().error}`);
	return repo as typeof repo & { hive: Hive; group: string };
}

/** What the contact named `name` may do in this keyhive repo; "none" revokes their access. */
export async function setContactAccess(cwd: string, name: string, level: AccessLevel | "none"): Promise<void> {
	const card = parseCard(await contactCard(name));
	const { docs, hive, group } = await openKeyhiveRepo(cwd);
	try {
		await setMember(hive, group, card, level);
		// A new member can only open what's encrypted after they joined, back through the
		// keys each change carries for its predecessors. Give every document a change under
		// the new keys, so they can read the whole history.
		if (level !== "none" && level !== "relay") {
			for (const id of await groupDocs(hive, group)) await docs.touch(stringifyAutomergeUrl(id));
		}
		await docs.sync();
	} finally {
		await docs.close();
	}
}

export type AccessEntry = Member & {
	name?: string;
	/** The app whose Anyone this is: the repo is public to that app. */
	app?: string;
	you: boolean;
	server: boolean;
};

/** Who has access to this keyhive repo, named from contacts where possible. */
export async function repoAccess(cwd: string): Promise<AccessEntry[]> {
	const { config, docs, hive, group } = await openKeyhiveRepo(cwd);
	try {
		const server = await fetchServerCard(config.syncServer ?? DEFAULT_SERVER)
			.then(card => Buffer.from(card.id.toBytes()).toString("base64"))
			.catch(() => undefined);
		const names = new Map((await listContacts()).map(c => [c.id, c.name]));
		const apps = new Map(
			(await listApps()).flatMap(a => [
				...(a.anyone ? [[a.anyone, a.name] as const] : []),
				...a.retired.map(id => [id, `${a.name}, retired key`] as const),
			]),
		);
		const you = Buffer.from(hive.id).toString("base64");
		return (await members(hive, group)).map(m => ({
			...m,
			name: names.get(m.id),
			app: apps.get(m.id),
			you: m.id === you,
			server: m.id === server,
		}));
	} finally {
		await docs.close();
	}
}

// ---- public access: apps' published keys (see apps.ts)

/** What an app's key holders may do in a repo shared with it. They get no more than the key gives. */
export type PublicLevel = "read" | "edit";

/** What anyone with `app`'s key may do in this keyhive repo; none stops sharing it. */
export async function setPublicAccess(cwd: string, level: PublicLevel | "none", app = DEFAULT_PUBLIC_APP): Promise<void> {
	const anyone = await appAnyone(app);
	const { docs, hive, group } = await openKeyhiveRepo(cwd);
	try {
		await setAccess(hive, group, anyone, level);
		// a rotated app's old keys come off as the repo's public access changes
		for (const old of retiredAnyones(app)) await setAccess(hive, group, old, "none");
		// as for a new member: a change under the new keys on every doc opens the history
		if (level !== "none") for (const id of await groupDocs(hive, group)) await docs.touch(stringifyAutomergeUrl(id));
		await docs.sync();
	} finally {
		await docs.close();
	}
}

export const keyhiveApps = (): Promise<App[]> => listApps();

/** Fetch an app's key from its key doc and keep it. */
export async function addKeyhiveApp(name: string, keyDoc: string, syncServer?: string): Promise<App> {
	return addApp(name, syncServer ?? DEFAULT_SERVER, await loadSeed(), keyDoc);
}

export const removeKeyhiveApp = (name: string): Promise<void> => removeApp(name);

/** Make an app owned by this machine's identity, and publish its key (read, or edit) in a new key doc. */
export async function createKeyhiveApp(name: string, syncServer?: string, opts: { edit?: boolean } = {}): Promise<App> {
	const seed = await loadSeed();
	const hive = await openMachineHive();
	try {
		return await createApp(name, syncServer ?? DEFAULT_SERVER, hive, seed, opts);
	} finally {
		await hive.close();
	}
}
