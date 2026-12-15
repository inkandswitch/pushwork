import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { createMemorySigner, createMemoryStorage } from "@automerge/automerge-subduction";
import { ChangeId, MemberedId, Power } from "@keyhive/keyhive";
import { readCard } from "../../src/contacts";
import { Docs } from "../../src/docs";
import {
	contactCardUrl,
	fetchServerCard,
	inMemoryHive,
	openHive,
	receiveServerCard,
	type Hive,
} from "../../src/keyhive";
import { startServer } from "../server";

const seed = () => crypto.getRandomValues(new Uint8Array(32));
const tmpFile = async () => path.join(await fs.mkdtemp(path.join(os.tmpdir(), "pushwork-hive-")), "archive");

// a Docs on `server` whose Subduction signs as `hive`
async function docsFor(server: string, s: Uint8Array, hive: Hive) {
	return Docs.open({ storage: createMemoryStorage(), signer: createMemorySigner(s), server, keyhive: hive.access });
}

describe("contactCardUrl", () => {
	it("serves the card over http(s) on the sync server's host", () => {
		expect(contactCardUrl("wss://sync.example.com")).toBe("https://sync.example.com/keyhive/contact-card");
		expect(contactCardUrl("ws://127.0.0.1:8080/x?y=1")).toBe("http://127.0.0.1:8080/keyhive/contact-card");
	});
});

describe("openHive", () => {
	it("writes the archive back on close and reads it on open", async () => {
		const file = await tmpFile();
		const s = seed();
		const hive = await openHive(s, { file });
		const group = await hive.run(() => hive.keyhive.generateGroup([]));
		await hive.close();

		const again = await openHive(s, { file });
		expect(await again.run(() => again.keyhive.hasGroup(group))).toBe(true);
		expect(again.id).toEqual(hive.id);
		await again.close();
	});

	it("lets one writer at a time hold the archive", async () => {
		const file = await tmpFile();
		const s = seed();
		const first = await openHive(s, { file });
		await expect(openHive(s, { file })).rejects.toThrow(/in use by pushwork pid/);
		const reader = await openHive(s, { file, reader: true });
		await reader.close();
		await first.close();
		const second = await openHive(s, { file });
		await second.close();
	});

	it("takes over a lock left by a process that's gone, but not a live one's", async () => {
		const file = await tmpFile();
		const s = seed();
		await fs.writeFile(`${file}.lock`, "999999999");
		const hive = await openHive(s, { file });
		await hive.close();
		await fs.writeFile(`${file}.lock`, String(process.ppid));
		await expect(openHive(s, { file })).rejects.toThrow(new RegExp(`in use by pushwork pid ${process.ppid}`));
		await fs.rm(`${file}.lock`);
	});

	it("doesn't write the archive back as a reader", async () => {
		const file = await tmpFile();
		const reader = await openHive(seed(), { file, reader: true });
		await reader.close();
		await expect(fs.access(file)).rejects.toThrow();
	});
});

describe("readCard", () => {
	it("takes a card as itself, even one that looks like a path, or from a file", async () => {
		const hive = await inMemoryHive();
		let card = "";
		while (!card.includes("/")) card = Buffer.from((await hive.run(() => hive.keyhive.contactCard())).toBytes()).toString("base64");
		expect(await readCard(card)).toBe(card);
		const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "pushwork-card-")), "card.txt");
		await fs.writeFile(file, card + "\n");
		expect(await readCard(file)).toBe(card);
		await expect(readCard("not a card")).rejects.toThrow(/not a keyhive contact card/);
	});
});

describe("keyhive sync through a server", () => {
	it("fetches the server's contact card", async () => {
		const server = await startServer(undefined, { keyhive: true });
		try {
			const card = await fetchServerCard(server.url);
			expect(card.id.toBytes()).toEqual(server.hive!.id);
		} finally {
			await server.close();
		}
	});

	it("says a server without keyhive has no card", async () => {
		const server = await startServer();
		try {
			await expect(fetchServerCard(server.url)).rejects.toThrow(/no keyhive contact card/);
		} finally {
			await server.close();
		}
	});

	it("brings a grant to its grantee through the server", async () => {
		const server = await startServer(undefined, { keyhive: true });
		const [aliceSeed, bobSeed] = [seed(), seed()];
		const [alice, bob] = [await inMemoryHive(aliceSeed), await inMemoryHive(bobSeed)];
		try {
			const relay = await receiveServerCard(alice, await fetchServerCard(server.url));
			const bobCard = await bob.run(() => bob.keyhive.contactCard());
			const secret = new TextEncoder().encode("hello bob");
			const { doc, encrypted } = await alice.run(async () => {
				await alice.keyhive.receiveContactCard(bobCard);
				const doc = await alice.keyhive.generateDocument([], new ChangeId(new Uint8Array(32).fill(1)), []);
				await alice.keyhive.addMember(relay, MemberedId.document(doc), Power.relay());
				await alice.keyhive.addMember(bob.keyhive.id.toIdentifier(), MemberedId.document(doc), Power.read());
				const enc = await alice.keyhive.tryEncrypt(doc, new ChangeId(new Uint8Array(32).fill(2)), [], secret);
				return { doc, encrypted: enc.encryptedContent() };
			});

			const aliceDocs = await docsFor(server.url, aliceSeed, alice);
			const pushed = await aliceDocs.syncKeyhive();
			expect(pushed.ok).toBe(true);
			await aliceDocs.close();

			// Bob only ever talks to the server; opening pulls what it relays to him
			const bobDocs = await docsFor(server.url, bobSeed, bob);
			expect(await bob.run(() => bob.keyhive.hasDocument(doc))).toBe(true);
			expect(await bob.run(() => bob.keyhive.tryDecrypt(doc, encrypted))).toEqual(secret);
			expect((await bobDocs.syncKeyhive()).ingested).toBe(false);
			await bobDocs.close();
		} finally {
			await server.close();
		}
	});

	it("reports a server that doesn't run keyhive", async () => {
		const server = await startServer();
		const s = seed();
		try {
			const docs = await docsFor(server.url, s, await inMemoryHive(s));
			const r = await docs.syncKeyhive();
			expect(r.ok).toBe(false);
			await docs.close();
		} finally {
			await server.close();
		}
	}, 30_000);
});
