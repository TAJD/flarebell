import {
	createExecutionContext,
	env,
	runDurableObjectAlarm,
	waitOnExecutionContext,
} from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AuditLogRow, RuleRow } from "../src/db/schema";
import worker from "../src/index";
import { getServiceConfig, pickRule } from "../src/rules-cache";
import { notifications, seedService } from "./helpers";

const ISSUER = "https://team.cloudflareaccess.com";
const ORIGIN = "https://flarebell.test";

let token: string;
let counter = 0;

type Form = Record<string, string>;

async function call(path: string, form?: Form, origin: string = ORIGIN) {
	const headers: Record<string, string> = { "Cf-Access-Jwt-Assertion": token };
	if (form) {
		headers["Content-Type"] = "application/x-www-form-urlencoded";
		headers.Origin = origin;
	}
	const ctx = createExecutionContext();
	const res = await worker.fetch(
		new Request(`${ORIGIN}${path}`, {
			method: form ? "POST" : "GET",
			headers,
			body: form && new URLSearchParams(form).toString(),
			redirect: "manual",
		}),
		env,
		ctx
	);
	await waitOnExecutionContext(ctx);
	return { status: res.status, location: res.headers.get("Location"), text: await res.text() };
}

async function app() {
	const id = `settings-${counter++}`;
	await seedService(id);
	return { id, path: `/admin/apps/${id}`, alerts: `/admin/apps/${id}/alerts` };
}

const form = (extra: Form = {}): Form => ({
	when: "repeat",
	count: "5",
	window: "5",
	windowUnit: "minutes",
	ends: "auto",
	quiet: "30",
	quietUnit: "minutes",
	...extra,
});

async function addRule(serviceId: string, columns: Partial<Record<keyof RuleRow, unknown>> = {}) {
	const row = {
		id: crypto.randomUUID(),
		org_id: "default",
		service_id: serviceId,
		created_at: 1,
		updated_at: 1,
		...columns,
	};
	await env.DB.prepare(
		`INSERT INTO rules (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row)
			.map(() => "?")
			.join(", ")})`
	)
		.bind(...Object.values(row))
		.run();
	return row.id as string;
}

const rules = async (serviceId: string) =>
	(
		await env.DB.prepare("SELECT * FROM rules WHERE service_id = ? ORDER BY rowid")
			.bind(serviceId)
			.all<RuleRow>()
	).results;

const audited = async (target: string) =>
	(
		await env.DB.prepare("SELECT * FROM audit_log WHERE target = ? ORDER BY rowid")
			.bind(target)
			.all<AuditLogRow>()
	).results.map(({ action, actor }) => [action, actor]);

beforeAll(async () => {
	const keys = await generateKeyPair("RS256");
	const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256" };
	token = await new SignJWT({ email: "admin@x.test" })
		.setProtectedHeader({ alg: "RS256", kid: "k1" })
		.setIssuer(ISSUER)
		.setAudience("flarebell-admin")
		.setExpirationTime("1h")
		.sign(keys.privateKey);
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
		String(input) === `${ISSUER}/cdn-cgi/access/certs`
			? Response.json({ keys: [jwk] })
			: new Response("down", { status: 500 })
	);
});

afterEach(() => vi.useRealTimers());

describe("the settings for most errors", () => {
	it("shows the default, and creates the rule on the first save", async () => {
		const { id, alerts } = await app();
		const list = await call(alerts);
		expect(list.status).toBe(200);
		expect(list.text).toContain("Alerts after 5 of the same error in 5 minutes.");
		expect((await call(`${alerts}/main`)).text).not.toContain("Remove this group");

		const saved = await call(`${alerts}/main`, form({ when: "first" }));
		expect(saved.status).toBe(303);
		const [rule] = await rules(id);
		expect(saved.location).toBe(`${alerts}?saved=${rule.id}`);
		expect(rule).toMatchObject({ route_pattern: null, error_kind: null, enabled: 1 });
		const after = (await call(saved.location as string)).text;
		expect(after).toContain("Settings saved");
		expect(after).toContain("Most errors: Alerts on the first error.");
		expect(after).toContain("Open alerts follow these settings too.");
		expect(await audited(rule.id)).toEqual([["rule.create", "admin@x.test"]]);

		await call(`${alerts}/main`, form({ ends: "hand" }));
		expect(await rules(id)).toHaveLength(1);
		expect(await audited(rule.id)).toEqual([
			["rule.create", "admin@x.test"],
			["rule.update", "admin@x.test"],
		]);
	});

	it("changes only what the form asks, keeping the rest", async () => {
		const { id, alerts } = await app();
		const ruleId = await addRule(id, {
			params_json: '{"count":7,"windowMin":90}',
			cooldown_min: 90,
			hourly_cap: 3,
			resolve_after_min: 1560,
		});
		const stored = async () => (await rules(id))[0];

		await call(`${alerts}/${ruleId}`, form({ when: "never", ends: "hand", count: "x" }));
		expect(await stored()).toMatchObject({
			enabled: 0,
			auto_resolve: 0,
			params_json: '{"count":7,"windowMin":90}',
			resolve_after_min: 1560,
			cooldown_min: 90,
			hourly_cap: 3,
		});

		await call(`${alerts}/${ruleId}`, form({ when: "first", quiet: "2", quietUnit: "days" }));
		expect(await stored()).toMatchObject({
			enabled: 1,
			auto_resolve: 1,
			params_json: '{"count":1,"windowMin":90}',
			resolve_after_min: 2880,
			cooldown_min: 90,
			hourly_cap: 3,
		});
	});

	it("fills the form with stored values that save back unchanged", async () => {
		const { id, alerts } = await app();
		const ruleId = await addRule(id, {
			params_json: '{"count":7,"windowMin":90}',
			resolve_after_min: 1560,
		});
		const { text } = await call(`${alerts}/${ruleId}`);
		expect(text).toContain('name="window" value="90"');
		expect(text).toContain('<option value="minutes" selected>');
		expect(text).toContain('name="quiet" value="26"');
		expect(text).toContain('<option value="hours" selected>');

		await call(
			`${alerts}/${ruleId}`,
			form({ count: "7", window: "90", quiet: "26", quietUnit: "hours" })
		);
		expect((await rules(id))[0]).toMatchObject({
			params_json: '{"count":7,"windowMin":90}',
			resolve_after_min: 1560,
		});
	});
});

describe("groups for some errors", () => {
	it("are added, changed and removed, with an audit entry for each", async () => {
		const { id, alerts } = await app();
		const added = await call(
			`${alerts}/new`,
			form({ kind: "job", name: " Shop.Workers.* ", count: "3", window: "2", windowUnit: "hours" })
		);
		expect(added.status).toBe(303);
		const [rule] = await rules(id);
		expect(rule).toMatchObject({
			error_kind: "job",
			route_pattern: "Shop.Workers.*",
			params_json: '{"count":3,"windowMin":120}',
		});
		expect((await call(added.location as string)).text).toContain(
			"Jobs named Shop.Workers.*: Alerts after 3 of the same error in 2 hours."
		);

		await call(`${alerts}/${rule.id}`, form({ kind: "", name: "/api/*", when: "never" }));
		expect((await rules(id))[0]).toMatchObject({
			error_kind: null,
			route_pattern: "/api/*",
			enabled: 0,
		});
		const config = await getServiceConfig(env, id);
		expect(config && pickRule(config, "/api/x", "request").enabled).toBe(false);

		const removed = await call(`${alerts}/${rule.id}/delete`, {});
		expect(removed.status).toBe(303);
		expect((await call(removed.location as string)).text).toContain("Group removed.");
		expect(await rules(id)).toEqual([]);
		expect(await audited(rule.id)).toEqual([
			["rule.create", "admin@x.test"],
			["rule.update", "admin@x.test"],
			["rule.delete", "admin@x.test"],
		]);
	});

	it("are listed in the order they're checked, switched-off ones too", async () => {
		const { id, alerts } = await app();
		await addRule(id);
		await addRule(id, { error_kind: "job" });
		await addRule(id, { route_pattern: "/a/*", enabled: 0 });
		await addRule(id, { route_pattern: "/a/b/*" });
		await addRule(id, { route_pattern: "/a/b/*", error_kind: "page" });
		await addRule(id, { route_pattern: "/z" });
		const { text } = await call(alerts);
		expect([...text.matchAll(/<h3>(.*?)<\/h3>/g)].map((m) => m[1])).toEqual([
			"Errors named /z",
			"Pages named /a/b/*",
			"Errors named /a/b/*",
			"Errors named /a/*",
			"Jobs",
		]);
		expect(text).toContain("<p>Never alerts.");
		expect(text.indexOf("Most errors")).toBeLessThan(text.indexOf("Errors named /z"));
	});

	it("refuses a second group for the same errors, and links to the first", async () => {
		const { id, alerts } = await app();
		const first = await addRule(id, { route_pattern: "Shop.Workers.*", error_kind: "job" });
		const other = await addRule(id, { error_kind: "page" });
		for (const path of [`${alerts}/new`, `${alerts}/${other}`]) {
			const { status, text } = await call(
				path,
				form({ kind: "job", name: "Shop.Workers.*", count: "9" })
			);
			expect(status).toBe(409);
			expect(text).toContain("There is already a group for jobs named Shop.Workers.*.");
			expect(text).toContain(`<a href="${alerts}/${first}">Change that group instead</a>`);
			expect(text).toContain('name="count" value="9"');
		}
		expect(await rules(id)).toHaveLength(2);
		const kinds = await call(`${alerts}/new`, form({ kind: "page", name: "" }));
		expect(kinds.text).toContain("There is already a group for pages.");
	});

	it("keeps what was typed, with each error beside its field", async () => {
		const { id, alerts } = await app();
		const { status, text } = await call(
			`${alerts}/new`,
			form({ kind: "", name: "", count: "none", window: "2", windowUnit: "days", quiet: "0" })
		);
		expect(status).toBe(422);
		for (const field of ["kind", "count", "window", "quiet"]) {
			expect(text).toContain(`id="${field}-error"`);
			expect(text).toContain(`<a href="#${field}">`);
		}
		expect(text).toContain('name="count" value="none"');
		expect(text).toContain("Choose a kind of error, give a name, or both.");

		const star = await call(`${alerts}/new`, form({ name: "/a*b" }));
		expect(star.status).toBe(422);
		expect(star.text).toContain("* may only come at the end");
		expect(star.text).toContain('value="/a*b"');

		const unchosen = await call(`${alerts}/main`, form({ when: "", ends: "" }));
		expect(unchosen.text).toContain("Choose when to alert.");
		expect(unchosen.text).toContain("Choose when an alert ends.");
		expect(await rules(id)).toEqual([]);
	});

	it("turns away another site's post on every form", async () => {
		const { id, alerts } = await app();
		const ruleId = await addRule(id, { error_kind: "job" });
		const before = await rules(id);
		for (const path of ["main", "new", ruleId, `${ruleId}/delete`]) {
			const res = await call(`${alerts}/${path}`, form({ kind: "page" }), "https://evil.example");
			expect(res.status, path).toBe(403);
		}
		expect(await rules(id)).toEqual(before);
	});

	it("says what isn't there, and won't remove the settings for most errors", async () => {
		const { id, alerts } = await app();
		const main = await addRule(id);
		const elsewhere = await addRule((await app()).id, { error_kind: "job" });
		expect((await call("/admin/apps/gone/alerts")).status).toBe(404);
		expect((await call("/admin/apps/gone/alerts/main", form())).status).toBe(404);
		expect((await call(`${alerts}/${elsewhere}`)).status).toBe(404);
		expect((await call(`${alerts}/${elsewhere}`, form({ kind: "page" }))).status).toBe(404);
		expect((await call(`${alerts}/${elsewhere}/delete`, {})).status).toBe(404);
		expect((await call(`${alerts}/${main}/delete`, {})).status).toBe(404);
		expect(await rules(id)).toHaveLength(1);
	});
});

describe("an app's page", () => {
	it("says how many groups there are and links to them", async () => {
		const { id, path, alerts } = await app();
		await addRule(id, { params_json: '{"count":1,"windowMin":5}' });
		const one = (await call(path)).text;
		expect(one).toContain(
			"<dd>Alerts on the first error. Ends after 30 minutes without an error.</dd>"
		);
		expect(one).toContain(`href="${alerts}">Change alert settings</a>`);

		await addRule(id, { error_kind: "job" });
		expect((await call(path)).text).toContain("<br>And 1 group for some errors.</dd>");
		await addRule(id, { error_kind: "page", enabled: 0 });
		expect((await call(path)).text).toContain("<br>And 2 groups for some errors.</dd>");
	});
});

describe("an alert that is already open", () => {
	it("follows settings saved on the page", async () => {
		const { id, alerts } = await app();
		vi.useFakeTimers({ toFake: ["Date"] });
		const stub = env.INCIDENT.getByName(`${id}:fp`);
		await stub.record({
			incident: {
				orgId: "default",
				serviceId: id,
				serviceName: id,
				environment: "production",
				fingerprint: "fp",
				title: "TypeError in GET /x",
			},
			// An alert with no route keeps the rule it was saved with.
			route: "/x",
			rule: {
				count: 1,
				windowMin: 5,
				cooldownMin: 30,
				resolveAfterMin: 30,
				hourlyCap: 20,
				enabled: true,
			},
			muted: false,
			events: [{ count: 1, timestamp: Math.floor(Date.now() / 1000) }],
		});
		await notifications.reset();

		await call(`${alerts}/main`, form({ when: "first", ends: "hand" }));
		vi.setSystemTime(Date.now() + 31 * 60_000);
		await runDurableObjectAlarm(stub);
		expect((await notifications.sent()).map((m) => m.transition)).not.toContain("resolved");
		const state = await env.DB.prepare("SELECT state FROM incidents WHERE service_id = ?")
			.bind(id)
			.first<{ state: string }>();
		expect(state?.state).toBe("open");
	});
});
