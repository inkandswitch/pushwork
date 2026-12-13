import * as A from "@automerge/automerge";
import { Subduction, createMemorySigner, createMemoryStorage, setSubductionLogLevel } from "@automerge/automerge-subduction";
import * as os from "os";
import { inject } from "vitest";
import { openWebSocket } from "../../src/transport";
import { newDocumentId, toSedimentreeId } from "../../src/url";

const connect = async (node: Subduction, url: string) =>
	node.connectTransport(await openWebSocket(url), { serviceName: new URL(url).host });

describe("test server", () => {
	setSubductionLogLevel("error");

	it("isolates HOME", () => {
		expect(os.homedir()).toContain("pushwork-test-home-");
	});

	it("relays a doc between two clients", async () => {
		const url = inject("server");
		const a = new Subduction({ signer: createMemorySigner(), storage: createMemoryStorage() });
		const b = new Subduction({ signer: createMemorySigner(), storage: createMemoryStorage() });
		const peerA = await connect(a, url);
		const peerB = await connect(b, url);

		const sid = toSedimentreeId(newDocumentId());
		const doc = A.from({ hello: "world" });
		const [meta] = A.getFragmentMetadata(doc, 0);
		const [bytes] = A.bundleFragmentMetadata(doc, [meta]);
		await a.storeBatch(sid, { commits: [{ head: meta.head, parents: [], blob: bytes }] });

		const push = await a.syncWithPeer(peerA, sid, { timeoutMilliseconds: 3000 });
		expect(push.success).toBe(true);
		expect(push.stats.totalSent).toBeGreaterThan(0);

		const pull = await b.syncWithPeer(peerB, sid, { timeoutMilliseconds: 3000 });
		expect(pull.success).toBe(true);
		expect(pull.stats.totalReceived).toBeGreaterThan(0);
		const [blob] = await b.getBlobs(sid);
		expect(A.loadIncremental(A.init<{ hello: string }>(), blob).hello).toBe("world");

		for (const node of [a, b]) {
			await node.disconnectAll();
			await node.close();
			node.free();
		}
	});
});
