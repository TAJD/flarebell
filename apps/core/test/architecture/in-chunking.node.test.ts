// AGENTS.md: "D1 allows 100 bound parameters per query." The tests run on SQLite, which allows
// far more, so a list bound into `IN (...)` passes them and fails in production.
//
// A list whose length isn't known from the source must be bound in chunks of 90, inside the
// callback of a helper called `inChunks`, or passed as one JSON parameter to json_each.

import ts from "typescript";
import { describe, expect, it } from "vitest";
import { IN_EXCEPTIONS } from "./exceptions";
import { type Source, sources, sqlIn, UNKNOWN } from "./source";

const VARIABLE_IN = new RegExp(`\\bIN\\s*(?:${UNKNOWN}|\\((?!\\s*SELECT\\b)[^)]*${UNKNOWN})`);

/** Blanks out what is passed to inChunks, whose callback gets one chunk at a time. */
function outsideChunks({ file, text }: Source): Source {
	const root = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
	let rest = text;
	const visit = (node: ts.Node) => {
		if (ts.isCallExpression(node) && node.expression.getText() === "inChunks") {
			const [start, end] = [node.arguments.pos, node.arguments.end];
			rest = rest.slice(0, start) + " ".repeat(end - start) + rest.slice(end);
		} else ts.forEachChild(node, visit);
	};
	visit(root);
	return { file, text: rest };
}

const unchunked = (source: Source) => [
	...new Set(
		sqlIn(outsideChunks(source))
			.filter((s) => VARIABLE_IN.test(s.text))
			.map((s) => s.key)
	),
];

describe("IN (...) lists stay under D1's 100 bound parameters", () => {
	it("rejects a variable list and accepts chunked, fixed and json_each ones", () => {
		const sample = `
			const DONE = "('a', 'b')";
			const marks = (ids: string[]) => ids.map(() => "?").join();
			function bad(ids) { db.prepare(\`SELECT 1 FROM t WHERE id IN (\${marks(ids)})\`); }
			function concat(ids) { db.prepare("SELECT 1 FROM t WHERE id IN (" + marks(ids) + ")"); }
			function whole(list) { db.prepare(\`SELECT 1 FROM t WHERE id IN \${list}\`); }
			function chunked(ids) {
				return inChunks(ids, (c) => db.prepare(\`SELECT 1 FROM t WHERE id IN (\${marks(c)})\`));
			}
			function fixed() { db.prepare(\`SELECT 1 FROM t WHERE state IN \${DONE}\`); }
			function json() { db.prepare("SELECT 1 FROM t WHERE id IN (SELECT value FROM json_each(?))"); }
		`;
		expect(unchunked({ file: "s.ts", text: sample })).toEqual([
			"s.ts#bad",
			"s.ts#concat",
			"s.ts#whole",
		]);
	});

	const found = new Set(sources().flatMap(unchunked));

	it("has no variable list outside the exceptions", () => {
		expect(
			[...found].filter((key) => !(key in IN_EXCEPTIONS)),
			"D1 rejects more than 100 bound parameters. Pass the list as one JSON parameter to json_each, or bind it in chunks of 90 in an inChunks helper."
		).toEqual([]);
	});

	it("has no exception that is no longer needed", () => {
		expect(Object.keys(IN_EXCEPTIONS).filter((key) => !found.has(key))).toEqual([]);
	});
});
