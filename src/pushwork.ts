import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import {
	isValidAutomergeUrl,
	type AutomergeUrl,
	type DocHandle,
	type Repo,
	type UrlHeads,
} from "@automerge/automerge-repo";
import {
	CONFIG_VERSION,
	configExists,
	pushworkDir,
	readConfig,
	storageDir,
	writeConfig,
	type Backend,
	type PushworkConfig,
} from "./config.js";
import { loadIgnore } from "./ignore.js";
import { ATTRIBUTES_FILE, readAttributes } from "./attributes.js";
import { byteEq, walkDir, writeFileAtomic } from "./fs-tree.js";
import { log } from "./log.js";
import {
	openRepo,
	safeShutdown,
	waitForConnection,
	waitForSync,
	waitForServerSync,
	waitForPulled,
	type Connection,
	type SyncSnapshot,
} from "./repo.js";
import {
	appendSnarf,
	decodeBytes,
	encodeBytes,
	listSnarfs,
	takeSnarf,
	type Snarf,
	type SnarfEntry,
} from "./snarf.js";
import {
	applyFileEntry,
	asString,
	asUrl,
	contentToBytes,
	flattenLeaves,
	isInArtifactDir,
	makeFileEntry,
	newDir,
	normalizeArtifactDir,
	patchworkFolderShape,
	pinUrl,
	readFileEntry,
	resolveShape,
	setFileAt,
	stripHeads,
	vfsShape,
	type Shape,
	type UnixFileEntry,
	type VfsNode,
} from "./shapes/index.js";
import { loadCustomShape } from "./shapes/custom.js";
import { decide, hasConflictMarkers } from "./merge.js";

const dlog = log("pushwork");

const DEFAULT_ARTIFACT_DIRECTORIES = ["dist"];

/** Called at phase boundaries of long operations so the CLI can show progress. */
export type Reporter = (phase: string) => void;
const noReport: Reporter = () => {};

/** Surfaces a non-fatal warning (e.g. a settings override) to the user. */
export type Warn = (message: string) => void;
const noWarn: Warn = () => {};

/** Decides whether a repo-relative posix path is an artifact (stored as an
 *  immutable, heads-pinned blob rather than a live CRDT doc). */
type IsArtifact = (posixPath: string) => boolean;

/**
 * Build the artifact classifier for an operation. A repo-level
 * `.pushworkattributes` file travels with the repo content, so its `artifact`
 * rules take precedence over the local `.pushwork/config.json`
 * `artifactDirectories`. When the attributes file is present *and* the local
 * config also lists directories, we warn — the local list is being ignored in
 * favor of the one the repo carries.
 */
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
		dlog("artifact source: %s", ATTRIBUTES_FILE);
		return (p) => attrs.isArtifact(p);
	}
	dlog("artifact source: config artifactDirectories %o", configDirs);
	return (p) => isInArtifactDir(p, configDirs);
}

/** Result of init/clone: the root doc URL, how many files it tracks, and — when
 * run online — how it stands relative to the sync server (see {@link SyncSnapshot}). */
export type RepoSummary = {
	url: AutomergeUrl;
	files: number;
	sync?: SyncSnapshot;
};

export type InitOpts = {
	dir: string;
	backend: Backend;
	shape: string;
	artifactDirectories?: readonly string[];
	online?: boolean; // default: true
};

export type CloneOpts = {
	url: string;
	dir: string;
	backend: Backend;
	shape: string;
	artifactDirectories?: readonly string[];
	online?: boolean; // default: true
	// If the URL turns out to be a legacy "branches" doc, this callback is
	// invoked with the available branch entries and must return the URL to
	// clone instead. If absent, clone throws.
	onBranchesDoc?: (info: {
		title?: string;
		branches: { name: string; url: AutomergeUrl }[];
	}) => Promise<AutomergeUrl> | AutomergeUrl;
	// If the root doc has no recognized @patchwork.type but declares a
	// `.pushworkStrategy` automerge URL, this callback is invoked to decide
	// whether to download that strategy module and run it as a custom shape.
	// `viewCode` returns the strategy source so the user can inspect it before
	// approving. Returning false (or omitting the callback) skips the strategy
	// and falls back to `opts.shape`.
	onStrategyDoc?: (info: {
		url: AutomergeUrl;
		viewCode: () => string;
	}) => Promise<boolean> | boolean;
};

export type Diff = {
	added: string[];
	modified: string[];
	deleted: string[];
};

export async function init(
	opts: InitOpts,
	report: Reporter = noReport,
	warn: Warn = noWarn,
): Promise<RepoSummary> {
	const root = path.resolve(opts.dir);
	const online = opts.online ?? true;
	dlog("init root=%s backend=%s shape=%s online=%s", root, opts.backend, opts.shape, online);
	if (await configExists(root)) {
		throw new Error(`pushwork already initialized at ${root}`);
	}
	// A `.pushworkattributes` file already in the working tree is authoritative;
	// keep config.json's artifactDirectories empty so it never fights the
	// repo-carried attributes (and never triggers an override warning later).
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
	const isArtifactPath: IsArtifact = attrs?.hasArtifactRules
		? (p) => attrs.isArtifact(p)
		: (p) => isInArtifactDir(p, artifactDirs);
	dlog("init artifactDirs=%o attributes=%s", artifactDirs, Boolean(attrs?.hasArtifactRules));
	await fs.mkdir(pushworkDir(root), { recursive: true });

	const repo = await openRepo(opts.backend, storageDir(root), { offline: !online });
	// Start measuring the connection now so the local walk/encode overlaps it.
	const connWait = online ? waitForConnection(repo, opts.backend) : undefined;
	try {
		const shape = await resolveShape(opts.shape);
		const ig = await loadIgnore(root);
		report("Reading working tree");
		const fsFiles = await walkDir(root, ig);
		dlog("init walked %d files", fsFiles.size);

		const title = path.basename(root) || undefined;
		report(`Encoding ${fsFiles.size} ${fsFiles.size === 1 ? "file" : "files"}`);
		const tree = await pushFiles(repo, fsFiles, undefined, isArtifactPath);
		const folderUrl = await shape.encode({
			repo,
			tree,
			title,
			isArtifactDir: isArtifactPath,
		});
		dlog("init encoded folder=%s title=%s", folderUrl, title);
		const folderHandle = await repo.find<unknown>(folderUrl);
		// The disk is exactly what was just encoded.
		const record: LastSync = new Map();
		for (const [p, url] of flattenLeaves(tree)) {
			record.set(p, { url: stripHeads(url), heads: (await repo.find<UnixFileEntry>(url)).heads() });
		}

		let sync: SyncSnapshot | undefined;
		if (online) {
			report(
				`Publishing ${fsFiles.size} ${fsFiles.size === 1 ? "file" : "files"} to the sync server`,
			);
			stampLastSyncAt(folderHandle);
			sync = await waitForServerSync(repo, folderHandle, opts.backend, {
				idleMs: 1500,
				maxMs: 15000,
			});
		}

		await writeConfig(root, {
			version: CONFIG_VERSION,
			rootUrl: folderUrl,
			backend: opts.backend,
			shape: opts.shape,
			artifactDirectories: artifactDirs,
		});
		await writeLastSync(root, record);
		await attachConnectMs(sync, connWait);
		dlog("init complete: rootUrl=%s files=%d synced=%s", folderUrl, fsFiles.size, sync?.synced);
		return { url: folderUrl, files: fsFiles.size, sync };
	} finally {
		await safeShutdown(repo);
	}
}

export async function clone(
	opts: CloneOpts,
	report: Reporter = noReport,
): Promise<RepoSummary> {
	if (!isValidAutomergeUrl(opts.url)) {
		throw new Error(`invalid automerge URL: ${opts.url}`);
	}
	const root = path.resolve(opts.dir);
	dlog("clone url=%s root=%s backend=%s shape=%s", opts.url, root, opts.backend, opts.shape);
	await fs.mkdir(root, { recursive: true });
	if (await configExists(root)) {
		throw new Error(`pushwork already initialized at ${root}`);
	}
	await fs.mkdir(pushworkDir(root), { recursive: true });

	const online = opts.online ?? true;
	const repo = await openRepo(opts.backend, storageDir(root), { offline: !online });
	const connWait = online ? waitForConnection(repo, opts.backend) : undefined;
	try {
		report("Fetching repository");
		let folderHandle = await repo.find<unknown>(opts.url as AutomergeUrl);
		if (online) {
			await waitForSync(folderHandle, { idleMs: 1500, maxMs: 15000 });
		}

		let storedUrl: AutomergeUrl = opts.url as AutomergeUrl;
		const branchesDoc = asBranchesDoc(folderHandle.doc());
		if (branchesDoc) {
			if (!opts.onBranchesDoc) {
				throw new Error(
					`URL ${opts.url} is a legacy branches doc; pushwork no longer supports branches. Provide an onBranchesDoc callback (or use the CLI, which will prompt you to pick a branch).`,
				);
			}
			const branches = Object.entries(branchesDoc.branches).map(
				([name, url]) => ({ name, url }),
			);
			const chosenUrl = await opts.onBranchesDoc({
				title: branchesDoc.title,
				branches,
			});
			dlog("clone branches doc → chose %s", chosenUrl);
			folderHandle = await repo.find<unknown>(chosenUrl);
			if (online) {
				await waitForSync(folderHandle, { idleMs: 1500, maxMs: 15000 });
			}
			storedUrl = chosenUrl;
		}

		const { shape, shapeName } = await resolveCloneShape({
			opts,
			repo,
			root,
			online,
			folderHandle,
		});

		const tree = await shape.decode({ repo, root: folderHandle });
		const fileCount = flattenLeaves(tree).size;
		report(`Downloading ${fileCount} ${fileCount === 1 ? "file" : "files"}`);
		const record = await materializeTree(repo, root, tree);

		// Now that the tree (including any `.pushworkattributes`) is on disk,
		// decide what to record locally. If the repo carries its own artifact
		// attributes, leave config.json's list empty so it defers to them and
		// never triggers an override warning on later operations.
		const cloned = await readAttributes(root);
		const artifactDirs = cloned?.hasArtifactRules
			? []
			: normalizeDirs(opts.artifactDirectories ?? DEFAULT_ARTIFACT_DIRECTORIES);

		// Confirm we hold everything the server has for the root doc before we
		// declare the clone done, and capture both head sets for reporting.
		const sync = online
			? await waitForServerSync(repo, folderHandle, opts.backend, {
					idleMs: 1500,
					maxMs: 15000,
				})
			: undefined;

		await writeConfig(root, {
			version: CONFIG_VERSION,
			rootUrl: storedUrl,
			backend: opts.backend,
			shape: shapeName,
			artifactDirectories: artifactDirs,
		});
		await writeLastSync(root, record);
		await attachConnectMs(sync, connWait);
		dlog("clone complete files=%d synced=%s", fileCount, sync?.synced);
		return { url: storedUrl, files: fileCount, sync };
	} finally {
		await safeShutdown(repo);
	}
}

// Reads `doc["@patchwork"].type` if present (e.g. "directory", "folder").
function patchworkType(doc: unknown): string | undefined {
	if (!doc || typeof doc !== "object") return undefined;
	const meta = (doc as Record<string, unknown>)["@patchwork"];
	if (!meta || typeof meta !== "object") return undefined;
	return asString((meta as Record<string, unknown>).type);
}

// Reads a `.pushworkStrategy` automerge URL off the root doc, if present.
function strategyUrl(doc: unknown): AutomergeUrl | undefined {
	if (!doc || typeof doc !== "object") return undefined;
	return asUrl((doc as Record<string, unknown>)[".pushworkStrategy"]);
}

// Picks the shape to decode a cloned repo with, based on the root doc:
//   @patchwork.type === "directory" → vfs
//   @patchwork.type === "folder"    → patchwork-folder
//   otherwise, if a `.pushworkStrategy` URL is present, prompt (via
//     opts.onStrategyDoc) to download + run it as a custom shape
//   otherwise, fall back to the explicitly requested opts.shape
// Returns the resolved Shape plus the name to record in config (a builtin
// name, a repo-relative path to the downloaded strategy, or opts.shape).
async function resolveCloneShape(args: {
	opts: CloneOpts;
	repo: Repo;
	root: string;
	online: boolean;
	folderHandle: DocHandle<unknown>;
}): Promise<{ shape: Shape; shapeName: string }> {
	const { opts, repo, root, online, folderHandle } = args;
	const doc = folderHandle.doc();

	const type = patchworkType(doc);
	if (type === "directory") {
		dlog("clone shape: @patchwork.type=directory → vfs");
		return { shape: vfsShape, shapeName: "vfs" };
	}
	if (type === "folder") {
		dlog("clone shape: @patchwork.type=folder → patchwork-folder");
		return { shape: patchworkFolderShape, shapeName: "patchwork-folder" };
	}

	const sUrl = strategyUrl(doc);
	if (sUrl) {
		dlog("clone shape: root doc declares .pushworkStrategy=%s", sUrl);
		if (!opts.onStrategyDoc) {
			throw new Error(
				`root doc has no recognized @patchwork.type and declares a .pushworkStrategy (${sUrl}); refusing to download and run it without confirmation. Provide an onStrategyDoc callback (the CLI prompts you), or pass --shape explicitly.`,
			);
		}
		const strategyHandle = await repo.find<UnixFileEntry>(sUrl);
		if (online) {
			await waitForSync(strategyHandle as DocHandle<unknown>, {
				idleMs: 1500,
				maxMs: 15000,
			});
		}
		const { bytes } = readFileEntry(strategyHandle as DocHandle<unknown>);
		const code = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
		const approved = await opts.onStrategyDoc({ url: sUrl, viewCode: () => code });
		if (approved) {
			const dest = path.join(pushworkDir(root), "strategy.mjs");
			await fs.writeFile(dest, code, "utf8");
			const shapeName = path.relative(root, dest);
			dlog("clone shape: wrote strategy to %s, running it", dest);
			return { shape: await loadCustomShape(dest), shapeName };
		}
		dlog("clone shape: user declined strategy, falling back to opts.shape");
	}

	dlog("clone shape: falling back to opts.shape=%s", opts.shape);
	return { shape: await resolveShape(opts.shape), shapeName: opts.shape };
}

function asBranchesDoc(
	doc: unknown,
): { title?: string; branches: Record<string, AutomergeUrl> } | null {
	if (!doc || typeof doc !== "object") return null;
	const meta = (doc as Record<string, unknown>)["@patchwork"];
	if (!meta || typeof meta !== "object") return null;
	if (asString((meta as Record<string, unknown>).type) !== "branches") return null;
	const raw = (doc as Record<string, unknown>).branches;
	if (!raw || typeof raw !== "object") return null;
	const branches: Record<string, AutomergeUrl> = {};
	for (const [name, value] of Object.entries(raw)) {
		const url = asUrl(value);
		if (url) branches[name] = url;
	}
	return {
		title: asString((meta as Record<string, unknown>).title),
		branches,
	};
}

export async function url(cwd: string): Promise<AutomergeUrl> {
	const config = await readConfig(path.resolve(cwd));
	return config.rootUrl;
}

/**
 * Resolve the sync backend + storage for the detached `yoink`/`yeet` commands.
 * These act on a single doc by URL and don't touch the tracked tree, so they
 * work even outside a pushwork repo — no `.pushwork/config.json` required. When
 * a config is present its backend and on-disk storage are reused (so a legacy
 * repo keeps talking to the legacy server, and fetched docs land in the repo's
 * cache); otherwise we fall back to `backend ?? "subduction"` and an ephemeral
 * temp storage dir that `cleanup` removes on shutdown. An explicit `backend`
 * always wins over the config's.
 */
async function openDetachedRepo(
	root: string,
	backend?: Backend,
): Promise<{ repo: Repo; backend: Backend; cleanup: () => Promise<void> }> {
	if (await configExists(root)) {
		const config = await readConfig(root);
		const resolved = backend ?? config.backend;
		const repo = await openRepo(resolved, storageDir(root), {
			offline: false,
		});
		return { repo, backend: resolved, cleanup: () => safeShutdown(repo) };
	}
	const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pushwork-"));
	dlog("openDetachedRepo no config; ephemeral storage=%s", tmp);
	const resolved = backend ?? "subduction";
	const repo = await openRepo(resolved, tmp, { offline: false });
	return {
		repo,
		backend: resolved,
		cleanup: async () => {
			await safeShutdown(repo);
			await fs.rm(tmp, { recursive: true, force: true });
		},
	};
}

/**
 * Pull a single UnixFileEntry doc from `docUrl` and write its content to a
 * file on disk. Online: fetches the doc from the sync server. `destPath`
 * (relative to the repo root) overrides where it lands; if omitted, the
 * doc's own `name` field is used. Detached — the written file is an ordinary
 * working-tree file, not linked to `docUrl`; a later `save`/`sync` will track
 * it under a fresh file doc like any other path. Works outside a pushwork repo;
 * `backend` overrides the sync backend (default: the repo's config, else
 * subduction).
 */
export async function yoink(
	cwd: string,
	docUrl: string,
	destPath?: string,
	backend?: Backend,
): Promise<{ path: string; bytes: number; url: AutomergeUrl }> {
	if (!isValidAutomergeUrl(docUrl)) {
		throw new Error(`invalid automerge URL: ${docUrl}`);
	}
	const root = path.resolve(cwd);
	dlog("yoink url=%s dest=%s root=%s", docUrl, destPath ?? "(from doc)", root);

	const { repo, cleanup } = await openDetachedRepo(root, backend);
	try {
		const handle = await repo.find<UnixFileEntry>(docUrl);
		await waitForSync(handle as DocHandle<unknown>, { idleMs: 1500, maxMs: 15000 });
		const { bytes, entry } = readFileEntry(handle as DocHandle<unknown>);

		const rel = destPath ?? asString(entry.name);
		if (!rel) {
			throw new Error(
				`doc ${docUrl} has no name field; pass a destination path`,
			);
		}
		const target = path.resolve(root, fromPosix(rel));
		if (!target.startsWith(root + path.sep) && target !== root) {
			throw new Error(`destination escapes the repo: ${rel}`);
		}
		await writeFileAtomic(target, bytes);
		dlog("yoink wrote %s (%d bytes)", target, bytes.length);
		return { path: path.relative(root, target), bytes: bytes.length, url: handle.url };
	} finally {
		await cleanup();
	}
}

/**
 * Push a single file from disk into the UnixFileEntry doc at `docUrl`,
 * mutating it in place (text content merges via Automerge.updateText; binary
 * is last-writer-wins). Online: publishes the change to the sync server so
 * peers holding `docUrl` see it. Detached — `srcPath` is read straight off
 * disk and need not be tracked by this repo. Works outside a pushwork repo;
 * `backend` overrides the sync backend (default: the repo's config, else
 * subduction).
 */
export async function yeet(
	cwd: string,
	srcPath: string,
	docUrl: string,
	backend?: Backend,
): Promise<{ path: string; bytes: number; url: AutomergeUrl }> {
	if (!isValidAutomergeUrl(docUrl)) {
		throw new Error(`invalid automerge URL: ${docUrl}`);
	}
	const root = path.resolve(cwd);
	const abs = path.resolve(root, fromPosix(srcPath));
	dlog("yeet src=%s url=%s root=%s", abs, docUrl, root);

	const bytes = new Uint8Array(await fs.readFile(abs));
	const fresh = makeFileEntry(srcPath.split(path.sep).join("/"), bytes, false);

	const { repo, backend: resolvedBackend, cleanup } = await openDetachedRepo(
		root,
		backend,
	);
	try {
		const handle = await repo.find<UnixFileEntry>(stripHeads(docUrl));
		// Catch up to the server before overwriting, then confirm our write made
		// it back to the server.
		await waitForServerSync(repo, handle as DocHandle<unknown>, resolvedBackend, {
			idleMs: 1500,
			maxMs: 15000,
		});
		applyFileEntry(handle, fresh);
		await waitForServerSync(repo, handle as DocHandle<unknown>, resolvedBackend, {
			idleMs: 1500,
			maxMs: 15000,
		});
		dlog("yeet pushed %s (%d bytes) → %s", abs, bytes.length, handle.url);
		return { path: srcPath, bytes: bytes.length, url: handle.url };
	} finally {
		await cleanup();
	}
}

export async function sync(
	cwd: string,
	opts: { nuclear?: boolean } = {},
	report: Reporter = noReport,
	warn: Warn = noWarn,
): Promise<SyncResult | undefined> {
	if (opts.nuclear) {
		report("Recreating documents");
		await nuclearizeRepo(cwd, warn);
		report("Publishing to sync server");
		const published = await publishCurrentTree(cwd);
		return published && { ...published, conflicts: [] };
	}
	return await syncWorkdir(cwd, report, warn);
}

/**
 * Open an online repo, subscribe the root folder and every file leaf so the
 * network adapter announces them to peers, then wait for the local heads to
 * settle. No decode/diff/encode — used after nuclearizeRepo, where every doc
 * is freshly created locally and the server has nothing to merge in.
 */
async function publishCurrentTree(cwd: string): Promise<SyncSnapshot | undefined> {
	const root = path.resolve(cwd);
	const config = await readConfig(root);
	dlog("publish root=%s", root);

	const repo = await openRepo(config.backend, storageDir(root), { offline: false });
	const connWait = waitForConnection(repo, config.backend);
	try {
		const shape = await resolveShape(config.shape);
		const folderHandle = await repo.find<unknown>(config.rootUrl);
		const tree = await shape.decode({ repo, root: folderHandle });
		// Touch every leaf so the network adapter knows to push it.
		for (const [, fileUrl] of flattenLeaves(tree)) {
			await repo.find<UnixFileEntry>(fileUrl);
		}
		stampLastSyncAt(folderHandle);
		const sync = await waitForServerSync(repo, folderHandle, config.backend, {
			idleMs: 1500,
			maxMs: 15000,
		});
		await attachConnectMs(sync, connWait);
		dlog("publish complete synced=%s", sync.synced);
		return sync;
	} finally {
		await safeShutdown(repo);
	}
}

/**
 * Re-create every UnixFileEntry doc this repo references with a fresh URL,
 * then rewrite the existing folder doc's leaves to point at the new file
 * URLs. The folder doc URL itself is preserved so anyone holding it keeps
 * tracking this repo. Offline; the next sync publishes the new file docs
 * and the rewritten folder doc to the server.
 *
 * The previous file-doc URLs are orphaned from this repo's perspective.
 * Anyone holding one of those URLs directly continues to work from it;
 * this client just stops referencing them.
 */
export async function nuclearizeRepo(
	cwd: string,
	warn: Warn = noWarn,
): Promise<void> {
	const root = path.resolve(cwd);
	const config = await readConfig(root);
	dlog("nuclear root=%s rootUrl=%s", root, config.rootUrl);
	const isArtifactPath = await resolveIsArtifact(
		root,
		config.artifactDirectories,
		warn,
	);

	const repo = await openRepo(config.backend, storageDir(root), { offline: true });
	try {
		const shape = await resolveShape(config.shape);
		const folderHandle = await repo.find<unknown>(config.rootUrl);

		const title = path.basename(root) || undefined;
		const oldTree = await shape.decode({ repo, root: folderHandle });

		// For each leaf: read content, create a fresh UnixFileEntry doc.
		const newTree = newDir();
		for (const [posixPath, fileUrl] of flattenLeaves(oldTree)) {
			const bare = stripHeads(fileUrl);
			const oldFileHandle = await repo.find<UnixFileEntry>(bare);
			const oldDoc = oldFileHandle.doc();
			const newFileHandle = repo.create<UnixFileEntry>({
				"@patchwork": { type: "file" },
				name: oldDoc.name,
				extension: oldDoc.extension,
				mimeType: oldDoc.mimeType,
				content: oldDoc.content,
			});
			let finalUrl: AutomergeUrl = newFileHandle.url;
			if (isArtifactPath(posixPath)) {
				finalUrl = pinUrl(newFileHandle);
			}
			setFileAt(newTree, posixPath.split("/").filter(Boolean), finalUrl);
		}

		// Mutate the existing folder doc in place — same URL, new file leaves.
		await shape.encode({
			repo,
			tree: newTree,
			previousRoot: folderHandle,
			title,
			isArtifactDir: isArtifactPath,
		});
	} finally {
		await safeShutdown(repo);
	}
}

export async function save(
	cwd: string,
	report: Reporter = noReport,
	warn: Warn = noWarn,
): Promise<void> {
	await saveWorkdir(cwd, report, warn);
}

/** A sync's result: the server verdict, plus the paths left in conflict. */
export type SyncResult = SyncSnapshot & { conflicts: string[] };

const CONFLICTS_FILE = "conflicts.json";
const textDecoder = new TextDecoder();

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

/**
 * What the working tree was last written from: each path's file doc and
 * the heads of the version put on disk. Kept in `.pushwork/last-sync.json`
 * by every command that writes the tree (clone, sync, save, cut), and read
 * by sync as the base of its three-way merge (merge.ts).
 *
 * The replica can't serve as the base: changes keep arriving after the tree
 * is written (a file doc that syncs late), and a base newer than the disk
 * reads as a local edit that undoes them.
 */
type LastSync = Map<string, { url: AutomergeUrl; heads: UrlHeads }>;
const LAST_SYNC_FILE = "last-sync.json";

async function writeLastSync(root: string, record: LastSync): Promise<void> {
	const out: Record<string, { url: string; heads: string[] }> = {};
	for (const p of [...record.keys()].sort()) {
		const { url, heads } = record.get(p)!;
		out[p] = { url, heads: [...heads] };
	}
	await writeFileAtomic(
		path.join(pushworkDir(root), LAST_SYNC_FILE),
		new TextEncoder().encode(JSON.stringify(out, null, 1) + "\n"),
	);
}

async function readLastSyncRecord(root: string): Promise<LastSync | undefined> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(await fs.readFile(path.join(pushworkDir(root), LAST_SYNC_FILE), "utf8"));
	} catch {
		return undefined;
	}
	const record: LastSync = new Map();
	for (const [p, v] of Object.entries(parsed as Record<string, { url: AutomergeUrl; heads: UrlHeads }>)) {
		if (v && isValidAutomergeUrl(v.url) && Array.isArray(v.heads)) record.set(p, { url: v.url, heads: v.heads });
	}
	return record;
}

/**
 * The base of sync's three-way merge: the files as last written to disk.
 * Read from the record, each doc viewed at its recorded heads, so it doesn't
 * matter what the replica has received since (it can be read in the online
 * repo). A checkout synced before records existed has none: then the base is
 * the replica, read offline before connecting.
 */
async function readBase(repo: Repo, record: LastSync): Promise<Map<string, Uint8Array>> {
	const base = new Map<string, Uint8Array>();
	await Promise.all(
		[...record].map(async ([p, { url, heads }]) => {
			const handle = await repo.find<UnixFileEntry>(url);
			// Usually the doc hasn't moved since; only a doc that has needs a view.
			const now = handle.heads();
			const unmoved = now.length === heads.length && now.every((h) => heads.includes(h));
			base.set(p, contentToBytes((unmoved ? handle : handle.view(heads)).doc().content));
		}),
	);
	return base;
}

async function readReplicaBase(root: string, config: PushworkConfig): Promise<Map<string, Uint8Array>> {
	const repo = await openRepo(config.backend, storageDir(root), { offline: true });
	try {
		const shape = await resolveShape(config.shape);
		const folderHandle = await repo.find<unknown>(config.rootUrl);
		const files = await readFileBytes(repo, await shape.decode({ repo, root: folderHandle }));
		return new Map([...files].map(([p, { bytes }]) => [p, bytes]));
	} finally {
		await safeShutdown(repo);
	}
}

/**
 * `pushwork sync`: pull first, then write each locally changed file as a
 * three-way decision against the server's current copy (merge.ts), so the
 * CRDT is never asked to merge two edits made up from whole-file snapshots.
 *
 * 1. base = the replica as of the last sync (offline read); ours = the disk.
 * 2. Connect and pull the folder and every file that changed locally.
 * 3. Per changed path: keep the server's copy, write ours, delete, write a
 *    line merge, or (both changed the same lines) leave the server alone and
 *    put conflict markers on disk.
 * 4. Push, then check each written file came back as written before writing
 *    the result to disk; one that changed underneath is left on disk as is.
 *
 * A file holding pushwork's conflict markers is not synced until they're gone.
 */
async function syncWorkdir(
	cwd: string,
	report: Reporter,
	warn: Warn,
): Promise<SyncResult> {
	const root = path.resolve(cwd);
	const config = await readConfig(root);
	dlog("sync root=%s", root);
	const isArtifactPath = await resolveIsArtifact(root, config.artifactDirectories, warn);

	const previousRecord = await readLastSyncRecord(root);
	const replicaBase = previousRecord ? undefined : await readReplicaBase(root, config);
	report("Scanning working tree");
	const fsFiles = await walkDir(root, await loadIgnore(root));

	const repo = await openRepo(config.backend, storageDir(root), { offline: false });
	const connWait = waitForConnection(repo, config.backend);
	try {
		const shape = await resolveShape(config.shape);
		const folderHandle = await repo.find<unknown>(config.rootUrl);
		const base = previousRecord ? await readBase(repo, previousRecord) : replicaBase!;

		// Paths still holding conflict markers from an earlier sync are held back.
		const held = new Set<string>();
		for (const p of await readConflicts(root)) {
			const disk = fsFiles.get(p);
			if (disk && hasConflictMarkers(textDecoder.decode(disk))) {
				held.add(p);
				warn(`${p}: still has conflict markers, so it was not synced`);
			}
		}
		// Changed paths whose server copy couldn't be confirmed: left as they
		// are on disk and in the record, so the next sync sees them changed again.
		const deferred = new Set<string>();
		const touched = new Set<string>();
		for (const [p, bytes] of fsFiles) {
			if (!held.has(p) && !byteEq(base.get(p), bytes)) touched.add(p);
		}
		for (const p of base.keys()) if (!fsFiles.has(p)) touched.add(p);
		dlog("sync: %d paths changed locally, %d held", touched.size, held.size);

		// Every decision is made against the server's copy, so it must be
		// confirmed pulled: the folder first, then each changed file. A path
		// whose server copy isn't confirmed is held back this time.
		const theirs = new Map<string, { handle: DocHandle<UnixFileEntry>; bytes: Uint8Array; text: boolean }>();
		let theirsTree = await shape.decode({ repo, root: folderHandle });
		if (touched.size > 0) {
			report("Pulling from the server");
			const folder = await waitForServerSync(repo, folderHandle, config.backend, { idleMs: 1500, maxMs: 15000 });
			if (config.backend === "subduction" && !folder.synced && !folder.pending) {
				for (const p of touched) deferred.add(p);
				warn(`couldn't confirm the server's copy of the folder, so ${touched.size} local change(s) were not synced; try again`);
				touched.clear();
			}
			theirsTree = await shape.decode({ repo, root: folderHandle });
			const leaves = flattenLeaves(theirsTree);
			const wanted = [...touched].filter((p) => leaves.has(p));
			const handles = await Promise.all(wanted.map((p) => repo.find<UnixFileEntry>(stripHeads(leaves.get(p)!))));
			const pulled = await waitForPulled(repo, handles, config.backend, { maxMs: 15000 });
			wanted.forEach((p, i) => {
				const handle = handles[i];
				if (!pulled.has(handle)) {
					touched.delete(p);
					deferred.add(p);
					warn(`${p}: couldn't confirm the server's copy, so it was not synced; try again`);
					return;
				}
				const content = handle.doc().content;
				theirs.set(p, { handle, bytes: contentToBytes(content), text: typeof content === "string" });
			});
		}

		report("Merging local changes");
		const keepOnDisk = new Set([...held, ...deferred]);
		const conflicts: string[] = [];
		const conflictBase: LastSync = new Map();
		const wrote = new Map<string, Uint8Array>();
		// This sync's changes to the folder: a path's new file URL, or null to remove it.
		const edits = new Map<string, AutomergeUrl | null>();
		for (const p of [...touched].sort()) {
			const isArtifact = isArtifactPath(p);
			const ours = fsFiles.get(p);
			const server = theirs.get(p);
			const text =
				!isArtifact &&
				(server ? server.text : true) &&
				(ours ? typeof makeFileEntry(p, ours, false).content === "string" : true);
			const d = decide(base.get(p), ours, server?.bytes, text);
			dlog("sync decide %s: %s", p, d.kind);
			if ("note" in d && d.note) warn(`${p}: ${d.note}`);
			if (d.kind === "delete") {
				edits.set(p, null);
			} else if (d.kind === "write") {
				const fresh = makeFileEntry(p, d.bytes, isArtifact);
				let handle: DocHandle<UnixFileEntry>;
				if (server) {
					handle = server.handle;
					applyFileEntry(handle, fresh);
				} else {
					handle = repo.create<UnixFileEntry>(fresh);
				}
				edits.set(p, isArtifact ? pinUrl(handle) : handle.url);
				wrote.set(p, d.bytes);
			} else if (d.kind === "conflict") {
				conflicts.push(p);
				keepOnDisk.add(p);
				// The next sync compares the resolution with the server's copy as it was here.
				conflictBase.set(p, { url: stripHeads(server!.handle.url), heads: server!.handle.heads() });
				await writeFileAtomic(path.join(root, fromPosix(p)), d.disk);
			}
		}

		// Apply only those edits, to the folder as it is now: a path another
		// peer added since the pull is not ours to drop.
		const currentTree = await shape.decode({ repo, root: folderHandle });
		const current = flattenLeaves(currentTree);
		for (const [p, url] of edits) {
			if (url === null) current.delete(p);
			else current.set(p, url);
		}
		const newTree = newDir();
		for (const [p, url] of current) setFileAt(newTree, p.split("/").filter(Boolean), url);
		if (!sameTree(currentTree, newTree)) {
			await shape.encode({ repo, tree: newTree, previousRoot: folderHandle, isArtifactDir: isArtifactPath });
		}

		report("Syncing with peers");
		const hasArtifacts = [...current.keys()].some(isArtifactPath);
		let refreshed = false;
		if (hasArtifacts) {
			await waitForServerSync(repo, folderHandle, config.backend, { idleMs: 1500, maxMs: 15000 });
			refreshed = await refreshFolderPins(repo, folderHandle, shape, isArtifactPath);
		}
		stampLastSyncAt(folderHandle);
		const sync = await waitForServerSync(repo, folderHandle, config.backend, {
			idleMs: 1500,
			maxMs: refreshed ? 10000 : hasArtifacts ? 5000 : 15000,
		});

		const finalTree = await shape.decode({ repo, root: folderHandle });
		const finalLeaves = flattenLeaves(finalTree);

		// Pull every file before writing the tree, not only the folder: a
		// file another checkout changed must reach the disk in this sync.
		// Advisory: a file that hasn't arrived is written next sync. The
		// last-sync record keeps the disk and the base in step either way.
		report("Pulling files");
		const handles = await Promise.all(
			[...finalLeaves.values()].map((url) => repo.find<UnixFileEntry>(stripHeads(url))),
		);
		const pulled = await waitForPulled(repo, handles, config.backend);
		if (pulled.size < handles.length) {
			warn(`${handles.length - pulled.size} of ${handles.length} files hadn't finished arriving; the next sync brings them`);
		}

		// Each file we wrote should read back as written. One that doesn't
		// was also changed on the server between our pull and our push, so
		// Automerge merged the two edits: say so, since nobody has looked at it.
		for (const [p, bytes] of wrote) {
			const url = finalLeaves.get(p);
			if (!url) continue;
			const now = contentToBytes((await repo.find<UnixFileEntry>(stripHeads(url))).doc().content);
			if (!byteEq(now, bytes)) {
				warn(`${p}: also changed on the server during this sync; the file now holds both edits merged character by character, so check it`);
			}
		}

		if (conflicts.length > 0) report("Writing changes (conflicts left on disk)");
		else report("Writing changes");
		const record = await materializeTree(repo, root, finalTree, keepOnDisk);
		for (const [p, entry] of conflictBase) record.set(p, entry);
		for (const p of [...held, ...deferred]) {
			const previous = previousRecord?.get(p);
			if (previous) record.set(p, previous);
		}
		await writeLastSync(root, record);
		const unresolved = [...held, ...conflicts].sort();
		await writeConflicts(root, unresolved);
		await attachConnectMs(sync, connWait);
		dlog("sync complete synced=%s conflicts=%d", sync.synced, unresolved.length);
		return { ...sync, conflicts: unresolved };
	} finally {
		await safeShutdown(repo);
	}
}

/**
 * `pushwork save`: write the working tree into the local replica without
 * contacting the server. Each changed file is diffed against the replica and
 * applied as an Automerge edit, so the next sync merges it with whatever the
 * server has as a concurrent CRDT edit (not three-way: there is no server
 * copy to compare against offline).
 */
async function saveWorkdir(cwd: string, report: Reporter, warn: Warn): Promise<void> {
	const root = path.resolve(cwd);
	const config = await readConfig(root);
	dlog("save root=%s", root);
	const isArtifactPath = await resolveIsArtifact(root, config.artifactDirectories, warn);

	const repo = await openRepo(config.backend, storageDir(root), { offline: true });
	try {
		const shape = await resolveShape(config.shape);
		const folderHandle = await repo.find<unknown>(config.rootUrl);
		const previousTree = await shape.decode({ repo, root: folderHandle });
		const previousFiles = await readFileBytes(repo, previousTree);

		report("Scanning working tree");
		const fsFiles = await walkDir(root, await loadIgnore(root));

		report("Writing documents");
		const newTree = await pushFiles(repo, fsFiles, previousFiles, isArtifactPath);
		if (!sameTree(previousTree, newTree)) {
			await shape.encode({ repo, tree: newTree, previousRoot: folderHandle, isArtifactDir: isArtifactPath });
		}
		await writeLastSync(root, await materializeTree(repo, root, await shape.decode({ repo, root: folderHandle })));
	} finally {
		await safeShutdown(repo);
	}
}

export type HeadsEntry = {
	path: string; // "/" for the root folder doc, posix file path otherwise
	url: AutomergeUrl;
	heads: string[];
};

/**
 * List the current Automerge heads for the root folder doc and every file
 * leaf it references. Offline; never contacts a sync server.
 *
 * `pathspec` filters results: exact match, or prefix match against a folder
 * (e.g. "src" or "src/" matches "src/index.ts"). Pass "/" to show only the
 * root folder doc.
 */
export async function heads(
	cwd: string,
	pathspec?: string,
): Promise<HeadsEntry[]> {
	const root = path.resolve(cwd);
	const config = await readConfig(root);

	const repo = await openRepo(config.backend, storageDir(root), { offline: true });
	try {
		const shape = await resolveShape(config.shape);
		const folderHandle = await repo.find<unknown>(config.rootUrl);
		const tree = await shape.decode({ repo, root: folderHandle });

		const out: HeadsEntry[] = [];
		const matches = (p: string) => matchesPathspec(p, pathspec);

		if (matches("/")) {
			out.push({
				path: "/",
				url: config.rootUrl,
				heads: folderHandle.heads() ?? [],
			});
		}

		for (const [posixPath, fileUrl] of flattenLeaves(tree)) {
			if (!matches(posixPath)) continue;
			const handle = await repo.find<UnixFileEntry>(fileUrl);
			out.push({
				path: posixPath,
				url: fileUrl,
				heads: handle.heads() ?? [],
			});
		}

		out.sort((a, b) => a.path.localeCompare(b.path));
		return out;
	} finally {
		await safeShutdown(repo);
	}
}

function matchesPathspec(path: string, spec?: string): boolean {
	if (!spec) return true;
	if (spec === "/") return path === "/";
	const trimmed = spec.endsWith("/") ? spec.slice(0, -1) : spec;
	if (path === trimmed) return true;
	return path.startsWith(trimmed + "/");
}

export async function status(cwd: string): Promise<{ diff: Diff }> {
	const root = path.resolve(cwd);
	const config = await readConfig(root);

	const repo = await openRepo(config.backend, storageDir(root), { offline: true });
	try {
		const shape = await resolveShape(config.shape);
		const folderHandle = await repo.find<unknown>(config.rootUrl);
		const previousTree = await shape.decode({ repo, root: folderHandle });
		const previousFiles = await readFileBytes(repo, previousTree);

		const ig = await loadIgnore(root);
		const fsFiles = await walkDir(root, ig);

		const diff = computeDiff(previousFiles, fsFiles);
		return { diff };
	} finally {
		await safeShutdown(repo);
	}
}

export async function diff(
	cwd: string,
	limitToPath?: string,
): Promise<Array<{ path: string; kind: "added" | "modified" | "deleted"; before?: Uint8Array; after?: Uint8Array }>> {
	const root = path.resolve(cwd);
	const config = await readConfig(root);

	const repo = await openRepo(config.backend, storageDir(root), { offline: true });
	try {
		const shape = await resolveShape(config.shape);
		const folderHandle = await repo.find<unknown>(config.rootUrl);
		const previousTree = await shape.decode({ repo, root: folderHandle });
		const previousFiles = await readFileBytes(repo, previousTree);

		const ig = await loadIgnore(root);
		const fsFiles = await walkDir(root, ig);

		const out: Array<{ path: string; kind: "added" | "modified" | "deleted"; before?: Uint8Array; after?: Uint8Array }> = [];
		for (const [p, bytes] of fsFiles) {
			if (limitToPath && p !== limitToPath) continue;
			const prev = previousFiles.get(p);
			if (!prev) {
				out.push({ path: p, kind: "added", after: bytes });
			} else if (!byteEq(prev.bytes, bytes)) {
				out.push({ path: p, kind: "modified", before: prev.bytes, after: bytes });
			}
		}
		for (const [p, prev] of previousFiles) {
			if (limitToPath && p !== limitToPath) continue;
			if (!fsFiles.has(p)) out.push({ path: p, kind: "deleted", before: prev.bytes });
		}
		return out;
	} finally {
		await safeShutdown(repo);
	}
}

/**
 * Capture the working tree's changes against the saved state into a local
 * snarf, then reset the working tree to the saved state. Snarfs live in
 * `.pushwork/snarf/` and are never synced.
 */
export async function cutWorkdir(
	cwd: string,
	opts: { name?: string } = {},
): Promise<{ id: number; entries: number }> {
	const root = path.resolve(cwd);
	const config = await readConfig(root);
	dlog("cut root=%s name=%s", root, opts.name ?? "(unnamed)");

	const repo = await openRepo(config.backend, storageDir(root), { offline: true });
	try {
		const shape = await resolveShape(config.shape);
		const folderHandle = await repo.find<unknown>(config.rootUrl);
		const previousTree = await shape.decode({ repo, root: folderHandle });
		const previousFiles = await readFileBytes(repo, previousTree);

		const ig = await loadIgnore(root);
		const fsFiles = await walkDir(root, ig);

		const entries: SnarfEntry[] = [];
		for (const [p, bytes] of fsFiles) {
			const prev = previousFiles.get(p);
			if (!prev) {
				entries.push({ path: p, kind: "added", contentBase64: encodeBytes(bytes) });
			} else if (!byteEq(prev.bytes, bytes)) {
				entries.push({
					path: p,
					kind: "modified",
					contentBase64: encodeBytes(bytes),
				});
			}
		}
		for (const [p] of previousFiles) {
			if (!fsFiles.has(p)) entries.push({ path: p, kind: "deleted" });
		}

		if (entries.length === 0) {
			throw new Error("nothing to cut: working tree clean");
		}
		entries.sort((a, b) => a.path.localeCompare(b.path));

		const snarf = await appendSnarf(root, {
			name: opts.name,
			entries,
		});

		// Reset working tree to the saved state.
		await writeLastSync(root, await materializeTree(repo, root, previousTree));
		dlog("cut complete id=%d entries=%d", snarf.id, entries.length);
		return { id: snarf.id, entries: entries.length };
	} finally {
		await safeShutdown(repo);
	}
}

/**
 * Apply a snarf on top of the current working tree, then remove the snarf
 * entry. Refuses if the working tree has uncommitted changes (caller can
 * `pushwork save` or `pushwork cut` first).
 */
export async function pasteSnarf(
	cwd: string,
	selector?: string,
): Promise<{ id: number; entries: number; name?: string }> {
	const root = path.resolve(cwd);
	const config = await readConfig(root);

	// Check the working tree is clean against the saved state.
	const repo = await openRepo(config.backend, storageDir(root), { offline: true });
	try {
		const shape = await resolveShape(config.shape);
		const folderHandle = await repo.find<unknown>(config.rootUrl);
		const previousTree = await shape.decode({ repo, root: folderHandle });
		const previousFiles = await readFileBytes(repo, previousTree);
		const ig = await loadIgnore(root);
		const fsFiles = await walkDir(root, ig);
		const dirty = computeDiff(previousFiles, fsFiles);
		if (dirty.added.length || dirty.modified.length || dirty.deleted.length) {
			throw new Error(
				"refusing to paste: working tree has uncommitted changes. run `pushwork save` or `pushwork cut` first.",
			);
		}
	} finally {
		await safeShutdown(repo);
	}

	const snarf = await takeSnarf(root, selector);
	if (!snarf) {
		throw new Error(
			selector
				? `no snarf matches "${selector}"`
				: "nothing to paste: no snarfs",
		);
	}

	for (const entry of snarf.entries) {
		const target = path.join(root, fromPosix(entry.path));
		if (entry.kind === "deleted") {
			try {
				await fs.unlink(target);
			} catch {
				// already gone
			}
			await pruneEmptyDirs(root, path.dirname(fromPosix(entry.path)));
		} else if (entry.contentBase64 != null) {
			const bytes = decodeBytes(entry.contentBase64);
			await writeFileAtomic(target, bytes);
		}
	}

	dlog("paste complete id=%d entries=%d", snarf.id, snarf.entries.length);
	return { id: snarf.id, name: snarf.name, entries: snarf.entries.length };
}

export async function showSnarfs(cwd: string): Promise<Snarf[]> {
	return listSnarfs(path.resolve(cwd));
}

type Stamped = { lastSyncAt?: number };

function stampLastSyncAt(handle: DocHandle<unknown>): void {
	(handle as DocHandle<Stamped>).change((d: Stamped) => {
		d.lastSyncAt = Date.now();
	});
}

/**
 * Await the connection probe started at repo-open and stamp its measured connect
 * time (and any server peer id) onto the sync snapshot.
 */
async function attachConnectMs(
	sync: SyncSnapshot | undefined,
	connWait: Promise<Connection> | undefined,
): Promise<void> {
	if (!connWait) return;
	const conn = await connWait;
	if (sync) {
		sync.connectMs = conn.connectMs;
		if (sync.serverPeerId == null) sync.serverPeerId = conn.serverPeerId;
	}
}

function normalizeDirs(dirs: readonly string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const d of dirs) {
		const norm = normalizeArtifactDir(d);
		if (!norm || seen.has(norm)) continue;
		seen.add(norm);
		out.push(norm);
	}
	return out;
}

function computeDiff(
	previous: Map<string, { url: AutomergeUrl; bytes: Uint8Array }>,
	current: Map<string, Uint8Array>,
): Diff {
	const added: string[] = [];
	const modified: string[] = [];
	const deleted: string[] = [];
	for (const [p, bytes] of current) {
		const prev = previous.get(p);
		if (!prev) added.push(p);
		else if (!byteEq(prev.bytes, bytes)) modified.push(p);
	}
	for (const p of previous.keys()) {
		if (!current.has(p)) deleted.push(p);
	}
	added.sort();
	modified.sort();
	deleted.sort();
	return { added, modified, deleted };
}

async function pushFiles(
	repo: Repo,
	fsFiles: Map<string, Uint8Array>,
	previous: Map<string, { url: AutomergeUrl; bytes: Uint8Array }> | undefined,
	isArtifactPath: IsArtifact,
): Promise<VfsNode> {
	const root = newDir();
	let created = 0;
	let updated = 0;
	let unchanged = 0;
	for (const [posixPath, bytes] of fsFiles) {
		const segments = posixPath.split("/").filter(Boolean);
		const isArtifact = isArtifactPath(posixPath);
		const fresh = makeFileEntry(posixPath, bytes, isArtifact);
		const prev = previous?.get(posixPath);

		let baseUrl: AutomergeUrl;
		if (prev && byteEq(prev.bytes, bytes)) {
			// Unchanged path: keep the existing file-doc URL. For artifacts
			// we'll re-pin from the current heads below.
			baseUrl = stripHeads(prev.url);
			unchanged++;
		} else if (prev) {
			// Changed path: mutate the existing file doc in place (see
			// applyFileEntry). This keeps the file URL stable across edits and
			// avoids the propagation race where a brand-new file doc URL is
			// referenced by the folder before its bytes have reached the server.
			const refreshUrl = stripHeads(prev.url);
			const handle = await repo.find<UnixFileEntry>(refreshUrl);
			applyFileEntry(handle, fresh);
			baseUrl = refreshUrl;
			updated++;
			dlog("pushFiles updated %s url=%s artifact=%s bytes=%d", posixPath, baseUrl, isArtifact, bytes.length);
		} else {
			// New path: create a fresh file doc.
			const handle = repo.create<UnixFileEntry>(fresh);
			baseUrl = handle.url;
			created++;
			dlog("pushFiles created %s url=%s artifact=%s bytes=%d", posixPath, baseUrl, isArtifact, bytes.length);
		}

		const finalUrl = isArtifact
			? pinUrl(await repo.find<UnixFileEntry>(baseUrl))
			: baseUrl;
		setFileAt(root, segments, finalUrl);
	}
	dlog("pushFiles done: %d created, %d updated, %d unchanged", created, updated, unchanged);
	return root;
}

/**
 * Re-pin every artifact leaf in the folder doc to its file doc's current
 * heads. Bare (non-artifact) URLs are left as-is since they already track
 * current heads implicitly. Returns true if any leaf URL was rewritten.
 */
async function refreshFolderPins(
	repo: Repo,
	folderHandle: DocHandle<unknown>,
	shape: Shape,
	isArtifactPath: IsArtifact,
): Promise<boolean> {
	const tree = await shape.decode({ repo, root: folderHandle });
	const refreshed = newDir();
	let changed = false;
	for (const [posixPath, currentUrl] of flattenLeaves(tree)) {
		const segments = posixPath.split("/").filter(Boolean);
		let finalUrl: AutomergeUrl = currentUrl;
		if (isArtifactPath(posixPath)) {
			const handle = await repo.find<UnixFileEntry>(stripHeads(currentUrl));
			const repinned = pinUrl(handle);
			if (repinned !== currentUrl) {
				finalUrl = repinned;
				changed = true;
			}
		}
		setFileAt(refreshed, segments, finalUrl);
	}
	if (changed) {
		dlog("refreshFolderPins: re-pinned artifacts to current heads");
		await shape.encode({
			repo,
			tree: refreshed,
			previousRoot: folderHandle,
			isArtifactDir: isArtifactPath,
		});
	}
	return changed;
}

async function readFileBytes(
	repo: Repo,
	tree: VfsNode,
): Promise<Map<string, { url: AutomergeUrl; bytes: Uint8Array }>> {
	const out = new Map<string, { url: AutomergeUrl; bytes: Uint8Array }>();
	for (const [posixPath, fileUrl] of flattenLeaves(tree)) {
		const handle = await repo.find<UnixFileEntry>(fileUrl);
		out.set(posixPath, {
			url: fileUrl,
			bytes: contentToBytes(handle.doc().content),
		});
	}
	return out;
}

async function materializeTree(
	repo: Repo,
	root: string,
	tree: VfsNode,
	// Paths left exactly as they are on disk: neither written nor deleted.
	keep: ReadonlySet<string> = new Set(),
): Promise<LastSync> {
	const leaves = flattenLeaves(tree);
	const record: LastSync = new Map();

	// Fetch all leaves concurrently: a single Subduction connection
	// multiplexes concurrent `repo.find`s, so per-doc sync round-trips overlap
	// instead of serializing (benched vs serial and vs the old worker pool in
	// ADR-031/032). The transport's own receive-credit windowing is the
	// backpressure; no artificial cap here.
	const desired = new Map<string, Uint8Array>();
	await Promise.all(
		[...leaves].map(async ([posixPath, fileUrl]) => {
			const handle = await repo.find<UnixFileEntry>(fileUrl);
			// Content and heads read together, so the record names exactly
			// the version written to disk.
			desired.set(posixPath, contentToBytes(handle.doc().content));
			record.set(posixPath, { url: stripHeads(fileUrl), heads: handle.heads() });
		}),
	);
	dlog("materialize desired: %d files", desired.size);
	// Invariant: every leaf was fetched. The loop below DELETES anything on
	// disk that isn't in `desired`, so a silent fetch shortfall must be a loud
	// error here rather than a tree wipe.
	if (desired.size !== leaves.size) {
		throw new Error(
			`materialize fetched ${desired.size} of ${leaves.size} documents; refusing to reconcile a partial tree`,
		);
	}

	const ig = await loadIgnore(root);
	const present = await walkDir(root, ig);

	let written = 0;
	let removed = 0;
	for (const [posixPath, bytes] of desired) {
		if (keep.has(posixPath)) continue;
		if (byteEq(present.get(posixPath), bytes)) continue;
		await writeFileAtomic(path.join(root, fromPosix(posixPath)), bytes);
		written++;
	}
	for (const posixPath of present.keys()) {
		if (desired.has(posixPath) || keep.has(posixPath)) continue;
		try {
			await fs.unlink(path.join(root, fromPosix(posixPath)));
			removed++;
		} catch {
			// already gone
		}
		await pruneEmptyDirs(root, path.dirname(fromPosix(posixPath)));
	}
	dlog("materialize done: %d written, %d removed", written, removed);
	for (const p of keep) record.delete(p);
	return record;
}

const fromPosix = (p: string) => p.split("/").join(path.sep);

async function pruneEmptyDirs(root: string, relDir: string): Promise<void> {
	let dir = relDir;
	while (dir && dir !== "." && dir !== path.sep) {
		const full = path.join(root, dir);
		try {
			const entries = await fs.readdir(full);
			if (entries.length > 0) return;
			await fs.rmdir(full);
		} catch {
			return;
		}
		dir = path.dirname(dir);
	}
}

function sameTree(a: VfsNode, b: VfsNode): boolean {
	const av = flattenLeaves(a);
	const bv = flattenLeaves(b);
	if (av.size !== bv.size) return false;
	for (const [k, v] of av) {
		if (bv.get(k) !== v) return false;
	}
	return true;
}

export type { Shape, UnixFileEntry, VfsNode, PushworkConfig };
