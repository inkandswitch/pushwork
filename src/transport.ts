import type { Transport } from "@automerge/automerge-subduction";

/**
 * A Subduction transport over Node's built-in WebSocket.
 *
 * automerge-subduction 0.23's own client (`connectDiscover`) closes the socket after
 * a sync round that sends a few dozen commits or more, so every later round fails.
 * Handing Subduction a transport of our own avoids that.
 */
export async function openWebSocket(url: string, signal?: AbortSignal): Promise<Transport> {
	const ws = new WebSocket(url);
	ws.binaryType = "arraybuffer";
	const queue: Uint8Array[] = [];
	const waiters: { resolve(bytes: Uint8Array): void; reject(e: Error): void }[] = [];
	const onClose: (() => void)[] = [];
	let closed = false;

	await new Promise<void>((resolve, reject) => {
		const abort = () => {
			ws.close();
			reject(signal?.reason ?? new Error(`could not connect to ${url}`));
		};
		signal?.addEventListener("abort", abort, { once: true });
		ws.addEventListener("open", () => {
			signal?.removeEventListener("abort", abort);
			resolve();
		}, { once: true });
		ws.addEventListener("error", () => reject(new Error(`could not connect to ${url}`)), { once: true });
	});

	ws.addEventListener("message", event => {
		const bytes = new Uint8Array(event.data as ArrayBuffer);
		const waiter = waiters.shift();
		if (waiter) waiter.resolve(bytes);
		else queue.push(bytes);
	});
	ws.addEventListener("close", () => {
		closed = true;
		for (const w of waiters.splice(0)) w.reject(new Error("connection closed"));
		for (const f of onClose.splice(0)) f();
	});

	return {
		sendBytes: async bytes => {
			if (closed) throw new Error("connection closed");
			ws.send(bytes);
		},
		recvBytes: () => {
			const next = queue.shift();
			if (next) return Promise.resolve(next);
			if (closed) return Promise.reject(new Error("connection closed"));
			return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
		},
		disconnect: async () => ws.close(),
		onDisconnect: callback => {
			if (closed) callback();
			else onClose.push(callback);
		},
	};
}
