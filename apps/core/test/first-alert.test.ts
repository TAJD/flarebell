import { env } from "cloudflare:test";
import { type ErrorEventInput, ErrorEventSchema, fingerprint } from "@flarebell/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import migration from "../migrations/0025_first_alert.sql?raw";
import { recordEvents } from "../src/consumer";
import type { Env } from "../src/env";
import { incidentName } from "../src/incident-types";
import { renderAlert } from "../src/notifier/render";
import { notifications, seedAlert, seedService } from "./helpers";

let nextApp = 0;

async function newApp(rule?: { count?: number; enabled?: 0 | 1 }): Promise<string> {
	const id = `new-${nextApp++}`;
	await seedService(id);
	await env.DB.prepare("UPDATE services SET first_alert = NULL WHERE id = ?").bind(id).run();
	if (rule) {
		await env.DB.prepare(
			`INSERT INTO rules (id, org_id, service_id, params_json, enabled, created_at, updated_at)
			VALUES (?1, 'default', ?1, ?2, ?3, 1, 1)`
		)
			.bind(id, JSON.stringify({ count: rule.count ?? 5, windowMin: 5 }), rule.enabled ?? 1)
			.run();
	}
	return id;
}

const seconds = () => Math.floor(Date.now() / 1000);

const event = (service: string, message = "boom", extra: Partial<ErrorEventInput> = {}) =>
	ErrorEventSchema.parse({
		service,
		method: "GET",
		status: 500,
		route: "/orders/:id",
		timestamp: seconds(),
		error: { name: "TypeError", message },
		...extra,
	});

const report = (...events: ReturnType<typeof event>[]) => recordEvents(env, events);

const alertOf = async (e: ReturnType<typeof event>) =>
	env.INCIDENT.getByName(incidentName("default", e.service, e.environment, await fingerprint(e)));

const states = async (app: string) =>
	(
		await env.DB.prepare("SELECT state FROM incidents WHERE service_id = ? ORDER BY state")
			.bind(app)
			.all<{ state: string }>()
	).results.map(({ state }) => state);

beforeEach(() => notifications.reset());
afterEach(() => void vi.restoreAllMocks());

describe("a new app's first error", () => {
	it("opens an alert at once, and the email says why", async () => {
		const app = await newApp();
		await report(event(app));
		const [sent, ...rest] = await notifications.sent();
		expect(rest).toEqual([]);
		expect(sent).toMatchObject({ transition: "open", incident: { count: 1 } });
		const { text } = renderAlert(sent, { id: "t", name: "Shop" }, "https://flarebell.example.com");
		expect(text).toContain(
			`This is ${app}'s first error, so we've sent it to show that alerts work. From now on, you'll get an alert after 5 of the same error in 5 minutes.`
		);
		expect(await states(app)).toEqual(["open"]);
	});

	it("leaves the next error to the rule", async () => {
		const app = await newApp();
		await report(event(app));
		await report(event(app, "another"));
		expect(await states(app)).toEqual(["observing", "open"]);
		await report(event(app, "another", { count: 4 }));
		const [, second] = await notifications.sent();
		expect(second).toMatchObject({ transition: "open", incident: { count: 5 } });
		expect(second.firstError).toBeUndefined();
	});

	it("is one error, when several arrive in one batch and in others at the same moment", async () => {
		const app = await newApp();
		const batch = (n: number) => ["a", "b", "c"].map((name) => event(app, `${name}-${n}`));
		await Promise.all([report(...batch(1)), report(...batch(2)), report(...batch(3))]);
		expect(await notifications.sent()).toHaveLength(1);
		expect((await states(app)).filter((state) => state === "open")).toHaveLength(1);
	});

	it("isn't used up by an environment that doesn't send alerts", async () => {
		const app = await newApp();
		await report(event(app, "boom", { environment: "staging" }));
		expect(await notifications.sent()).toEqual([]);
		await report(event(app));
		expect(await notifications.sent()).toMatchObject([{ firstError: { count: 5 } }]);
	});

	it("opens nothing for errors that are set never to alert", async () => {
		const app = await newApp({ enabled: 0 });
		await report(event(app));
		expect(await notifications.sent()).toEqual([]);
		expect(await states(app)).toEqual(["observing"]);
	});

	it("isn't explained if the rule would have opened the alert anyway", async () => {
		const app = await newApp({ count: 2 });
		await report(event(app, "boom", { count: 2 }));
		await report(event(app, "another"));
		const sent = await notifications.sent();
		expect(sent).toHaveLength(1);
		expect(sent[0].firstError).toBeUndefined();
	});

	it("is still the first when it has to be sent again", async () => {
		const app = await newApp();
		const [first, other] = [event(app), event(app, "another")];
		vi.spyOn(console, "error").mockImplementation(() => {});
		const INCIDENT = {
			getByName: () => ({ record: () => Promise.reject(new Error("object unavailable")) }),
		} as unknown as Env["INCIDENT"];
		expect(await recordEvents({ ...env, INCIDENT }, [first])).toEqual([false]);
		await report(other);
		expect(await notifications.sent()).toEqual([]);
		await report(first);
		expect(await notifications.sent()).toMatchObject([{ firstError: { count: 5 } }]);
	});

	it("doesn't open its alert again once that has ended", async () => {
		const app = await newApp();
		const first = event(app);
		await report(first);
		await (await alertOf(first)).resolve("someone@example.com");
		await report(first);
		await report(event(app, "boom", { timestamp: first.timestamp + 1 }));
		expect(await notifications.sent()).toHaveLength(1);
		expect(await states(app)).toEqual(["resolved"]);
	});

	it("is recorded even if the database can't say whether it's the first", async () => {
		const app = await newApp();
		vi.spyOn(console, "error").mockImplementation(() => {});
		const DB = new Proxy(env.DB, {
			get: (target, prop) =>
				prop === "batch"
					? () => Promise.reject(new Error("D1 is down"))
					: Reflect.get(target, prop).bind(target),
		});
		expect(await recordEvents({ ...env, DB }, [event(app)])).toEqual([true]);
		expect(await states(app)).toEqual(["observing"]);
		await report(event(app, "another"));
		expect(await notifications.sent()).toHaveLength(1);
	});
});

it("treats an app that reported before the upgrade as having had its first alert", async () => {
	const [heard, alerted, silent] = [await newApp(), await newApp(), await newApp()];
	await env.DB.prepare("UPDATE services SET last_heard_at = 5 WHERE id = ?").bind(heard).run();
	await seedAlert(alerted);
	await env.DB.prepare(migration.slice(migration.indexOf("UPDATE"))).run();
	await notifications.reset();
	for (const app of [heard, alerted, silent]) await report(event(app));
	expect(await notifications.sent()).toMatchObject([{ incident: { serviceId: silent } }]);
});
