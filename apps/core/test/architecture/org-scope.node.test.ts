// AGENTS.md: "Scope every query by org_id. A missing scope is a cross-tenant leak."
//
// In every query and subquery, each table must be tied to a bound org_id (or to the org_id of
// an outer query), directly or through org_id joins. An INSERT must write org_id. The Durable
// Objects' own SQLite (storage.sql) holds one object's data and is not checked.

import { describe, expect, it } from "vitest";
import { ORG_SCOPE_EXCEPTIONS } from "./exceptions";
import { queries, tables, UNKNOWN } from "./source";

const TENANT = new Set(
	[...tables()].filter(([, t]) => t.columns.includes("org_id")).map(([n]) => n)
);
const NOT_ALIAS = /^(WHERE|SET|ON|JOIN|LEFT|INNER|CROSS|GROUP|ORDER|LIMIT|VALUES|SELECT)$/i;

/** The query, and each subquery in it, on its own. */
function scopes(sql: string): string[] {
	const found: string[] = [];
	const read = (from: number): [string, number] => {
		let text = "";
		let depth = 0;
		for (let i = from; i < sql.length; i++) {
			if (sql[i] === "(" && /^\(\s*SELECT\b/i.test(sql.slice(i))) {
				const [inner, end] = read(i + 1);
				found.push(inner);
				text += "()";
				i = end;
				continue;
			}
			if (sql[i] === "(") depth++;
			if (sql[i] === ")" && depth-- === 0) return [text, i];
			text += sql[i];
		}
		return [text, sql.length];
	};
	found.push(read(0)[0]);
	return found;
}

function unscopedTables(scope: string): string[] {
	const locals = new Map<string, string>();
	const pattern = new RegExp(`\\b(FROM|JOIN|UPDATE|INTO)\\s+(\\w+|${UNKNOWN})(?:\\s+(\\w+))?`, "g");
	const problems: string[] = [];
	for (const [, verb, table, alias] of scope.matchAll(pattern)) {
		if (!TENANT.has(table) && table !== UNKNOWN) continue;
		if (verb === "INTO") {
			const columns = new RegExp(`\\bINTO\\s+${table}\\s*\\(([^)]*)\\)`).exec(scope)?.[1];
			if (!/\borg_id\b/.test(columns ?? "")) problems.push(table);
		} else locals.set(alias && !NOT_ALIAS.test(alias) ? alias : table, table);
	}

	const tied = new Set<string>();
	const joins: [string, string][] = [];
	const only = locals.size === 1 ? [...locals.keys()][0] : undefined;
	const equals = /(?:\b(\w+)\.)?\borg_id\s*=\s*(?:\?\d*|(\w+)\.org_id)/g;
	for (const [, left = only, right] of scope.matchAll(equals)) {
		if (left === undefined) continue;
		if (right === undefined || !locals.has(right)) tied.add(left);
		else if (!locals.has(left)) tied.add(right);
		else joins.push([left, right]);
	}
	for (let size = -1; size !== tied.size; ) {
		size = tied.size;
		for (const [a, b] of joins) {
			if (tied.has(a)) tied.add(b);
			if (tied.has(b)) tied.add(a);
		}
	}
	return [...problems, ...[...locals].filter(([a]) => !tied.has(a)).map(([, table]) => table)];
}

const unscoped = (sql: string) =>
	sql.trim() === UNKNOWN || scopes(sql).some((s) => unscopedTables(s).length > 0);

describe("every query is scoped by org_id", () => {
	const found = queries();
	const failing = new Map<string, string[]>();
	for (const { key, text } of found.filter((q) => unscoped(q.text))) {
		failing.set(key, [...(failing.get(key) ?? []), text.replace(/\s+/g, " ").trim()]);
	}

	it.each([
		"SELECT * FROM teams WHERE id = ?",
		"SELECT * FROM teams t WHERE t.name = ?",
		"SELECT * FROM incidents i JOIN services s ON s.org_id = i.org_id WHERE i.id = ?",
		"SELECT * FROM incidents i JOIN services s ON s.id = i.service_id WHERE i.org_id = ?",
		"SELECT (SELECT COUNT(*) FROM rules r WHERE r.service_id = s.id) FROM services s WHERE s.org_id = ?",
		"DELETE FROM rules WHERE service_id = ?",
		"INSERT INTO teams (id, name) VALUES (?, ?)",
		UNKNOWN,
	])("rejects %s", (sql) => expect(unscoped(sql)).toBe(true));

	it.each([
		"SELECT * FROM teams WHERE org_id = ? AND id = ?",
		"SELECT * FROM incidents i JOIN services s ON s.org_id = i.org_id WHERE i.org_id = ?1",
		"SELECT EXISTS (SELECT 1 FROM rules r WHERE r.org_id = s.org_id) FROM services s WHERE s.org_id = ?",
		"INSERT INTO teams (id, org_id, name) VALUES (?, ?, ?)",
		"SELECT value FROM json_each(?)",
	])("accepts %s", (sql) => expect(unscoped(sql)).toBe(false));

	it("finds the queries", () => expect(found.length).toBeGreaterThan(50));

	it("has no unscoped query outside the exceptions", () => {
		const unexpected = [...failing].filter(
			([key, sql]) => sql.length > (ORG_SCOPE_EXCEPTIONS[key]?.queries ?? 0)
		);
		expect(
			Object.fromEntries(unexpected),
			"Add org_id to the WHERE (or ON) clause, or list the query in test/architecture/exceptions.ts with the reason it spans orgs."
		).toEqual({});
	});

	it("has no exception that is no longer needed", () => {
		const stale = Object.entries(ORG_SCOPE_EXCEPTIONS).filter(
			([key, { queries }]) => failing.get(key)?.length !== queries
		);
		expect(stale.map(([key]) => key)).toEqual([]);
	});
});
