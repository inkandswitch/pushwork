// Keyhive contact cards by name, in ~/.pushwork/contacts.json, shared by every repo on the
// machine. A card is the base64 that `pushwork keyhive` prints.

import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { cardId, parseCard } from "./protected";

const contactsFile = () => path.join(os.homedir(), ".pushwork", "contacts.json");

export type Contact = { name: string; id: string; card: string };

async function readContacts(): Promise<Record<string, string>> {
	try {
		return JSON.parse(await fs.readFile(contactsFile(), "utf8"));
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw e;
	}
}

async function writeContacts(contacts: Record<string, string>): Promise<void> {
	const file = contactsFile();
	await fs.mkdir(path.dirname(file), { recursive: true });
	const sorted = Object.fromEntries(Object.entries(contacts).sort(([a], [b]) => a.localeCompare(b)));
	await fs.writeFile(file, JSON.stringify(sorted, null, 2) + "\n");
}

/** A card from its base64, a file holding it, or an http(s) url serving it. */
export async function readCard(source: string): Promise<string> {
	// a card itself first: base64 has '/', so it can look like a path
	if (isCard(source)) return source.trim();
	const text = /^https?:\/\//.test(source)
		? await fetchText(source)
		: await fs.readFile(source, "utf8").catch(() => source);
	const card = text.trim();
	try {
		parseCard(card);
	} catch {
		throw new Error(`${source.length > 80 ? source.slice(0, 77) + "…" : source} is not a keyhive contact card`);
	}
	return card;
}

function isCard(text: string): boolean {
	try {
		parseCard(text);
		return true;
	} catch {
		return false;
	}
}

async function fetchText(url: string): Promise<string> {
	const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
	if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
	const bytes = new Uint8Array(await res.arrayBuffer());
	// a server may serve the card's raw bytes rather than its base64
	const text = new TextDecoder().decode(bytes);
	return /^[A-Za-z0-9+/=\s]+$/.test(text) ? text : Buffer.from(bytes).toString("base64");
}

/** Save a contact card under `name`, replacing any card it had. */
export async function addContact(name: string, source: string): Promise<Contact> {
	if (!/^[\w.-]+$/.test(name)) throw new Error(`contact names are letters, digits, '.', '_' and '-': ${name}`);
	const card = await readCard(source);
	const contacts = await readContacts();
	contacts[name] = card;
	await writeContacts(contacts);
	return { name, id: cardId(card), card };
}

export async function listContacts(): Promise<Contact[]> {
	return Object.entries(await readContacts())
		.map(([name, card]) => ({ name, id: cardId(card), card }))
		.sort((a, b) => a.name.localeCompare(b.name));
}

export async function removeContact(name: string): Promise<void> {
	const contacts = await readContacts();
	if (!(name in contacts)) throw new Error(`no contact named ${name}`);
	delete contacts[name];
	await writeContacts(contacts);
}

export async function contactCard(name: string): Promise<string> {
	const card = (await readContacts())[name];
	if (!card) throw new Error(`no contact named ${name}; add one with \`pushwork keyhive contacts add ${name} <card>\``);
	return card;
}
