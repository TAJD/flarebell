// AGENTS.md: "Don't rely on FK cascades. Delete dependent rows explicitly, in the same batch."
//
// A table depends on another when it REFERENCES it, or has a column named after it
// (services → service_id). A function that deletes from the parent must delete from each.

import { describe, expect, it } from "vitest";
import { DEPENDENT_ROW_EXCEPTIONS } from "./exceptions";
import { queries, type Sql, sqlIn, tables } from "./source";

const schema = tables();
const dependants = (parent: string) =>
	[...schema]
		.filter(
			([, t]) => t.references.includes(parent) || t.columns.includes(`${parent.slice(0, -1)}_id`)
		)
		.map(([name]) => name);

/** "<function>: <parent> -> <child>" for each dependent table a delete leaves behind. */
function leftBehind(found: Sql[]): string[] {
	const deleted = new Map<string, Set<string>>();
	for (const { key, text } of found) {
		for (const [, table] of text.matchAll(/\bDELETE\s+FROM\s+(\w+)/g)) {
			deleted.set(key, (deleted.get(key) ?? new Set()).add(table));
		}
	}
	return [...deleted].flatMap(([key, names]) =>
		[...names].flatMap((parent) =>
			dependants(parent)
				.filter((child) => !names.has(child))
				.map((child) => `${key}: ${parent} -> ${child}`)
		)
	);
}

describe("deletes take their dependent rows with them", () => {
	it("knows which tables depend on which", () => {
		expect(dependants("services")).toEqual(
			expect.arrayContaining(["rules", "incidents", "deployments", "integrations"])
		);
		expect(dependants("incidents").sort()).toEqual([
			"handoffs",
			"incident_history",
			"notifications",
			"webhook_deliveries",
		]);
		expect(dependants("webhooks")).toEqual(["webhook_deliveries"]);
		expect(dependants("teams")).toContain("webhooks");
		expect(dependants("integrations")).toEqual(["integration_keys"]);
	});

	it("rejects a delete that leaves rows behind", () => {
		const sample = `
			function bad() { db.prepare("DELETE FROM integrations WHERE id = ?"); }
			function good() {
				db.prepare("DELETE FROM integration_keys WHERE integration_id = ?");
				db.prepare("DELETE FROM integrations WHERE id = ?");
			}
			function mapped() {
				["notifications", "incident_history", "webhook_deliveries", "handoffs", "incidents"].map((t) => db.prepare(\`DELETE FROM \${t}\`));
			}
		`;
		expect(leftBehind(sqlIn({ file: "s.ts", text: sample }))).toEqual([
			"s.ts#bad: integrations -> integration_keys",
		]);
	});

	const found = leftBehind(queries());

	it("has no delete that leaves rows behind outside the exceptions", () => {
		expect(
			found.filter((key) => !(key in DEPENDENT_ROW_EXCEPTIONS)),
			"Delete the dependent rows in the same batch, or list the delete in test/architecture/exceptions.ts with the reason none can exist."
		).toEqual([]);
	});

	it("has no exception that is no longer needed", () => {
		expect(Object.keys(DEPENDENT_ROW_EXCEPTIONS).filter((key) => !found.includes(key))).toEqual([]);
	});
});
