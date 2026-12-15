// Public access, the way keyhive's published-keys pattern does it: each app has an Anyone
// group, publishes a key for it, and keeps the key in a plain document anyone can fetch.
// A repo is public to an app once its group is shared with that app's Anyone at Read;
// whoever imported the app's key can then read it.
//
//   app owner ─[admin]→ Anyone ─[read]→ key's reader ─[relay]→ … ─[relay]→ each holder
//   repo group ─[read]→ Anyone                                   (made public to the app)
//
// Pushwork ships the apps it knows with their keys (APPS); ~/.pushwork/apps.json adds to and
// overrides them, holding each added app's key once fetched. The archive doesn't keep a key's reader secret, so
// every open imports the stored keys again (keyhive: safe to repeat).

import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { createMemoryStorage } from "@automerge/automerge-subduction";
import { Identifier, MemberedId, Power, PublishedKey } from "@keyhive/keyhive";
import { Docs } from "./docs";
import { signerFrom } from "./key";
import { type Hive } from "./keyhive";
import { log } from "./log";
import { isValidAutomergeUrl, type AutomergeUrl } from "./url";

const debug = log("apps");

/** The app whose Anyone pushwork's public repos are shared with by default. */
export const DEFAULT_PUBLIC_APP = "patchwork";

/**
 * The apps pushwork ships, with their published keys. Each key comes from an identity that
 * existed only to make it (scripts/app-key.ts), so it can't be withdrawn, only rotated: the
 * key it replaces moves to `retired`, which `keyhive public` takes off a repo it changes.
 */
export const APPS: Readonly<Record<string, { key: string; retired?: readonly string[] }>> = {
	patchwork: {
		key: "S0hVAHAaug0b+qZGHrc5u3QK77QIdk9KAnD6uqgj6moQAjeQkYNJnerC+2fUcaJYZsn1RnjF2tOYdzRpZxfmhy3loKkBew4PtA9rfBcslNsnSi7IR3Ix9Sbu3Wzd9zScUiAGaX0Bmtb8NOrnkeuRPgBgRZ5pl+W+/VnrXRtmf8gPTa167yRtt51+3ml1oN9JXA/0uCZcE2JEuR1jjY8uun07i1H8RARLSEQAYOHfb9qDHgopOf2Xzb6MQ5rtnYpHRxGUWVQ1qprVhY5Cew4PtA9rfBcslNsnSi7IR3Ix9Sbu3Wzd9zScUiAGaX1wGroNG/qmRh63Obt0Cu+0CHZPSgJw+rqoI+pqEAI3kFIA1p+qwd7LuijXcOocQPiEAdf7uKb4UmtAOmjm2KPU+YuizmDvJy8RswgeWPxT0kDDhpWQwmhmoVN5lSfIjWAzAUtIRAB7Dg+0D2t8FyyU2ydKLshHcjH1Ju7dbN33NJxSIAZpfUJDbVv3vz/rs1sygeLkfI20gHbfKLI1lkOfOijwaW6E3XAaug0b+qZGHrc5u3QK77QIdk9KAnD6uqgj6moQAjeQTAD0JQ6LLRzz2jqxMia1iH+qcwEpEEjJXlqHz1dGNF0xG8VB0ULcd7J4ns2ZUmOv3kcDjBlYxceLJlWLIEwu/1YHS0hEAHAaug0b+qZGHrc5u3QK77QIdk9KAnD6uqgj6moQAjeQQmDh32/agx4KKTn9l82+jEOa7Z2KR0cRlFlUNaqa1YWOcBq6DRv6pkYetzm7dArvtAh2T0oCcPq6qCPqahACN5BBAGfr6s6zmdqeYic6ou0VelGL3tim3QOGG9eYHCkOizBLV1oJ59N9auAkw+tBX8lg5Vc4Z+t52vzkYnRIbSnBgAZLSFAAew4PtA9rfBcslNsnSi7IR3Ix9Sbu3Wzd9zScUiAGaX0gmtb8NOrnkeuRPgBgRZ5pl+W+/VnrXRtmf8gPTa167yQZ4nBRMoOfaCY3BkGXAXkmgkOsU+k0mYZ2WCpX9nAIzYCbDsG5VN6uQRXx9p8HD1RSsxE/mqWqiwqU17olfGMB",
	},
};

/** An app's key doc: a plain Automerge doc holding the key's bytes. */
type KeyDoc = { publishedKey: string };

type Stored = { keyDoc?: AutomergeUrl; key?: string };

export type App = {
	name: string;
	keyDoc?: AutomergeUrl;
	/** Whether this machine has the app's key. */
	imported: boolean;
	/** The app's Anyone group (base64), once its key is here. */
	anyone?: string;
	/** The Anyone groups (base64) of keys the app has rotated away from. */
	retired: string[];
	builtIn: boolean;
};

const appsFile = () => path.join(os.homedir(), ".pushwork", "apps.json");

async function readStored(): Promise<Record<string, Stored>> {
	try {
		return JSON.parse(await fs.readFile(appsFile(), "utf8"));
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw e;
	}
}

async function writeStored(apps: Record<string, Stored>): Promise<void> {
	const file = appsFile();
	await fs.mkdir(path.dirname(file), { recursive: true });
	const sorted = Object.fromEntries(Object.entries(apps).sort(([a], [b]) => a.localeCompare(b)));
	// a published key is meant to be handed out, but it is still a key: keep the file the user's
	await fs.writeFile(file, JSON.stringify(sorted, null, 2) + "\n", { mode: 0o600 });
}

const keyOf = (b64: string) => PublishedKey.fromBytes(new Uint8Array(Buffer.from(b64, "base64")));
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const keyFor = (name: string, stored: Record<string, Stored>) => stored[name]?.key ?? APPS[name]?.key;

export async function listApps(): Promise<App[]> {
	const stored = await readStored();
	const names = [...new Set([...Object.keys(APPS), ...Object.keys(stored)])].sort();
	return names.map(name => {
		const key = keyFor(name, stored);
		return {
			name,
			keyDoc: stored[name]?.keyDoc,
			imported: !!key,
			anyone: key ? b64(keyOf(key).resource.toBytes()) : undefined,
			retired: (APPS[name]?.retired ?? []).map(k => b64(keyOf(k).resource.toBytes())),
			builtIn: name in APPS,
		};
	});
}

async function fetchKey(keyDoc: AutomergeUrl, server: string, seed: Uint8Array): Promise<string> {
	const docs = await Docs.open({ storage: createMemoryStorage(), signer: signerFrom(seed), server });
	try {
		if (!docs.online) throw new Error(`could not connect to ${server}: ${docs.report().error}`);
		const doc = await docs.find<KeyDoc>(keyDoc);
		if (typeof doc.publishedKey !== "string") throw new Error(`${keyDoc} isn't an app's key doc`);
		keyOf(doc.publishedKey); // throws if it isn't a key
		return doc.publishedKey;
	} finally {
		await docs.close();
	}
}

/** Fetch `name`'s key from its key doc and keep it; for an app pushwork ships, it replaces the shipped key. */
export async function addApp(name: string, server: string, seed: Uint8Array, url: string): Promise<App> {
	if (!/^[\w.-]+$/.test(name)) throw new Error(`app names are letters, digits, '.', '_' and '-': ${name}`);
	if (!isValidAutomergeUrl(url)) throw new Error(`invalid automerge URL: ${url}`);
	const key = await fetchKey(url, server, seed);
	const stored = await readStored();
	stored[name] = { keyDoc: url, key };
	await writeStored(stored);
	return (await listApps()).find(a => a.name === name)!;
}

export async function removeApp(name: string): Promise<void> {
	const stored = await readStored();
	if (!(name in stored)) {
		throw new Error(name in APPS ? `${name}'s key ships with pushwork, and stays` : `no app named ${name} on this machine`);
	}
	delete stored[name];
	await writeStored(stored);
}

/**
 * Make an app: an Anyone group owned by this machine's identity, and its key published in a
 * new key doc on `server`. Keep this identity: only it can withdraw the key. No server is
 * given anything on Anyone: holders send its ops to theirs (see `access` in keyhive.ts).
 *
 * A read key (`publish`) lets holders read only as its reader, whom nobody can act as. An
 * edit key (`issuePublishedKey` at Edit) gives every holder Edit, acting as the key's identity.
 */
export async function createApp(
	name: string,
	server: string,
	hive: Hive,
	seed: Uint8Array,
	{ edit = false }: { edit?: boolean } = {},
): Promise<App> {
	if (!/^[\w.-]+$/.test(name)) throw new Error(`app names are letters, digits, '.', '_' and '-': ${name}`);
	if ((await readStored())[name]?.key || name in APPS) throw new Error(`there is already an app named ${name}`);
	const key = await hive.run(async () => {
		const membered = MemberedId.group(await hive.keyhive.generateGroup([]));
		const published = edit
			? await hive.keyhive.issuePublishedKey(membered, Power.edit())
			: await hive.keyhive.publish(membered);
		return b64(published.toBytes());
	});
	const docs = await Docs.open({ storage: createMemoryStorage(), signer: signerFrom(seed), server, keyhive: hive.access });
	let keyDoc: AutomergeUrl;
	try {
		if (!docs.online) throw new Error(`could not connect to ${server}: ${docs.report().error}`);
		keyDoc = await docs.create<KeyDoc>({ publishedKey: key });
		const report = await docs.sync();
		if (report.unsynced.length) throw new Error(`the key doc didn't reach ${server}; try again`);
	} finally {
		await docs.close();
	}
	const stored = await readStored();
	stored[name] = { keyDoc, key };
	await writeStored(stored);
	await importAppKeys(hive);
	return (await listApps()).find(a => a.name === name)!;
}

/** Import every app key, shipped or stored, into `hive`, as each open must. */
export async function importAppKeys(hive: Hive): Promise<void> {
	const stored = await readStored();
	for (const name of new Set([...Object.keys(APPS), ...Object.keys(stored)])) {
		const key = keyFor(name, stored);
		if (!key) continue;
		const published = keyOf(key);
		await hive
			.run(() => hive.keyhive.importPublishedKey(published))
			.then(() => hive.apps.push(published.resource))
			.catch(e => debug("importing %s's key: %s", name, e instanceof Error ? e.message : e));
	}
}

/** `name`'s Anyone group, from its stored key. */
export async function appAnyone(name: string): Promise<Identifier> {
	const key = keyFor(name, await readStored());
	if (!key) throw new Error(`no app named ${name}; see \`pushwork keyhive apps ls\``);
	return keyOf(key).resource;
}

/** The Anyone groups of the keys pushwork used to ship for `name`. */
export const retiredAnyones = (name: string): Identifier[] => (APPS[name]?.retired ?? []).map(k => keyOf(k).resource);
