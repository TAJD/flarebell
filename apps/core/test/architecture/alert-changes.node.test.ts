// An alert is changed only through its operation, which checks what the caller may do: pages and
// routes can't import the services' changes, and nothing else calls them on the alert's object.

import ts from "typescript";
import { describe, expect, it } from "vitest";
import { type Source, sources } from "./source";

const ACTIONS = "services/alert-actions.ts";
const OPERATIONS = "admin/operations.ts";
const CHANGES = new Set(["ack", "resolve", "undoResolve", "mute", "unmute"]);
// Other things that have a method of the same name.
const OTHERS = new Set(["message.ack", "Promise.resolve"]);

const parse = ({ file, text }: Source) =>
	ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);

const isConstant = (node: ts.Expression): boolean =>
	ts.isAsExpression(node) || ts.isSatisfiesExpression(node)
		? isConstant(node.expression)
		: ts.isArrayLiteralExpression(node) ||
			ts.isObjectLiteralExpression(node) ||
			ts.isStringLiteralLike(node) ||
			ts.isNumericLiteral(node);

/** What the file exports that exists when the code runs and isn't a plain value. */
function functionsOf(source: Source): Set<string> {
	const found = new Set<string>();
	for (const node of parse(source).statements) {
		const exported =
			ts.canHaveModifiers(node) &&
			ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
		if (!exported) continue;
		if (ts.isFunctionDeclaration(node) && node.name) found.add(node.name.text);
		if (!ts.isVariableStatement(node)) continue;
		for (const { name, initializer } of node.declarationList.declarations) {
			if (!initializer || !isConstant(initializer)) found.add(name.getText());
		}
	}
	return found;
}

const isActionsPath = (node: ts.Node | undefined) =>
	node !== undefined && ts.isStringLiteralLike(node) && /(^|\/)alert-actions$/.test(node.text);

function imports(source: Source, functions: Set<string>): string[] {
	if (source.file === OPERATIONS) return [];
	const found: string[] = [];
	const visit = (node: ts.Node) => {
		if (ts.isImportDeclaration(node) && isActionsPath(node.moduleSpecifier)) {
			const clause = node.importClause;
			const named = clause?.namedBindings;
			if (clause?.phaseModifier === ts.SyntaxKind.TypeKeyword) return;
			if (named && ts.isNamespaceImport(named)) found.push(`${source.file}: * as`);
			for (const element of named && ts.isNamedImports(named) ? named.elements : []) {
				const name = (element.propertyName ?? element.name).text;
				if (!element.isTypeOnly && functions.has(name)) found.push(`${source.file}: ${name}`);
			}
		}
		if (ts.isExportDeclaration(node) && isActionsPath(node.moduleSpecifier)) {
			found.push(`${source.file}: export from`);
		}
		if (
			ts.isCallExpression(node) &&
			node.expression.kind === ts.SyntaxKind.ImportKeyword &&
			isActionsPath(node.arguments[0])
		) {
			found.push(`${source.file}: import()`);
		}
		ts.forEachChild(node, visit);
	};
	visit(parse(source));
	return found;
}

function calls(source: Source): string[] {
	if (source.file === ACTIONS) return [];
	const found: string[] = [];
	const visit = (node: ts.Node) => {
		const called = ts.isCallExpression(node) ? node.expression : undefined;
		const name =
			called && ts.isPropertyAccessExpression(called)
				? called.name.text
				: called &&
						ts.isElementAccessExpression(called) &&
						ts.isStringLiteralLike(called.argumentExpression)
					? called.argumentExpression.text
					: undefined;
		if (name && CHANGES.has(name)) {
			const on = (called as ts.PropertyAccessExpression).expression.getText();
			if (!OTHERS.has(`${on}.${name}`)) found.push(`${source.file}: ${on}.${name}`);
		}
		ts.forEachChild(node, visit);
	};
	visit(parse(source));
	return found;
}

describe("alerts are changed only through operations", () => {
	const actions = sources().find((s) => s.file === ACTIONS) as Source;
	const functions = functionsOf(actions);

	it("finds the changes", () => {
		expect([...functions].sort()).toEqual([
			"acknowledgeAlert",
			"addNote",
			"muteAlert",
			"resolveAlert",
			"undoResolveAlert",
			"unmuteAlert",
		]);
	});

	const page = (text: string) => ({ file: "admin/x.ts", text });
	const from = 'from "../services/alert-actions";';

	it.each([
		`import { muteAlert } ${from}`,
		`import { addNote } ${from}`,
		`import { MUTE_LENGTHS, resolveAlert as done } ${from}`,
		`import * as actions ${from}`,
		`export * ${from}`,
		`export { acknowledgeAlert } ${from}`,
		'const load = () => import("../services/alert-actions");',
	])("rejects %s", (code) => {
		expect(imports(page(code), functions)).toHaveLength(1);
	});

	it.each([
		`import { MUTE_LENGTHS } ${from}`,
		`import type { muteAlert } ${from}`,
		`import { type resolveAlert } ${from}`,
	])("allows %s", (code) => {
		expect(imports(page(code), functions)).toEqual([]);
	});

	it.each([
		"await stub.ack(actor);",
		"await env.INCIDENT.getByName(name).resolve();",
		"await stub.undoResolve();",
		'await stub["mute"](null);',
		"stub?.unmute();",
	])("rejects %s", (code) => {
		expect(calls(page(code))).toHaveLength(1);
	});

	it("allows the other things called ack and resolve", () => {
		expect(calls(page("message.ack(); const done = Promise.resolve();"))).toEqual([]);
	});

	it("has no import of a change outside the operations", () => {
		expect(
			sources().flatMap((source) => imports(source, functions)),
			"Run the alert's operation from admin/operations.ts with runOperation."
		).toEqual([]);
	});

	it("has no change to an alert outside the services' changes", () => {
		expect(
			sources().flatMap(calls),
			"Run the alert's operation from admin/operations.ts with runOperation."
		).toEqual([]);
	});
});
