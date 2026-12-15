#!/usr/bin/env node
import "./log.js"; // sets up DEBUG=true → DEBUG=* before anything else
import * as path from "path";
import { Command } from "@commander-js/extra-typings";
import { DEFAULT_PUBLIC_APP } from "./apps.js";
import { addContact, listContacts, removeContact } from "./contacts.js";
import type { SyncReport } from "./docs.js";
import { log } from "./log.js";
import { out } from "./output.js";
import { ACCESS_LEVELS, isAccessLevel } from "./protected.js";
import {
	addKeyhiveApp,
	clone,
	createKeyhiveApp,
	cutWorkdir,
	diff,
	heads,
	init,
	keyhiveApps,
	keyhiveInfo,
	listShapes,
	merge,
	migrate,
	pasteSnarf,
	plural,
	removeKeyhiveApp,
	removeShape,
	repoAccess,
	type RepoSummary,
	save,
	setContactAccess,
	setPublicAccess,
	shapeInstall,
	showSnarfs,
	status,
	sync,
	type SyncSummary,
	track,
	url,
	yeet,
	yoink,
} from "./pushwork.js";
import type { AutomergeUrl } from "./url.js";
import { formatVersions } from "./version.js";

const dlog = log("cli");

const collect = (value: string, prev: string[] | undefined) =>
	(prev ?? []).concat(value);

const report = (phase: string) => out.step(phase);

// Warnings raised mid-operation are flushed after the result line, because
// printing one clears the active spinner and would swallow the result.
const warnings: string[] = [];
const warn = (message: string) => {
	warnings.push(message);
};
const flushWarnings = () => {
	for (const w of warnings) out.warn(w);
	warnings.length = 0;
};

const fmtHeads = (heads: string[]) => (heads.length ? heads.join(" ") : "(none)");

function verdict(sync: SyncReport): { state: string; detail: string } {
	if (!sync.online) return { state: "OFFLINE", detail: sync.error ?? "" };
	if (sync.unsynced.length === 0) return { state: "SYNCED", detail: "" };
	return {
		state: "PENDING",
		detail: `${plural(sync.unsynced.length, "document")} not confirmed by the server`,
	};
}

function reportSync(sync: SyncSummary): void {
	const { state, detail } = verdict(sync);
	if (out.isPorcelain) {
		out.log(`sync\t${state.toLowerCase()}`);
		if (sync.error) out.log(`error\t${sync.error}`);
		out.log(`connect\t${sync.connectMs ?? ""}`);
		out.log(`root\t${sync.url}\t${sync.heads.join(" ")}`);
		for (const u of sync.unsynced) out.log(`unsynced\t${u}`);
		return;
	}
	out.block(state, detail);
	out.obj({ "root doc": sync.url, "root heads": fmtHeads(sync.heads) });
}

const summaryRows = (root: string, info: RepoSummary, filesLabel: string) => ({
	Path: root,
	Files: `${info.files} ${filesLabel}`,
});

async function pickStrategyInteractively(info: {
	url: AutomergeUrl;
	viewCode: () => string;
}): Promise<boolean> {
	out.info(
		`This repo's root doc has no standard @patchwork.type but declares a custom strategy: ${info.url}`,
	);
	out.warn(
		"Running it executes code written by the document's author. Inspect it first.",
	);
	for (;;) {
		const choice = await out.select<"run" | "view" | "abort">(
			"Download and run this strategy?",
			[
				{ value: "run", label: "Run it", hint: "decode this repo with the strategy" },
				{ value: "view", label: "View the code first" },
				{ value: "abort", label: "Abort the clone" },
			],
		);
		if (choice === "run") return true;
		if (choice === "abort") return false;
		out.log("\n----- .pushworkStrategy -----");
		out.log(info.viewCode().replace(/\n?$/, "\n") + "----- end -----\n");
	}
}

const program = new Command()
	.name("pushwork")
	.description("Bidirectional directory synchronization using Automerge CRDTs")
	.version(formatVersions(), "-v, --version", "Print version info and exit")
	.option(
		"--porcelain",
		"Machine-readable output: tab-separated lines, no spinners/colors/prompts",
	)
	.option("-q, --quiet", "Suppress progress; show only results and errors")
	.option("--silent", "Suppress all output except errors (check exit code)")
	.hook("preAction", (thisCommand) => {
		const opts = thisCommand.opts();
		out.configure({
			porcelain: Boolean(opts.porcelain),
			verbosity: opts.silent ? "silent" : opts.quiet ? "quiet" : "normal",
		});
	});

program
	.command("version")
	.description("Print pushwork and Automerge package versions")
	.action(() => {
		out.log(formatVersions());
	});

program
	.command("init")
	.description("Initialize pushwork in a directory")
	.argument("[dir]", "Directory to initialize", ".")
	.option("--offline", "Don't contact the sync server")
	.option("--sync-server <url>", "Sync server for document data, saved in the repo's config")
	.option(
		"--shape <shape>",
		"Document shape: vfs, patchwork-folder, an installed shape's name, or a path to a shape module",
		"vfs",
	)
	.option(
		"--artifact-dir <dir>",
		"Directory whose contents are stored as ImmutableString and pinned with heads in the root doc. Repeatable.",
		collect,
		undefined as string[] | undefined,
	)
	.option("--keyhive", "Protect the repo with keyhive: only you can read it, unless you give others access")
	.option(
		"--server-access <level>",
		"With --keyhive: what the sync server may do, relay (store and forward, not read), read, edit or admin",
		"relay",
	)
	.option("--public-access <level>", "With --keyhive: read or edit, for whoever has an app's key (no more than the key gives)")
	.option("--public-app <app>", `With --public-access: whose app key (default ${DEFAULT_PUBLIC_APP}); see \`pushwork keyhive apps\``)
	.action(async (dir, opts) => {
		dlog("init dir=%s opts=%o", dir, opts);
		if (!isAccessLevel(opts.serverAccess)) {
			throw new Error(`--server-access must be one of ${ACCESS_LEVELS.join(", ")}`);
		}
		if ((opts.publicAccess || opts.publicApp) && !opts.keyhive) throw new Error("--public-access and --public-app need --keyhive");
		if (opts.publicAccess !== undefined && opts.publicAccess !== "read" && opts.publicAccess !== "edit") {
			throw new Error("--public-access is read or edit");
		}
		if (opts.publicApp && !opts.publicAccess) throw new Error("--public-app needs --public-access");
		const root = path.resolve(dir);
		out.intro("pushwork init");
		out.task(opts.offline ? "Initializing" : "Connecting to sync server");
		const info = await init(
			{
				dir: root,
				shape: opts.shape,
				artifactDirectories: opts.artifactDir,
				online: !opts.offline,
				syncServer: opts.syncServer,
				...(opts.keyhive && {
					keyhive: {
						serverAccess: opts.serverAccess,
						...(opts.publicAccess && { publicApp: opts.publicApp ?? DEFAULT_PUBLIC_APP, publicAccess: opts.publicAccess }),
					},
				}),
			},
			report,
			warn,
		);
		out.done(); // complete the final phase line before the summary
		out.obj(summaryRows(root, info, "tracked"));
		out.block("INITIALIZED", info.url);
		reportSync(info.sync);
		out.outro("Done");
		flushWarnings();
	});

const attachCommand = (name: string, description: string, dirArg: string) =>
	program
		.command(name)
		.description(description)
		.argument("<url>", "automerge: URL")
		.argument(dirArg, "Target directory", dirArg === "[dir]" ? "." : undefined)
		.option("--sync-server <url>", "Sync server for document data, saved in the repo's config")
		.option(
			"--shape <shape>",
			"Fallback shape if the root doc's @patchwork.type isn't recognized (directory→vfs, folder→patchwork-folder) and no .pushworkStrategy is run: vfs, patchwork-folder, or path to a custom shape module",
			"vfs",
		)
		.option(
			"--artifact-dir <dir>",
			"Directory whose contents are stored as ImmutableString and pinned with heads in the root doc. Repeatable.",
			collect,
			undefined as string[] | undefined,
		);

const attachOpts = (
	u: string,
	root: string,
	opts: {
		shape: string;
		artifactDir?: string[];
		syncServer?: string;
	},
) => ({
	url: u,
	dir: root,
	shape: opts.shape,
	artifactDirectories: opts.artifactDir,
	syncServer: opts.syncServer,
	onStrategyDoc: pickStrategyInteractively,
});

attachCommand("clone", "Clone an automerge URL into a directory", "<dir>").action(
	async (u, dir, opts) => {
		dlog("clone url=%s dir=%s opts=%o", u, dir, opts);
		const root = path.resolve(dir);
		out.intro("pushwork clone");
		out.task("Connecting to sync server");
		const info = await clone(attachOpts(u, root, opts), report);
		out.done(); // complete the final phase line before the summary
		out.obj(summaryRows(root, info, "downloaded"));
		out.block("CLONED", info.url);
		reportSync(info.sync);
		out.outro("Done");
	},
);

attachCommand(
	"track",
	"Follow an automerge URL from an existing directory, leaving its files as they are",
	"[dir]",
).action(async (u, dir, opts) => {
	dlog("track url=%s dir=%s opts=%o", u, dir, opts);
	const root = path.resolve(dir);
	out.intro("pushwork track");
	out.task("Connecting to sync server");
	const info = await track(attachOpts(u, root, opts), report);
	out.done();
	out.obj(summaryRows(root, info, "tracked"));
	out.block("TRACKING", info.url);
	out.info("the next sync pushes local differences, including files missing here as deletions");
	out.outro("Done");
});

attachCommand(
	"merge",
	"Join an existing directory with an automerge URL, keeping files from both (local wins)",
	"[dir]",
).action(async (u, dir, opts) => {
	dlog("merge url=%s dir=%s opts=%o", u, dir, opts);
	const root = path.resolve(dir);
	out.intro("pushwork merge");
	out.task("Connecting to sync server");
	const info = await merge(attachOpts(u, root, opts), report, warn);
	out.done();
	out.obj(summaryRows(root, info, "in the url"));
	out.block("MERGED", info.url);
	reportSync(info.sync);
	out.outro("Done");
	flushWarnings();
});

program
	.command("migrate")
	.description("Upgrade a pushwork 2 repo in place (the old .pushwork is kept in .pushwork/pushwork_migration_backup_safe_to_delete)")
	.option("--sync-server <url>", "Sync server for document data, saved in the repo's config")
	.action(async (opts) => {
		const root = process.cwd();
		out.intro("pushwork migrate");
		out.task("Connecting to sync server");
		const info = await migrate(root, { syncServer: opts.syncServer }, report);
		out.done();
		out.obj(summaryRows(root, info, "tracked"));
		const { diff: d } = await status(root);
		const total = d.added.length + d.modified.length + d.deleted.length + d.renamed.length;
		if (total) {
			out.warn(
				`${plural(total, "file")} here differ from the server; the next sync pushes them. Check \`pushwork status\` first.`,
			);
		}
		out.outro("Done");
	});

const keyhive = program
	.command("keyhive")
	.description("Show your keyhive id and contact card, for others to give you access to their repos")
	.addHelpText(
		"after",
		`
Your card is printed on its own line, so it can be captured: \`pushwork keyhive --quiet\`.
Someone saves it with \`pushwork keyhive contacts add <name> <card>\` and gives you
access with \`pushwork keyhive access <name> read\` in their repo.`,
	)
	.action(async () => {
		const info = await keyhiveInfo();
		out.obj({ "Your id": info.id });
		out.info("Your contact card:");
		out.log(info.card);
	});

const contacts = keyhive.command("contacts").description("Keyhive contact cards by name, for giving access");

contacts
	.command("add")
	.description("Save someone's contact card under a name")
	.argument("<name>", "What to call them")
	.argument("<card>", "Their contact card (what `pushwork keyhive` printed for them), a file holding it, or an http(s) url")
	.action(async (name, card) => {
		const contact = await addContact(name, card);
		out.success(`saved ${contact.name} (${contact.id})`);
	});

contacts
	.command("ls")
	.description("List saved contacts")
	.action(async () => {
		const all = await listContacts();
		if (!all.length) out.info("no contacts; add one with `pushwork keyhive contacts add <name> <card>`");
		for (const c of all) out.log(`${c.name}\t${c.id}`);
	});

contacts
	.command("rm")
	.description("Forget a contact (their access to repos doesn't change)")
	.argument("<name>")
	.action(async name => {
		await removeContact(name);
		out.success(`removed ${name}`);
	});

keyhive
	.command("access")
	.description("In a keyhive repo: who has access, or set what a contact may do")
	.argument("[contact]", "A saved contact's name")
	.argument("[level]", `What they may do: ${ACCESS_LEVELS.join(", ")}, or none to revoke`)
	.action(async (contact, level) => {
		if (contact === undefined) {
			for (const m of await repoAccess(process.cwd())) {
				const who = m.you ? "you" : m.server ? "server" : m.app ? `public (${m.app})` : (m.name ?? m.id);
				out.log(`${m.access}\t${who}${who === m.id ? "" : `\t${m.id}`}`);
			}
			return;
		}
		if (level === undefined) throw new Error("give a level too: pushwork keyhive access <contact> <level>");
		if (level !== "none" && !isAccessLevel(level)) {
			throw new Error(`level must be one of ${ACCESS_LEVELS.join(", ")} or none`);
		}
		out.task(level === "none" ? `Revoking ${contact}'s access` : `Giving ${contact} ${level}`);
		await setContactAccess(process.cwd(), contact, level);
		out.done();
		out.success(level === "none" ? `${contact} has no access` : `${contact} can ${level}`);
	});

keyhive
	.command("public")
	.description("In a keyhive repo: what whoever has an app's key may do (read, edit), or stop sharing (none)")
	.argument("<level>", "read, edit or none; holders get no more than the app's key gives")
	.option("--app <app>", `Whose app key (default ${DEFAULT_PUBLIC_APP}); see \`pushwork keyhive apps\``)
	.action(async (level, opts) => {
		if (level !== "read" && level !== "edit" && level !== "none") throw new Error("public access is read, edit or none");
		const app = opts.app ?? DEFAULT_PUBLIC_APP;
		out.task(level === "none" ? `Stopping sharing with ${app}` : `Sharing it with ${app}`);
		await setPublicAccess(process.cwd(), level, app);
		out.done();
		out.success(level === "none" ? `no longer shared with ${app}` : `whoever has ${app}'s key can ${level} it`);
	});

async function printApps() {
	for (const a of await keyhiveApps()) {
		const state = a.imported ? "key here" : "not fetched";
		out.log(`${a.name}\t${state}${a.keyDoc ? `\t${a.keyDoc}` : ""}${a.builtIn ? "\tbuilt in" : ""}`);
	}
}

const apps = keyhive
	.command("apps")
	.description("Apps' published keys: a repo shared with an app is readable by whoever has its key")
	.action(printApps);

apps
	.command("ls")
	.description("List the apps pushwork knows")
	.action(printApps);

apps
	.command("add")
	.description("Fetch an app's key from its key doc and keep it, so its public repos open here")
	.argument("<name>", "The app's name")
	.argument("<keyDoc>", "The app's key doc (an automerge: url); for a built-in app, its key replaces the one pushwork ships")
	.option("--sync-server <url>", "Sync server to fetch the key doc from")
	.action(async (name, keyDoc, opts) => {
		const app = await addKeyhiveApp(name, keyDoc, opts.syncServer);
		out.success(`added ${app.name}`);
	});

apps
	.command("rm")
	.description("Forget an app's key on this machine")
	.argument("<name>")
	.action(async name => {
		await removeKeyhiveApp(name);
		out.success(`removed ${name}`);
	});

apps
	.command("create")
	.description("Make an app owned by your identity, and publish its key in a new key doc")
	.argument("<name>", "The app's name")
	.option("--sync-server <url>", "Sync server to keep the key doc on")
	.option("--edit", "Issue an edit key: holders can write to repos shared with the app at edit (read keys can't)")
	.addHelpText(
		"after",
		`
Your identity (~/.pushwork/key) owns the app: keep it, as only it can withdraw the key.
Share the printed key doc url; others run \`pushwork keyhive apps add <name> <url>\`.`,
	)
	.action(async (name, opts) => {
		out.task(`Publishing ${name}'s key`);
		const app = await createKeyhiveApp(name, opts.syncServer, { edit: opts.edit });
		out.done();
		out.block("KEY DOC", app.keyDoc ?? "");
	});

const shape = program.command("shape").description("Manage installed document shapes");

shape
	.command("install")
	.description("Install a shape so `--shape <name>` can use it")
	.argument("<source>", "A shape module: a file, an http(s) url, or an automerge: url of a file doc")
	.option("--name <name>", "Name to install it as (default: the source's file name)")
	.option("--sync-server <url>", "Sync server to fetch an automerge: url from")
	.action(async (source, opts) => {
		const { name, path: file } = await shapeInstall(process.cwd(), source, {
			name: opts.name,
			syncServer: opts.syncServer,
		});
		out.log(`installed shape ${name} (${file})`);
	});

shape
	.command("list")
	.description("List installed shapes")
	.action(async () => {
		for (const name of await listShapes()) out.log(name);
	});

shape
	.command("remove")
	.description("Remove an installed shape")
	.argument("<name>")
	.action(async (name) => {
		await removeShape(name);
		out.log(`removed shape ${name}`);
	});

program
	.command("url")
	.description("Print the automerge URL of this pushwork repo")
	.action(async () => {
		out.log(await url(process.cwd()));
	});

program
	.command("yoink")
	.description("Pull a single file doc by URL and write it to disk")
	.argument("<url>", "automerge: URL of a UnixFileEntry doc")
	.argument("[path]", "Where to write it (defaults to the doc's own name)")
	.option("--sync-server <url>", "Sync server to use (default: the repo's, else the default server)")
	.action(async (u, dest, opts) => {
		dlog("yoink url=%s dest=%s", u, dest);
		out.task("Yoinking");
		const result = await yoink(process.cwd(), u, dest, opts.syncServer);
		out.done(`yoinked ${result.path} (${plural(result.bytes, "byte")})`);
	});

program
	.command("yeet")
	.description("Push a single file from disk into a file doc by URL")
	.argument("<path>", "File to read")
	.argument("<url>", "automerge: URL of the UnixFileEntry doc to overwrite")
	.option("--sync-server <url>", "Sync server to use (default: the repo's, else the default server)")
	.action(async (src, u, opts) => {
		dlog("yeet src=%s url=%s", src, u);
		out.task("Yeeting");
		const result = await yeet(process.cwd(), src, u, opts.syncServer);
		out.done(`yeeted ${result.path} → ${result.url} (${plural(result.bytes, "byte")})`);
		const { state, detail } = verdict(result.sync);
		if (state !== "SYNCED") out.warn(`${state}${detail ? `: ${detail}` : ""}`);
	});

program
	.command("sync")
	.description("Sync local changes with peers")
	.option(
		"--nuclear",
		"Re-create every doc (file, folder) with a fresh URL before syncing. Stops referencing the old URLs from this repo.",
	)
	.action(async (opts) => {
		dlog("sync cwd=%s opts=%o", process.cwd(), opts);
		out.intro(opts.nuclear ? "pushwork sync --nuclear" : "pushwork sync");
		out.task("Connecting to sync server");
		const summary = await sync(process.cwd(), { nuclear: opts.nuclear }, report, warn);
		out.done(); // complete the final phase line before the summary
		reportSync(summary);
		const { conflicts } = summary;
		if (out.isPorcelain) for (const p of conflicts) out.log(`conflict\t${p}`);
		out.outro(conflicts.length > 0 ? `Synced, with ${plural(conflicts.length, "file")} in conflict` : "Done");
		flushWarnings();
		// Like git merge: a conflict is a failure the caller must see.
		if (conflicts.length > 0) process.exitCode = 1;
	});

program
	.command("save")
	.alias("commit")
	.description("Commit local changes without contacting the sync server")
	.action(async () => {
		dlog("save cwd=%s", process.cwd());
		out.task("Saving");
		await save(process.cwd(), undefined, warn);
		out.done("saved");
		flushWarnings();
	});

program
	.command("status")
	.description("Show changes against the saved state")
	.action(async () => {
		const { diff: d } = await status(process.cwd());
		const total = d.added.length + d.modified.length + d.deleted.length + d.renamed.length;
		if (out.isPorcelain) {
			for (const p of d.modified) out.log(`modified\t${p}`);
			for (const p of d.added) out.log(`added\t${p}`);
			for (const p of d.deleted) out.log(`deleted\t${p}`);
			for (const r of d.renamed) out.log(`renamed\t${r.from}\t${r.to}`);
			return;
		}
		if (total === 0) {
			out.log("nothing to save, working tree clean");
			return;
		}
		const lines = ["Changes:"];
		for (const p of d.modified) lines.push(`  modified:   ${p}`);
		for (const p of d.added) lines.push(`  added:      ${p}`);
		for (const p of d.deleted) lines.push(`  deleted:    ${p}`);
		for (const r of d.renamed) lines.push(`  renamed:    ${r.from} -> ${r.to}`);
		out.log(lines.join("\n"));
	});

program
	.command("diff")
	.description("Show textual diffs of local changes against the saved state")
	.argument("[path]", "Limit to a specific path")
	.action(async (limitPath) => {
		const entries = await diff(process.cwd(), limitPath);
		if (entries.length === 0) {
			out.log("(no changes)");
			return;
		}
		const { createPatch, createTwoFilesPatch } = await import("diff");
		const td = new TextDecoder("utf-8", { fatal: false });
		const chunks: string[] = [];
		for (const e of entries) {
			const before = e.before ? td.decode(e.before) : "";
			const after = e.after ? td.decode(e.after) : "";
			if (e.kind === "renamed") {
				chunks.push(`*** ${e.from} -> ${e.path}`);
				chunks.push(createTwoFilesPatch(e.from!, e.path, before, after, "", ""));
				continue;
			}
			const header =
				e.kind === "added"
					? `+++ ${e.path}`
					: e.kind === "deleted"
						? `--- ${e.path}`
						: `*** ${e.path}`;
			chunks.push(header);
			chunks.push(createPatch(e.path, before, after, "", ""));
		}
		out.log(chunks.join("\n"));
	});

program
	.command("heads")
	.description("Print Automerge heads for the root folder and every file doc (offline)")
	.argument("[pathspec]", "Limit to a path or path prefix (e.g. \"src\" or \"src/foo.ts\")")
	.action(async (pathspec) => {
		const entries = await heads(process.cwd(), pathspec);
		if (entries.length === 0) {
			out.log("(no matching docs)");
			return;
		}
		out.log(
			entries
				.map((e) => `${e.path}\t${e.url}\t${e.heads.join(" ")}`)
				.join("\n"),
		);
	});

program
	.command("cut")
	.description("Snarf working-tree changes and reset the tree to the saved state (offline)")
	.argument("[name]", "Optional name for the snarf entry")
	.action(async (name) => {
		const result = await cutWorkdir(process.cwd(), { name });
		out.success(`cut #${result.id}: ${plural(result.entries, "entry", "entries")}`);
	});

program
	.command("paste")
	.description("Re-apply a snarfed set of changes; default is the most recent (offline)")
	.argument("[id-or-name]", "Snarf id or name")
	.action(async (selector) => {
		const result = await pasteSnarf(process.cwd(), selector);
		const label = result.name ? ` (${result.name})` : "";
		out.success(
			`pasted #${result.id}${label}: ${plural(result.entries, "entry", "entries")}`,
		);
	});

program
	.command("snarfs")
	.alias("clipboard")
	.description("List snarfed change sets (newest first)")
	.action(async () => {
		const snarfs = await showSnarfs(process.cwd());
		if (snarfs.length === 0) {
			out.log("(no snarfs)");
			return;
		}
		out.arr(
			snarfs.map((s) => {
				const ts = new Date(s.createdAt).toISOString();
				const name = s.name ? ` "${s.name}"` : "";
				return `#${s.id}${name}  ${plural(s.entries.length, "entry", "entries")}  ${ts}`;
			}),
		);
	});

program
	.parseAsync(process.argv)
	// A command may set process.exitCode (sync does, for conflicts).
	.then(() => out.exit(typeof process.exitCode === "number" ? process.exitCode : 0))
	.catch((err) => {
		out.error(err instanceof Error ? err.message : String(err));
		out.exit(1);
	});
