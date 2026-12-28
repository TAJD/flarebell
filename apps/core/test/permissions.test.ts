// What a caller that isn't a signed-in person may do: a key for a tool or an agent.

import { env } from "cloudflare:test";
import { Hono } from "hono";
import { beforeAll, describe, expect, it } from "vitest";
import { alertOperations, operations, runOperation } from "../src/admin/operations";
import { serviceErrorResponse } from "../src/http/error-adapter";
import { incidentName } from "../src/incident-types";
import type { Access, ServiceCtx } from "../src/services/context";
import { ForbiddenError, NotFoundError } from "../src/services/errors";
import { alertTitle, getIncident, listServiceOptions } from "../src/services/incidents";
import { seedService } from "./helpers";

const ctxWith = (access: Access): ServiceCtx => ({ env, orgId: "default", actor: "key", access });
const person = ctxWith("full");
const names = operations.map((operation) => operation.name);
const limited = ctxWith({ apps: ["app-a"], actions: names });

async function alert(app: string, errorKind?: "job"): Promise<string> {
	const fingerprint = `fp-${app}`;
	const stub = env.INCIDENT.getByName(incidentName("default", app, "production", fingerprint));
	const { incidentId } = await stub.record({
		incident: {
			orgId: "default",
			serviceId: app,
			serviceName: app,
			environment: "production",
			fingerprint,
			title: `Error in ${app}`,
			errorKind,
		},
		rule: {
			count: 1,
			windowMin: 5,
			cooldownMin: 30,
			resolveAfterMin: 60,
			hourlyCap: 20,
			enabled: true,
		},
		muted: false,
		events: [{ count: 1, timestamp: Math.floor(Date.now() / 1000) }],
	});
	return incidentId;
}

let mine: string;
let theirs: string;

beforeAll(async () => {
	await seedService("app-a");
	await seedService("app-b");
	mine = await alert("app-a");
	theirs = await alert("app-b", "job");
});

describe("a caller with no permission", () => {
	const refused = async (actions: readonly string[], checked: typeof operations) => {
		const ctx = ctxWith({ apps: ["app-a", "app-b"], actions });
		expect(checked.length).toBeGreaterThan(0);
		for (const operation of checked) {
			// No input: the caller is checked before the input is.
			await expect(runOperation(operation, ctx, {}), operation.name).rejects.toThrow(
				ForbiddenError
			);
		}
	};

	it("has a name for every operation, each used once", () => {
		expect(names.length).toBeGreaterThan(0);
		expect(new Set(names).size).toBe(names.length);
	});

	it("can be offered only alerts by the API, and never rules, teams, members or keys", () => {
		for (const operation of operations) {
			if (operation.api) expect(operation.forKeys, operation.name).toBe(true);
			// Sending an alert to another system is for people only.
			const offered =
				operation.name.startsWith("alert.") && operation.name !== "alert.send_to_agent";
			expect(Boolean(operation.forKeys), operation.name).toBe(offered);
		}
	});

	it("is refused every operation when it has no actions", async () => {
		await refused([], operations);
	});

	it("is refused what is for people only, whatever actions it has", async () => {
		await refused(
			names,
			operations.filter((operation) => !operation.forKeys)
		);
	});

	it("is answered with 403", async () => {
		const app = new Hono().get("/", (c) => serviceErrorResponse(c, new ForbiddenError("No")));
		expect((await app.request("/")).status).toBe(403);
	});
});

describe("a caller limited to one app", () => {
	const list = (ctx: ServiceCtx, serviceId: string | null, errorKind: "job" | null = null) =>
		runOperation(alertOperations.list, ctx, { serviceId, tab: "review", errorKind });

	it("lists and counts only that app's alerts", async () => {
		const all = await list(limited, null);
		expect(all.rows.map((row) => row.id)).toEqual([mine]);
		expect(all.counts).toEqual({ review: 1, acked: 0, resolved: 0, muted: 0 });
		expect(all.otherKinds).toBe(false);
		for (const asked of [await list(limited, "app-b"), await list(limited, null, "job")]) {
			expect(asked.rows).toEqual([]);
			expect(asked.counts.review).toBe(0);
		}
		const none = await list(ctxWith({ apps: [], actions: names }), null);
		expect(none.rows).toEqual([]);
		expect((await list(person, null)).rows).toHaveLength(2);
	});

	it("is offered only that app, and finds nothing of another's", async () => {
		expect((await listServiceOptions(limited)).map((app) => app.id)).toEqual(["app-a"]);
		await expect(runOperation(alertOperations.read, limited, { alertId: theirs })).rejects.toThrow(
			new NotFoundError("Alert not found")
		);
		await expect(getIncident(limited, { incidentId: theirs })).rejects.toThrow(NotFoundError);
		expect(await getIncident(limited, { incidentId: mine })).toMatchObject({ id: mine });
		expect(await runOperation(alertOperations.read, limited, { alertId: mine })).toMatchObject({
			id: mine,
		});
	});

	const saved = async (id: string) => ({
		alert: await env.DB.prepare("SELECT state, muted_until FROM incidents WHERE id = ?")
			.bind(id)
			.first(),
		audit: (await env.DB.prepare("SELECT action FROM audit_log WHERE target = ?").bind(id).all())
			.results,
	});
	const { ack, resolve, undoResolve, mute, unmute, note } = alertOperations;
	const change = (ctx: ServiceCtx, alertId: string) => ({
		ack: () => runOperation(ack, ctx, { alertId }),
		resolve: () => runOperation(resolve, ctx, { alertId }),
		undoResolve: () => runOperation(undoResolve, ctx, { alertId }),
		mute: () => runOperation(mute, ctx, { alertId, for: "1h" }),
		unmute: () => runOperation(unmute, ctx, { alertId }),
	});

	it("changes its own app's alerts and not another's", async () => {
		// Each step is one that would change the alert if the caller could reach it.
		for (const step of ["ack", "mute", "unmute", "resolve", "undoResolve"] as const) {
			const before = await saved(theirs);
			await expect(change(limited, theirs)[step](), step).rejects.toThrow(NotFoundError);
			expect(await saved(theirs), step).toEqual(before);
			expect(await change(limited, mine)[step](), step).toBe(true);
			expect(await change(person, theirs)[step](), step).toBe(true);
		}
	});

	it("adds a note to its own app's alerts and not another's", async () => {
		const notes = async (id: string) =>
			(
				await env.DB.prepare(
					"SELECT actor, body FROM incident_history WHERE incident_id = ? AND kind = 'note'"
				)
					.bind(id)
					.all()
			).results;
		await expect(runOperation(note, limited, { alertId: theirs, text: "no" })).rejects.toThrow(
			NotFoundError
		);
		expect(await notes(theirs)).toEqual([]);
		await runOperation(note, limited, { alertId: mine, text: "yes" });
		expect(await notes(mine)).toEqual([{ actor: "key", body: "yes" }]);
	});

	it("sees another app's title no more than its alerts", async () => {
		await change(person, mine).mute();
		await change(person, theirs).mute();
		expect(await alertTitle(limited, mine, "muted")).toBe("Error in app-a");
		expect(await alertTitle(limited, theirs, "muted")).toBeNull();
		expect(await alertTitle(person, theirs, "muted")).toBe("Error in app-b");
	});
});
