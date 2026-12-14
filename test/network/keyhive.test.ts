// Keyhive repos against a real server (`--mode network`): PUSHWORK_TEST_SERVER if set, else
// pushwork's default. Skipped when the server doesn't serve a keyhive contact card.
import * as fs from "fs/promises";
import * as path from "path";
import * as tmp from "tmp";
import { pushwork, pushworkExit, readText, userFiles } from "../cli";
import { homeEnv } from "../home";
import { contactCardUrl } from "../../src/keyhive";
import { DEFAULT_SERVER } from "../../src/pushwork";

tmp.setGracefulCleanup();

const server = process.env.PUSHWORK_TEST_SERVER ?? DEFAULT_SERVER;
const runsKeyhive = fetch(contactCardUrl(server), { signal: AbortSignal.timeout(10_000) }).then(
	r => r.ok,
	() => false,
);

describe(`keyhive on ${server}`, () => {
	let work: string;
	const env: Record<string, NodeJS.ProcessEnv> = {};

	beforeEach(async ctx => {
		if (!(await runsKeyhive)) ctx.skip(`${server} serves no keyhive contact card`);
		work = tmp.dirSync({ unsafeCleanup: true }).name;
		for (const who of ["alice", "bob", "carol", "laptop"]) {
			await fs.mkdir(path.join(work, who), { recursive: true });
			env[who] = homeEnv(path.join(work, who));
		}
	});

	const at = (who: string, ...p: string[]) => path.join(work, who, ...p);
	const cardOf = async (who: string) => (await pushwork(["--quiet", "keyhive"], work, env[who])).stdout.trim();

	async function aliceRepo(file: string, text: string, extra: string[] = []) {
		const dir = at("alice", "repo");
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(path.join(dir, file), text);
		const init = await pushwork(["--porcelain", "init", "--keyhive", "--sync-server", server, ...extra], dir, env.alice);
		expect(init.stdout).toContain("sync\tsynced");
		return { dir, url: (await pushwork(["url"], dir, env.alice)).stdout.trim() };
	}

	it("creates, pushes and clones; shares, revokes and shares again", async () => {
		const { dir, url } = await aliceRepo("notes.md", "v1");

		// the owner, on a second checkout
		const copy = at("alice", "copy");
		await pushwork(["clone", "--sync-server", server, url, copy], work, env.alice);
		expect(await userFiles(copy)).toEqual(await userFiles(dir));

		// a stranger
		const denied = await pushworkExit(["clone", "--sync-server", server, url, at("bob", "repo")], work, env.bob);
		expect(denied.stderr + denied.stdout).toMatch(/you don't have access/);

		// a reader: clones, can't push
		await pushwork(["keyhive", "contacts", "add", "bob", await cardOf("bob")], work, env.alice);
		await pushwork(["keyhive", "access", "bob", "read"], dir, env.alice);
		const bob = at("bob", "repo");
		await pushwork(["clone", "--sync-server", server, url, bob], work, env.bob);
		expect(await readText(path.join(bob, "notes.md"))).toBe("v1");
		await fs.writeFile(path.join(bob, "notes.md"), "bob tries");
		const refused = await pushworkExit(["sync"], bob, env.bob);
		expect(refused.stderr + refused.stdout).toMatch(/read-only repo/);
		await pushwork(["cut"], bob, env.bob);

		// revoked: nothing new reaches him
		await pushwork(["keyhive", "access", "bob", "none"], dir, env.alice);
		await fs.writeFile(path.join(dir, "notes.md"), "v2");
		await pushwork(["sync"], dir, env.alice);
		const cut = await pushworkExit(["sync"], bob, env.bob);
		expect(cut.stderr + cut.stdout).toMatch(/no longer have access/);
		expect(await readText(path.join(bob, "notes.md"))).toBe("v1");

		// given edit: catches up, and writes
		await pushwork(["keyhive", "access", "bob", "edit"], dir, env.alice);
		await pushwork(["sync"], bob, env.bob);
		expect(await readText(path.join(bob, "notes.md"))).toBe("v2");
		await fs.writeFile(path.join(bob, "notes.md"), "v3, from bob");
		await pushwork(["sync"], bob, env.bob);
		await pushwork(["sync"], dir, env.alice);
		expect(await readText(path.join(dir, "notes.md"))).toBe("v3, from bob");
	}, 300_000);

	it("takes edit away, and gives it back", async () => {
		const { dir, url } = await aliceRepo("notes.md", "from alice");
		await pushwork(["keyhive", "contacts", "add", "bob", await cardOf("bob")], work, env.alice);
		await pushwork(["keyhive", "access", "bob", "edit"], dir, env.alice);
		const bob = at("bob", "repo");
		await pushwork(["clone", "--sync-server", server, url, bob], work, env.bob);
		await fs.writeFile(path.join(bob, "notes.md"), "bob's first edit");
		await pushwork(["sync"], bob, env.bob);
		await pushwork(["sync"], dir, env.alice);
		expect(await readText(path.join(dir, "notes.md"))).toBe("bob's first edit");

		await pushwork(["keyhive", "access", "bob", "read"], dir, env.alice);
		await fs.writeFile(path.join(bob, "notes.md"), "bob's second edit");
		const refused = await pushworkExit(["sync"], bob, env.bob);
		expect(refused.stderr + refused.stdout).toMatch(/read-only repo/);

		await pushwork(["keyhive", "access", "bob", "edit"], dir, env.alice);
		await pushwork(["sync"], bob, env.bob);
		await pushwork(["sync"], dir, env.alice);
		expect(await readText(path.join(dir, "notes.md"))).toBe("bob's second edit");
	}, 300_000);

	it("lets a second device, with its own key, run the repo", async () => {
		const { dir, url } = await aliceRepo("notes.md", "from the desktop");
		await pushwork(["keyhive", "contacts", "add", "laptop", await cardOf("laptop")], work, env.alice);
		await pushwork(["keyhive", "access", "laptop", "admin"], dir, env.alice);

		const laptop = at("laptop", "repo");
		await pushwork(["clone", "--sync-server", server, url, laptop], work, env.laptop);
		await fs.writeFile(path.join(laptop, "notes.md"), "from the laptop");
		await pushwork(["sync"], laptop, env.laptop);
		await pushwork(["sync"], dir, env.alice);
		expect(await readText(path.join(dir, "notes.md"))).toBe("from the laptop");

		// as admin, the laptop gives someone else access
		await pushwork(["keyhive", "contacts", "add", "bob", await cardOf("bob")], work, env.laptop);
		await pushwork(["keyhive", "access", "bob", "read"], laptop, env.laptop);
		const bob = at("bob", "repo");
		await pushwork(["clone", "--sync-server", server, url, bob], work, env.bob);
		expect(await readText(path.join(bob, "notes.md"))).toBe("from the laptop");
	}, 300_000);

	// Carol makes an app (a read key, or an edit key); Alice and Bob add it
	async function netApp(edit = false) {
		const name = edit ? "netapp-edit" : "netapp";
		const made = await pushwork(
			["--porcelain", "keyhive", "apps", "create", name, "--sync-server", server, ...(edit ? ["--edit"] : [])],
			work,
			env.carol,
		);
		const keyDoc = /^ok\tKEY DOC\t(\S+)$/m.exec(made.stdout)?.[1];
		expect(keyDoc).toMatch(/^automerge:/);
		for (const who of ["alice", "bob"]) {
			await pushwork(["keyhive", "apps", "add", name, keyDoc!, "--sync-server", server], work, env[who]);
		}
		return name;
	}

	it("opens a repo to an app's key holders", async () => {
		const app = await netApp();
		const { url } = await aliceRepo("readme.md", "for netapp's key holders", ["--public-access", "read", "--public-app", app]);
		const bob = at("bob", "repo");
		await pushwork(["clone", "--sync-server", server, url, bob], work, env.bob);
		expect(await readText(path.join(bob, "readme.md"))).toBe("for netapp's key holders");
		await fs.writeFile(path.join(bob, "readme.md"), "bob tries");
		const refused = await pushworkExit(["sync"], bob, env.bob);
		expect(refused.stderr + refused.stdout).toMatch(/read-only repo/);
	}, 180_000);

	it("opens a repo to Patchwork's key holders, with the key pushwork ships", async () => {
		const { url } = await aliceRepo("readme.md", "for anyone with patchwork", ["--public-access", "read"]);
		const bob = at("bob", "repo");
		await pushwork(["clone", "--sync-server", server, url, bob], work, env.bob);
		expect(await readText(path.join(bob, "readme.md"))).toBe("for anyone with patchwork");
	}, 180_000);

	it("makes an existing repo public, history and all", async () => {
		const app = await netApp();
		const { dir, url } = await aliceRepo("old.txt", "written before it was public");
		await pushwork(["keyhive", "public", "read", "--app", app], dir, env.alice);
		const bob = at("bob", "repo");
		await pushwork(["clone", "--sync-server", server, url, bob], work, env.bob);
		expect(await readText(path.join(bob, "old.txt"))).toBe("written before it was public");
	}, 180_000);

	it("lets an edit key's holders write", async () => {
		const app = await netApp(true);
		const { dir, url } = await aliceRepo("readme.md", "edit me", ["--public-access", "edit", "--public-app", app]);
		const bob = at("bob", "repo");
		await pushwork(["clone", "--sync-server", server, url, bob], work, env.bob);
		await fs.writeFile(path.join(bob, "readme.md"), "edited by a key holder");
		await fs.writeFile(path.join(bob, "new.md"), "added by a key holder");
		await pushwork(["sync"], bob, env.bob);
		await pushwork(["sync"], dir, env.alice);
		expect(await readText(path.join(dir, "readme.md"))).toBe("edited by a key holder");
		expect(await readText(path.join(dir, "new.md"))).toBe("added by a key holder");
	}, 240_000);

	it("gives a read key's holders no more than read, whatever the repo shares", async () => {
		const app = await netApp();
		const { url } = await aliceRepo("readme.md", "read only", ["--public-access", "edit", "--public-app", app]);
		const bob = at("bob", "repo");
		await pushwork(["clone", "--sync-server", server, url, bob], work, env.bob);
		await fs.writeFile(path.join(bob, "readme.md"), "bob tries");
		const refused = await pushworkExit(["sync"], bob, env.bob);
		expect(refused.stderr + refused.stdout).toMatch(/read-only repo/);
	}, 180_000);
});
