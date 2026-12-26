// AGENTS.md: SQL lives in services/ and in the alert, ingest and email code, never in pages or
// routes.

import { describe, expect, it } from "vitest";
import { SQL_PLACES } from "./exceptions";
import { allSql, sqlIn } from "./source";

const STATEMENT = /^\s*(SELECT|INSERT|UPDATE|DELETE|REPLACE|WITH|CREATE|ALTER|DROP|PRAGMA)\s/;

const withSql = (found = allSql()) => [
	...new Set(found.filter((s) => s.query || STATEMENT.test(s.text)).map((s) => s.file)),
];

const allowed = (file: string) =>
	Object.keys(SQL_PLACES).find((place) =>
		place.endsWith("/") ? file.startsWith(place) : file === place
	);

describe("SQL stays out of pages and routes", () => {
	it("sees a statement and a prepared query, not other strings", () => {
		const sample = (text: string) => withSql(sqlIn({ file: "admin/x.ts", text }));
		expect(sample('const q = "SELECT 1";')).toEqual(["admin/x.ts"]);
		expect(sample("c.env.DB.prepare(sql);")).toEqual(["admin/x.ts"]);
		expect(sample('const m = "DELETE"; const t = "Delete the app";')).toEqual([]);
	});

	it("has no SQL outside the allowed places", () => {
		expect(
			withSql().filter((file) => !allowed(file)),
			"Move the query into services/. A new place for SQL needs the owner's agreement and a reason in test/architecture/exceptions.ts."
		).toEqual([]);
	});

	it("has no allowed place without SQL", () => {
		const used = new Set(withSql().map(allowed));
		expect(Object.keys(SQL_PLACES).filter((place) => !used.has(place))).toEqual([]);
	});
});
