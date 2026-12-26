// lifecycle.ts decides what happens to an alert from the alert and the time it is given, so it
// can't reach for the clock, storage or env.

import ts from "typescript";
import { describe, expect, it } from "vitest";
import { sources } from "./source";

// Type imports only: nothing from these exists when the code runs.
const TYPE_IMPORTS = ["./db/schema", "./incident-types"];
const GLOBALS = new Set(
	"Date Temporal performance crypto env globalThis self caches fetch scheduler setTimeout setInterval eval Function require".split(
		" "
	)
);

function impurities(text: string): string[] {
	const root = ts.createSourceFile("lifecycle.ts", text, ts.ScriptTarget.Latest, true);
	const found: string[] = [];
	const visit = (node: ts.Node) => {
		if (ts.isImportDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier)) {
			const from = (node.moduleSpecifier as ts.StringLiteral).text;
			const typeOnly = ts.isImportDeclaration(node)
				? node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
				: node.isTypeOnly;
			if (!typeOnly || !TYPE_IMPORTS.includes(from)) found.push(`import from ${from}`);
			return;
		}
		if (ts.isImportTypeNode(node) || node.kind === ts.SyntaxKind.ImportKeyword) {
			found.push("import()");
		}
		const property = ts.isPropertyAccessExpression(node.parent ?? node) ? node.parent : undefined;
		const isName = property && (property as ts.PropertyAccessExpression).name === node;
		if (ts.isIdentifier(node) && GLOBALS.has(node.text) && !isName) found.push(node.text);
		ts.forEachChild(node, visit);
	};
	visit(root);
	return found;
}

describe("the alert lifecycle stays plain functions", () => {
	it.each([
		['import { env } from "cloudflare:workers";', "import from cloudflare:workers"],
		['import type { Env } from "./env";', "import from ./env"],
		['import { getRules } from "./rules-cache";', "import from ./rules-cache"],
		['import { incidentName } from "./incident-types";', "import from ./incident-types"],
		['export * from "./incident";', "import from ./incident"],
		['const load = () => import("./incident");', "import()"],
		["const at = Date.now();", "Date"],
		["const at = performance.now();", "performance"],
		["const id = crypto.randomUUID();", "crypto"],
		["const later = () => fetch(url);", "fetch"],
	])("rejects %s", (code, problem) => {
		expect(impurities(code)).toContain(problem);
	});

	it("allows types and ordinary code", () => {
		expect(
			impurities(
				'import type { RuleConfig } from "./incident-types";\nconst x = Math.min(a.env, 1);'
			)
		).toEqual([]);
	});

	it("holds for lifecycle.ts", () => {
		const file = sources().find((s) => s.file === "lifecycle.ts");
		expect(file).toBeDefined();
		expect(
			impurities(file?.text ?? ""),
			"Pass what the decision needs in as an argument, and do the reading in incident.ts."
		).toEqual([]);
	});
});
