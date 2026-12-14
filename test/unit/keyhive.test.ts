import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { contactCardUrl, fetchServerCard, openHive } from "../../src/keyhive";
import { startServer } from "../server";

const seed = () => crypto.getRandomValues(new Uint8Array(32));
const tmpFile = async () => path.join(await fs.mkdtemp(path.join(os.tmpdir(), "pushwork-hive-")), "archive");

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
});
