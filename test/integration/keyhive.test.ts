// Keyhive-protected repos through the built CLI, against a test server that runs keyhive.
import * as fs from "fs/promises";
import * as path from "path";
import * as tmp from "tmp";
import bs58check from "bs58check";
import { exists, pushwork, pushworkExit, readText, userFiles } from "../cli";
import { homeEnv } from "../home";
import { parseAutomergeUrl, toSedimentreeId } from "../../src/url";
import { startServer } from "../server";

tmp.setGracefulCleanup();

let server: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => {
	server = await startServer(undefined, { keyhive: true });
});
afterAll(() => server.close());

describe("keyhive repos", () => {
	let work: string;
	let alice: NodeJS.ProcessEnv;
	let bob: NodeJS.ProcessEnv;

	beforeEach(async () => {
		work = tmp.dirSync({ unsafeCleanup: true }).name;
		for (const who of ["alice", "bob"]) await fs.mkdir(path.join(work, who, "home"), { recursive: true });
		alice = homeEnv(path.join(work, "alice", "home"));
		bob = homeEnv(path.join(work, "bob", "home"));
	});

	async function aliceRepo(files: Record<string, string> = { "hello.txt": "hello" }) {
		const dir = path.join(work, "alice", "repo");
		await fs.mkdir(dir, { recursive: true });
		for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(dir, name), text);
		const init = await pushwork(["--porcelain", "init", "--keyhive", "--sync-server", server.url], dir, alice);
		const url = (await pushwork(["url"], dir, alice)).stdout.trim();
		return { dir, url, init: init.stdout };
	}

	it("makes a protected repo that syncs", async () => {
		const { dir, url, init } = await aliceRepo();
		expect(bs58check.decode(url.replace(/^automerge:/, "")).length).toBe(32);
		expect(init).toContain("sync\tsynced");

		await fs.writeFile(path.join(dir, "hello.txt"), "hello again");
		const sync = await pushwork(["--porcelain", "sync"], dir, alice);
		expect(sync.stdout).toContain("sync\tsynced");
	});

	it("leaves only ciphertext on the server", async () => {
		const secret = "a secret only alice can read";
		const before = new Set(await server.node.sedimentreeIds());
		const { url } = await aliceRepo({ "secret.txt": secret });
		const trees = (await server.node.sedimentreeIds()).filter(id => !before.has(id));
		// the root folder doc and the file's own doc
		expect(trees).toContain(toSedimentreeId(parseAutomergeUrl(url).documentId));
		expect(trees.length).toBeGreaterThanOrEqual(2);
		for (const id of trees) {
			for (const blob of await server.node.getBlobs(id)) {
				expect(new TextDecoder().decode(blob.subarray(0, 3))).toBe("KHE");
				expect(Buffer.from(blob).includes(secret)).toBe(false);
				expect(Buffer.from(blob).includes("secret.txt")).toBe(false);
			}
		}
	});

	it("clones a repo its owner can read", async () => {
		const { dir, url } = await aliceRepo({ "a.txt": "a", "b.md": "# b" });
		const copy = path.join(work, "alice", "copy");
		await pushwork(["clone", "--sync-server", server.url, url, copy], work, alice);
		expect(await userFiles(copy)).toEqual(await userFiles(dir));

		// and an edit in the copy reaches the original
		await fs.writeFile(path.join(copy, "a.txt"), "from the copy");
		await pushwork(["sync"], copy, alice);
		await pushwork(["sync"], dir, alice);
		expect(await readText(path.join(dir, "a.txt"))).toBe("from the copy");
	});

	it("refuses a clone to someone without access", async () => {
		const { url } = await aliceRepo();
		const target = path.join(work, "bob", "repo");
		const r = await pushworkExit(["clone", "--sync-server", server.url, url, target], work, bob);
		expect(r.code).not.toBe(0);
		expect(r.stderr + r.stdout).toMatch(/you don't have access|can't read/);
		expect(await exists(path.join(target, ".pushwork"))).toBe(false);
	});

	it("needs the server to make one", async () => {
		const dir = path.join(work, "alice", "offline");
		await fs.mkdir(dir, { recursive: true });
		const r = await pushworkExit(["init", "--keyhive", "--offline"], dir, alice);
		expect(r.code).not.toBe(0);
		expect(r.stderr + r.stdout).toMatch(/--keyhive needs the sync server/);
	});

	it("reads its status offline", async () => {
		const { dir } = await aliceRepo();
		await fs.writeFile(path.join(dir, "hello.txt"), "changed");
		const status = await pushwork(["--porcelain", "status"], dir, alice);
		expect(status.stdout).toMatch(/modified.*hello\.txt/);
	});
});
