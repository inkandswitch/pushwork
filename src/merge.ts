/**
 * Three-way merge for `pushwork sync`.
 *
 * A sync turns the working tree (whole files) into edits on Automerge docs.
 * Diffing the disk against a stale local replica and letting the CRDT merge
 * the result with the server's copy keeps BOTH sides' inserts when the same
 * change arrives by two routes (two checkouts of one git commit, a state
 * copied between checkouts): "answeringPlugins" became "aansweringPluginsPlugins".
 *
 * So sync never asks the CRDT to merge edits it computed from snapshots. It
 * pulls first, then decides each file from three versions, the way git does:
 *
 *   base   — the file as of the last sync (the local replica before pulling)
 *   ours   — the file on disk
 *   theirs — the file on the server (the replica after pulling)
 *
 * and writes, at most, one edit computed against `theirs`. Text that both
 * sides changed is merged line by line; overlapping changes are a conflict,
 * reported and never written to the doc.
 */
import { diffArrays } from "diff";

export const MARKER_OURS = "<<<<<<< local";
export const MARKER_BASE = "||||||| base";
export const MARKER_SEP = "=======";
export const MARKER_THEIRS = ">>>>>>> server";

/** Split into lines, each keeping its own terminator; a last line without one is kept as is. */
export function splitLines(text: string): string[] {
	return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/** One side's replacement of base lines [start, end) by `lines`. */
type Hunk = { start: number; end: number; lines: string[] };

function hunksOf(base: string[], side: string[]): Hunk[] {
	const hunks: Hunk[] = [];
	let at = 0; // position in base
	let open: Hunk | null = null;
	for (const part of diffArrays(base, side)) {
		if (part.added) {
			open ??= { start: at, end: at, lines: [] };
			open.lines.push(...part.value);
		} else if (part.removed) {
			open ??= { start: at, end: at, lines: [] };
			at += part.value.length;
			open.end = at;
		} else {
			if (open) hunks.push(open);
			open = null;
			at += part.value.length;
		}
	}
	if (open) hunks.push(open);
	return hunks;
}

/** Base lines [start, end) with this side's hunks (all inside that range) applied. */
function applyWithin(base: string[], start: number, end: number, hunks: Hunk[]): string[] {
	const out: string[] = [];
	let at = start;
	for (const h of hunks) {
		out.push(...base.slice(at, h.start), ...h.lines);
		at = h.end;
	}
	out.push(...base.slice(at, end));
	return out;
}

const sameLines = (a: string[], b: string[]) =>
	a.length === b.length && a.every((line, i) => line === b[i]);

/** A marker line must start on a line of its own, even after a last line with no newline. */
const endsLine = (lines: string[]) =>
	lines.length === 0 || lines[lines.length - 1].endsWith("\n") ? lines : [...lines.slice(0, -1), lines[lines.length - 1] + "\n"];

export type Merged = { text: string; conflicts: number };

/**
 * Line-level three-way merge. Changes from the two sides that touch or
 * overlap in the base form one region; a region changed by one side takes
 * that side, a region both changed identically takes the change once, and a
 * region they changed differently becomes a conflict block (local, base,
 * server). Touching counts as overlapping: two edits to adjacent lines
 * conflict, as in git, rather than being guessed together.
 */
export function merge3(base: string, ours: string, theirs: string): Merged {
	const b = splitLines(base);
	const o = splitLines(ours);
	const t = splitLines(theirs);
	const tagged = [
		...hunksOf(b, o).map((h) => ({ ...h, side: 0 })),
		...hunksOf(b, t).map((h) => ({ ...h, side: 1 })),
	].sort((x, y) => x.start - y.start || x.end - y.end || x.side - y.side);

	const out: string[] = [];
	let conflicts = 0;
	let at = 0;
	let i = 0;
	while (i < tagged.length) {
		// Grow a region while the next hunk starts at or before its end.
		const start = tagged[i].start;
		let end = tagged[i].end;
		let j = i + 1;
		while (j < tagged.length && tagged[j].start <= end) {
			end = Math.max(end, tagged[j].end);
			j++;
		}
		const region = tagged.slice(i, j);
		const mine = region.filter((h) => h.side === 0);
		const yours = region.filter((h) => h.side === 1);
		out.push(...b.slice(at, start));
		const oText = applyWithin(b, start, end, mine);
		const tText = applyWithin(b, start, end, yours);
		if (yours.length === 0) out.push(...oText);
		else if (mine.length === 0) out.push(...tText);
		else if (sameLines(oText, tText)) out.push(...oText);
		else {
			conflicts++;
			out.push(
				MARKER_OURS + "\n",
				...endsLine(oText),
				MARKER_BASE + "\n",
				...endsLine(b.slice(start, end)),
				MARKER_SEP + "\n",
				...endsLine(tText),
				MARKER_THEIRS + "\n",
			);
		}
		at = end;
		i = j;
	}
	out.push(...b.slice(at));
	return { text: out.join(""), conflicts };
}

/** True when `text` holds a conflict block pushwork wrote (its opening marker on a line of its own). */
export function hasConflictMarkers(text: string): boolean {
	return splitLines(text).some((line) => line.replace(/\r?\n$/, "") === MARKER_OURS);
}

/**
 * What sync does with one path. `undefined` means absent on that side
 * (base: not there at the last sync; ours: not on disk; theirs: not on the
 * server). `text` is false for binary files and artifacts, which are atomic.
 */
export type Decision =
	| { kind: "keep"; note?: string } // nothing to write: the server's version stands
	| { kind: "write"; bytes: Uint8Array; note?: string } // write these bytes to the server's doc (creating it if absent)
	| { kind: "delete" } // remove the path from the server's folder
	| { kind: "conflict"; disk: Uint8Array; note: string }; // write nothing to the server; put `disk` on disk

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const eq = (a: Uint8Array | undefined, b: Uint8Array | undefined) =>
	a === b || (a !== undefined && b !== undefined && a.length === b.length && a.every((x, i) => x === b[i]));

/**
 * The three-way decision for one path. Only a path whose disk copy differs
 * from base reaches here (an untouched path keeps the server's version).
 */
export function decide(
	base: Uint8Array | undefined,
	ours: Uint8Array | undefined,
	theirs: Uint8Array | undefined,
	text: boolean,
): Decision {
	if (eq(ours, theirs)) return { kind: "keep" }; // the same change, already there
	if (eq(theirs, base)) {
		// Only we changed it.
		return ours === undefined ? { kind: "delete" } : { kind: "write", bytes: ours };
	}
	// Both changed it, differently.
	if (ours === undefined) {
		return { kind: "keep", note: "changed on the server, so not deleted; the server's copy was restored" };
	}
	if (theirs === undefined) {
		return { kind: "write", bytes: ours, note: "deleted on the server; your copy was kept" };
	}
	if (!text) {
		return { kind: "write", bytes: ours, note: "changed on both sides; binary, so your copy replaced the server's" };
	}
	const merged = merge3(decoder.decode(base ?? new Uint8Array()), decoder.decode(ours), decoder.decode(theirs));
	const bytes = encoder.encode(merged.text);
	if (merged.conflicts === 0) return { kind: "write", bytes };
	return {
		kind: "conflict",
		disk: bytes,
		note: `${merged.conflicts === 1 ? "1 conflict" : `${merged.conflicts} conflicts`} with the server's changes; resolve the marked blocks, then sync again`,
	};
}
