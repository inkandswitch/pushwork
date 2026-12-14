/**
 * The three-way merge sync uses instead of letting the CRDT merge two
 * snapshot-derived edits. Exhaustive over small finite cases rather than
 * sampled: every (base, ours, theirs) of up to three lines from a
 * three-line alphabet, and every placement of two disjoint edits.
 */
import { describe, it, expect } from "vitest";
import { decide, hasConflictMarkers, merge3, splitLines } from "../../src/merge.js";

const LINES = ["a\n", "b\n", "c\n"];
const ALL: string[] = [""];
for (let n = 1; n <= 3; n++) {
	let level = [""];
	for (let k = 0; k < n; k++) level = level.flatMap((s) => LINES.map((l) => s + l));
	ALL.push(...level);
}

describe("merge3", () => {
	it("the same change on both sides is taken once (the duplication bug)", () => {
		const base = "const answering = plugins.filter(isAnswering)\nreturn response\n";
		const changed = "const answering = answeringPlugins\nreturn accepted\n";
		expect(merge3(base, changed, changed)).toEqual({ text: changed, conflicts: 0 });
	});

	it("over every small case: one-sided and identical changes are clean and exact", () => {
		expect(ALL.length).toBe(40);
		for (const b of ALL) {
			for (const x of ALL) {
				expect(merge3(b, x, x)).toEqual({ text: x, conflicts: 0 });
				expect(merge3(b, x, b)).toEqual({ text: x, conflicts: 0 });
				expect(merge3(b, b, x)).toEqual({ text: x, conflicts: 0 });
			}
		}
	});

	it("over every small case: swapping the sides gives the same clean result or the same number of conflicts", () => {
		for (const b of ALL) {
			for (const o of ALL) {
				for (const t of ALL) {
					const oursFirst = merge3(b, o, t);
					const theirsFirst = merge3(b, t, o);
					expect(theirsFirst.conflicts).toBe(oursFirst.conflicts);
					if (oursFirst.conflicts === 0) expect(theirsFirst.text).toBe(oursFirst.text);
					else expect(hasConflictMarkers(oursFirst.text)).toBe(true);
				}
			}
		}
	});

	it("over every small case: a clean result holds only lines from the three inputs, never a marker", () => {
		for (const b of ALL) {
			for (const o of ALL) {
				for (const t of ALL) {
					const m = merge3(b, o, t);
					if (m.conflicts > 0) continue;
					const seen = new Set([...splitLines(b), ...splitLines(o), ...splitLines(t)]);
					for (const line of splitLines(m.text)) expect(seen.has(line)).toBe(true);
				}
			}
		}
	});

	it("edits to lines at least one apart from each other both land, for every placement and kind", () => {
		const base = ["l0\n", "l1\n", "l2\n", "l3\n", "l4\n", "l5\n", "l6\n"];
		type Edit = {
			apply: (lines: string[], i: number, tag: string) => string[];
			// The base range [start, end) the edit replaces; an insertion is empty.
			range: (i: number) => [number, number];
		};
		const edits: Edit[] = [
			{ apply: (ls, i, tag) => ls.map((l, k) => (k === i ? `${tag}\n` : l)), range: (i) => [i, i + 1] },
			{ apply: (ls, i) => ls.filter((_, k) => k !== i), range: (i) => [i, i + 1] },
			{ apply: (ls, i, tag) => [...ls.slice(0, i + 1), `${tag}\n`, ...ls.slice(i + 1)], range: (i) => [i + 1, i + 1] },
		];
		let checked = 0;
		for (const ei of edits) {
			for (const ej of edits) {
				for (let i = 0; i < base.length; i++) {
					for (let j = 0; j < base.length; j++) {
						const [s1, e1] = ei.range(i);
						const [s2, e2] = ej.range(j);
						// Clear of each other: a gap of at least one untouched base line.
						if (!(e1 < s2 || e2 < s1)) continue;
						// Both applied by position, the later range first so indices hold.
						const expected =
							s1 > s2 ? ej.apply(ei.apply(base, i, "ours"), j, "theirs") : ei.apply(ej.apply(base, j, "theirs"), i, "ours");
						const m = merge3(base.join(""), ei.apply(base, i, "ours").join(""), ej.apply(base, j, "theirs").join(""));
						expect(m).toEqual({ text: expected.join(""), conflicts: 0 });
						checked++;
					}
				}
			}
		}
		expect(checked).toBeGreaterThan(100);
	});

	it("edits to the same or adjacent lines conflict, with local, base and server shown", () => {
		const m = merge3("x\ny\nz\n", "x\nY-local\nz\n", "x\nY-server\nz\n");
		expect(m.conflicts).toBe(1);
		expect(m.text).toBe("x\n<<<<<<< local\nY-local\n||||||| base\ny\n=======\nY-server\n>>>>>>> server\nz\n");
		expect(merge3("x\ny\nz\n", "X\ny\nz\n", "x\nY\nz\n").conflicts).toBe(1);
	});

	it("a conflict in a last line without a newline still puts each marker on its own line", () => {
		const m = merge3("a\nend", "a\nmine", "a\ntheirs");
		expect(m.text).toBe("a\n<<<<<<< local\nmine\n||||||| base\nend\n=======\ntheirs\n>>>>>>> server\n");
		expect(hasConflictMarkers(m.text)).toBe(true);
	});

	it("does not mistake an ordinary line for a conflict marker", () => {
		expect(hasConflictMarkers("<<<<<<< HEAD\n=======\n>>>>>>> other\n")).toBe(false);
		expect(hasConflictMarkers("text <<<<<<< local\n")).toBe(false);
	});
});

describe("decide", () => {
	const bytes = (s: string) => new TextEncoder().encode(s);
	const text = (d: { bytes?: Uint8Array; disk?: Uint8Array }) =>
		new TextDecoder().decode(d.bytes ?? d.disk);

	it("the server already has our change: write nothing", () => {
		expect(decide(bytes("old"), bytes("new"), bytes("new"), true)).toEqual({ kind: "keep" });
		expect(decide(bytes("old"), undefined, undefined, true)).toEqual({ kind: "keep" });
	});

	it("only we changed it: write ours, or delete", () => {
		const d = decide(bytes("old"), bytes("new"), bytes("old"), true);
		expect(d.kind).toBe("write");
		expect(text(d as never)).toBe("new");
		expect(decide(bytes("old"), undefined, bytes("old"), true)).toEqual({ kind: "delete" });
		const added = decide(undefined, bytes("fresh"), undefined, true);
		expect(added.kind).toBe("write");
	});

	it("both changed different lines: write the merge", () => {
		const d = decide(bytes("1\n2\n3\n4\n"), bytes("one\n2\n3\n4\n"), bytes("1\n2\n3\nfour\n"), true);
		expect(d.kind).toBe("write");
		expect(text(d as never)).toBe("one\n2\n3\nfour\n");
	});

	it("both changed the same lines: a conflict, nothing written to the server", () => {
		const d = decide(bytes("x\n"), bytes("mine\n"), bytes("theirs\n"), true);
		expect(d.kind).toBe("conflict");
		expect(hasConflictMarkers(text(d as never))).toBe(true);
	});

	it("both added the same path with different text: a conflict", () => {
		expect(decide(undefined, bytes("mine\n"), bytes("theirs\n"), true).kind).toBe("conflict");
	});

	it("deleted here but changed on the server: the server's copy stands", () => {
		const d = decide(bytes("old"), undefined, bytes("changed"), true);
		expect(d.kind).toBe("keep");
	});

	it("changed here but deleted on the server: ours is written back", () => {
		const d = decide(bytes("old"), bytes("mine"), undefined, true);
		expect(d.kind).toBe("write");
	});

	it("binary changed on both sides: ours replaces theirs, said so", () => {
		const d = decide(bytes("old"), bytes("mine"), bytes("theirs"), false);
		expect(d.kind).toBe("write");
		expect((d as { note?: string }).note).toMatch(/binary/);
	});
});
