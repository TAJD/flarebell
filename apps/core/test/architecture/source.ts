// Reads src/ for the architecture tests, which are modelled on Projektor's.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

const SRC = join(import.meta.dirname, "..", "..", "src");
const MIGRATIONS = join(import.meta.dirname, "..", "..", "migrations");

/** Stands for a part of a string that is only known when the code runs. */
export const UNKNOWN = "\0";

export interface Source {
	file: string;
	text: string;
}

export const sources = (): Source[] =>
	readdirSync(SRC, { recursive: true, encoding: "utf8" })
		.filter((f) => f.endsWith(".ts"))
		.map((f) => ({
			file: relative(SRC, join(SRC, f)).replaceAll("\\", "/"),
			text: readFileSync(join(SRC, f), "utf8"),
		}));

export interface Sql {
	file: string;
	/** "<file>#<enclosing function>" */
	key: string;
	/** True for what is handed to D1's prepare(); false for any other string in the code. */
	query: boolean;
	text: string;
}

const isText = (node: ts.Node): node is ts.Expression =>
	ts.isStringLiteralLike(node) ||
	ts.isTemplateExpression(node) ||
	(ts.isBinaryExpression(node) &&
		node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
		(isText(node.left) || isText(node.right)));

function declarations(root: ts.SourceFile): Map<string, ts.Expression> {
	const found = new Map<string, ts.Expression>();
	const visit = (node: ts.Node) => {
		if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
			found.set(node.name.text, node.initializer);
		}
		ts.forEachChild(node, visit);
	};
	visit(root);
	return found;
}

/** The names in `["a", "b"].map((name) => …)` when `id` is that parameter. */
function mappedNames(id: ts.Identifier): string[] | undefined {
	for (let node: ts.Node = id; node.parent; node = node.parent) {
		const call = node.parent;
		if (!ts.isArrowFunction(node) || !ts.isCallExpression(call)) continue;
		const { expression } = call;
		if (node.parameters[0]?.name.getText() !== id.text) continue;
		if (!ts.isPropertyAccessExpression(expression) || expression.name.text !== "map") continue;
		const list = expression.expression;
		if (ts.isArrayLiteralExpression(list) && list.elements.every(ts.isStringLiteral)) {
			return list.elements.map((e) => (e as ts.StringLiteral).text);
		}
	}
}

/** Every value the expression can be, with constants from the same file filled in. */
function resolve(node: ts.Expression, consts: Map<string, ts.Expression>, depth = 0): string[] {
	const next = (child: ts.Expression) => resolve(child, consts, depth + 1);
	const joined = (lefts: string[], rights: string[]) =>
		lefts.flatMap((l) => rights.map((r) => l + r));
	if (depth > 5) return [UNKNOWN];
	if (ts.isStringLiteralLike(node)) return [node.text];
	if (ts.isTemplateExpression(node)) {
		return node.templateSpans.reduce(
			(texts, span) => joined(joined(texts, next(span.expression)), [span.literal.text]),
			[node.head.text]
		);
	}
	if (ts.isBinaryExpression(node) && isText(node)) return joined(next(node.left), next(node.right));
	if (ts.isIdentifier(node)) {
		const names = mappedNames(node);
		if (names) return names;
		const value = consts.get(node.text);
		if (value && isText(value)) return next(value);
	}
	return [UNKNOWN];
}

function enclosing(node: ts.Node): string {
	let name = "";
	for (let at: ts.Node | undefined = node; at; at = at.parent) {
		if ((ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at)) && at.name) {
			name = at.name.getText();
		} else if (ts.isVariableDeclaration(at) && ts.isSourceFile(at.parent.parent.parent)) {
			name = at.name.getText();
		}
	}
	return name;
}

const isCallOf = (node: ts.Node, method: string): node is ts.CallExpression =>
	ts.isCallExpression(node) &&
	ts.isPropertyAccessExpression(node.expression) &&
	node.expression.name.text === method;

export function sqlIn({ file, text }: Source): Sql[] {
	const root = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
	const consts = declarations(root);
	const found: Sql[] = [];
	const add = (node: ts.Expression, query: boolean) => {
		for (const value of resolve(node, consts)) {
			found.push({ file, key: `${file}#${enclosing(node)}`, query, text: value });
		}
	};
	const visit = (node: ts.Node, inText: boolean) => {
		if (isCallOf(node, "prepare") && node.arguments[0]) add(node.arguments[0], true);
		const string = isText(node);
		if (string && !inText) add(node, false);
		ts.forEachChild(node, (child) => visit(child, inText || string));
	};
	visit(root, false);
	return found;
}

export const allSql = (): Sql[] => sources().flatMap(sqlIn);
export const queries = (): Sql[] => allSql().filter((s) => s.query);

export interface Table {
	columns: string[];
	references: string[];
}

export function tables(): Map<string, Table> {
	const found = new Map<string, Table>();
	const sql = readdirSync(MIGRATIONS)
		.filter((f) => f.endsWith(".sql"))
		.sort()
		.map((f) => readFileSync(join(MIGRATIONS, f), "utf8"))
		.join("\n")
		.replace(/--[^\n]*/g, "");
	for (const statement of sql.split(";")) {
		const create = /CREATE TABLE\s+(?:IF NOT EXISTS\s+)?(\w+)\s*\(([\s\S]*)\)/i.exec(statement);
		const alter = /ALTER TABLE\s+(\w+)\s+ADD\s+(?:COLUMN\s+)?([\s\S]*)/i.exec(statement);
		const [, name, body] = create ?? alter ?? [];
		if (!name) continue;
		const table = found.get(name) ?? { columns: [], references: [] };
		table.columns.push(
			...[...body.matchAll(/(?:^|,)\s*([a-z_]+)\s+(?:TEXT|INTEGER|REAL|BLOB)\b/g)].map((m) => m[1])
		);
		table.references.push(...[...body.matchAll(/REFERENCES\s+(\w+)/gi)].map((m) => m[1]));
		found.set(name, table);
	}
	return found;
}
