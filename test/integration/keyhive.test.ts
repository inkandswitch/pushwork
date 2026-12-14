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
	let laptop: NodeJS.ProcessEnv;

	beforeEach(async () => {
		work = tmp.dirSync({ unsafeCleanup: true }).name;
		for (const who of ["alice", "bob", "laptop"]) await fs.mkdir(path.join(work, who, "home"), { recursive: true });
		alice = homeEnv(path.join(work, "alice", "home"));
		bob = homeEnv(path.join(work, "bob", "home"));
		laptop = homeEnv(path.join(work, "laptop", "home"));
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

	// what `pushwork keyhive` prints on its own line: the card
	const cardOf = async (env: NodeJS.ProcessEnv) => (await pushwork(["--quiet", "keyhive"], work, env)).stdout.trim();

	it("gives a contact read, then edit", async () => {
		const { dir, url } = await aliceRepo({ "notes.md": "from alice" });
		await pushwork(["keyhive", "contacts", "add", "bob", await cardOf(bob)], work, alice);
		await pushwork(["keyhive", "access", "bob", "read"], dir, alice);

		const access = (await pushwork(["keyhive", "access"], dir, alice)).stdout;
		expect(access).toMatch(/^admin\tyou/m);
		expect(access).toMatch(/^read\tbob\t/m);
		expect(access).toMatch(/^relay\tserver/m);

		const copy = path.join(work, "bob", "repo");
		await pushwork(["clone", "--sync-server", server.url, url, copy], work, bob);
		expect(await userFiles(copy)).toEqual(await userFiles(dir));

		// a reader can't push an edit
		await fs.writeFile(path.join(copy, "notes.md"), "from bob");
		const refused = await pushworkExit(["sync"], copy, bob);
		expect(refused.code).not.toBe(0);
		expect(refused.stderr + refused.stdout).toMatch(/read-only repo/);

		await pushwork(["keyhive", "access", "bob", "edit"], dir, alice);
		await pushwork(["sync"], copy, bob);
		await pushwork(["sync"], dir, alice);
		expect(await readText(path.join(dir, "notes.md"))).toBe("from bob");
	});

	it("needs the server to make one", async () => {
		const dir = path.join(work, "alice", "offline");
		await fs.mkdir(dir, { recursive: true });
		const r = await pushworkExit(["init", "--keyhive", "--offline"], dir, alice);
		expect(r.code).not.toBe(0);
		expect(r.stderr + r.stdout).toMatch(/--keyhive needs the sync server/);
	});

	it("revokes read, and gives it back", async () => {
		const { dir, url } = await aliceRepo({ "notes.md": "v1" });
		await pushwork(["keyhive", "contacts", "add", "bob", await cardOf(bob)], work, alice);
		await pushwork(["keyhive", "access", "bob", "read"], dir, alice);
		const copy = path.join(work, "bob", "repo");
		await pushwork(["clone", "--sync-server", server.url, url, copy], work, bob);
		expect(await readText(path.join(copy, "notes.md"))).toBe("v1");

		// revoked: what Alice writes next doesn't reach Bob
		await pushwork(["keyhive", "access", "bob", "none"], dir, alice);
		expect((await pushwork(["keyhive", "access"], dir, alice)).stdout).not.toMatch(/\tbob\t/);
		await fs.writeFile(path.join(dir, "notes.md"), "v2, after the revocation");
		await pushwork(["sync"], dir, alice);
		const cut = await pushworkExit(["sync"], copy, bob);
		expect(cut.code).not.toBe(0);
		expect(cut.stderr + cut.stdout).toMatch(/no longer have access/);
		expect(await readText(path.join(copy, "notes.md"))).toBe("v1");

		// given back: Bob catches up, including what was written while he was out
		await pushwork(["keyhive", "access", "bob", "read"], dir, alice);
		await pushwork(["sync"], copy, bob);
		expect(await readText(path.join(copy, "notes.md"))).toBe("v2, after the revocation");
	});

	it("leaves a reader's clean sync of a repo with artifacts synced", async () => {
		const { dir, url } = await aliceRepo({ "notes.md": "notes" });
		await fs.mkdir(path.join(dir, "dist"));
		await fs.writeFile(path.join(dir, "dist", "app.js"), "built");
		await pushwork(["sync"], dir, alice);
		await pushwork(["keyhive", "contacts", "add", "bob", await cardOf(bob)], work, alice);
		// granting touches every doc, so the artifact's heads move past the root's pin
		await pushwork(["keyhive", "access", "bob", "read"], dir, alice);
		const copy = path.join(work, "bob", "repo");
		// a reader can't write the root, so its sync must leave the root as the clone found it
		const rootHeads = (stdout: string) => /^root\t\S+\t(.*)$/m.exec(stdout)?.[1];
		const cloned = rootHeads((await pushwork(["--porcelain", "clone", "--sync-server", server.url, url, copy], work, bob)).stdout);
		expect(cloned).toBeTruthy();
		const sync = await pushwork(["--porcelain", "sync"], copy, bob);
		expect(sync.stdout).toContain("sync\tsynced");
		expect(rootHeads(sync.stdout)).toBe(cloned);
	});

	it("takes edit away, and gives it back", async () => {
		const { dir, url } = await aliceRepo({ "notes.md": "from alice" });
		await pushwork(["keyhive", "contacts", "add", "bob", await cardOf(bob)], work, alice);
		await pushwork(["keyhive", "access", "bob", "edit"], dir, alice);
		const copy = path.join(work, "bob", "repo");
		await pushwork(["clone", "--sync-server", server.url, url, copy], work, bob);
		await fs.writeFile(path.join(copy, "notes.md"), "bob's first edit");
		await pushwork(["sync"], copy, bob);
		await pushwork(["sync"], dir, alice);
		expect(await readText(path.join(dir, "notes.md"))).toBe("bob's first edit");

		await pushwork(["keyhive", "access", "bob", "read"], dir, alice);
		await fs.writeFile(path.join(copy, "notes.md"), "bob's second edit");
		const refused = await pushworkExit(["sync"], copy, bob);
		expect(refused.stderr + refused.stdout).toMatch(/read-only repo/);
		await pushwork(["sync"], dir, alice);
		expect(await readText(path.join(dir, "notes.md"))).toBe("bob's first edit");

		await pushwork(["keyhive", "access", "bob", "edit"], dir, alice);
		await pushwork(["sync"], copy, bob);
		await pushwork(["sync"], dir, alice);
		expect(await readText(path.join(dir, "notes.md"))).toBe("bob's second edit");
	});

	it("lets a second device, with its own key, run the repo", async () => {
		const { dir, url } = await aliceRepo({ "notes.md": "from the desktop" });
		await pushwork(["keyhive", "contacts", "add", "laptop", await cardOf(laptop)], work, alice);
		await pushwork(["keyhive", "access", "laptop", "admin"], dir, alice);

		const onLaptop = path.join(work, "laptop", "repo");
		await pushwork(["clone", "--sync-server", server.url, url, onLaptop], work, laptop);
		await fs.writeFile(path.join(onLaptop, "notes.md"), "from the laptop");
		await pushwork(["sync"], onLaptop, laptop);
		await pushwork(["sync"], dir, alice);
		expect(await readText(path.join(dir, "notes.md"))).toBe("from the laptop");

		// as admin, the laptop gives someone else access
		await pushwork(["keyhive", "contacts", "add", "bob", await cardOf(bob)], work, laptop);
		await pushwork(["keyhive", "access", "bob", "read"], onLaptop, laptop);
		const copy = path.join(work, "bob", "repo");
		await pushwork(["clone", "--sync-server", server.url, url, copy], work, bob);
		expect(await readText(path.join(copy, "notes.md"))).toBe("from the laptop");
	});

	it("reads its status offline", async () => {
		const { dir } = await aliceRepo();
		await fs.writeFile(path.join(dir, "hello.txt"), "changed");
		const status = await pushwork(["--porcelain", "status"], dir, alice);
		expect(status.stdout).toMatch(/modified.*hello\.txt/);
	});
});
