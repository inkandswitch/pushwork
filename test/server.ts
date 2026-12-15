import * as http from "http";
import * as net from "net";
import { WebSocketServer, type WebSocket } from "ws";
import {
	Subduction,
	createMemorySigner,
	createMemoryStorage,
	setSubductionLogLevel,
	type Policy,
	type Transport,
} from "@automerge/automerge-subduction";
import { inMemoryHive, type Hive } from "../src/keyhive";

function transport(ws: WebSocket, stalled: () => boolean): Transport {
	const queue: Uint8Array[] = [];
	const waiters: { resolve(b: Uint8Array): void; reject(e: Error): void }[] = [];
	const onClose: (() => void)[] = [];
	let closed = false;
	ws.on("message", (data: Buffer) => {
		if (stalled()) return;
		const bytes = new Uint8Array(data);
		const waiter = waiters.shift();
		if (waiter) waiter.resolve(bytes);
		else queue.push(bytes);
	});
	ws.on("close", () => {
		closed = true;
		for (const w of waiters.splice(0)) w.reject(new Error("closed"));
		for (const f of onClose) f();
	});
	return {
		sendBytes: async bytes => {
			if (!stalled()) ws.send(bytes);
		},
		recvBytes: () => {
			if (queue.length) return Promise.resolve(queue.shift()!);
			if (closed) return Promise.reject(new Error("closed"));
			return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
		},
		disconnect: async () => ws.close(),
		onDisconnect: f => onClose.push(f),
	};
}

// A Subduction sync server on an ephemeral port, backed by memory. After stall() it
// keeps its connections open but never answers. With `keyhive`, it runs a keyhive of its
// own (the relay members grant to) and serves its card at /keyhive/contact-card, as real
// subduction servers do.
export async function startServer(
	policy?: Policy,
	{ keyhive = false }: { keyhive?: boolean } = {},
): Promise<{ url: string; node: Subduction; hive?: Hive; stall(): void; close(): Promise<void> }> {
	setSubductionLogLevel("error");
	const seed = crypto.getRandomValues(new Uint8Array(32));
	const hive = keyhive ? await inMemoryHive(seed) : undefined;
	const node = new Subduction({ signer: createMemorySigner(seed), storage: createMemoryStorage(), policy, keyhive: hive?.access });
	const server = http.createServer((req, res) => {
		if (!hive || req.url !== "/keyhive/contact-card") {
			res.writeHead(404).end();
			return;
		}
		hive
			.run(async () => (await hive.keyhive.contactCard()).toBytes())
			.then(card => res.writeHead(200, { "content-type": "application/octet-stream" }).end(Buffer.from(card)))
			.catch(() => res.writeHead(500).end());
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	const wss = new WebSocketServer({ server });
	const { port } = server.address() as net.AddressInfo;
	// The service name must equal the client's URL.host or the handshake fails.
	const host = `127.0.0.1:${port}`;
	let stalled = false;
	wss.on("connection", ws => {
		ws.binaryType = "nodebuffer";
		node.acceptTransport(transport(ws, () => stalled), { serviceName: host }).catch(() => ws.terminate());
	});
	return {
		url: `ws://${host}`,
		node,
		hive,
		stall: () => {
			stalled = true;
		},
		async close() {
			for (const ws of wss.clients) ws.terminate();
			await new Promise(resolve => wss.close(resolve));
			await new Promise(resolve => server.close(resolve));
			await node.close();
			node.free();
		},
	};
}

// Accepts TCP connections and never answers; counts how many it got.
export async function startSilentServer(): Promise<{ url: string; connections(): number; close(): Promise<void> }> {
	const sockets = new Set<net.Socket>();
	let count = 0;
	const server = net.createServer(socket => {
		count++;
		sockets.add(socket);
		// Windows resets the connection when the client process exits
		socket.on("error", () => {});
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as net.AddressInfo;
	return {
		url: `ws://127.0.0.1:${port}`,
		connections: () => count,
		async close() {
			for (const socket of sockets) socket.destroy();
			await new Promise(resolve => server.close(resolve));
		},
	};
}
