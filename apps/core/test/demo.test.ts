import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { ErrorEventSchema } from "@flarebell/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { demoData } from "../../../scripts/release-assets/demo-data.mjs";
import { DEMO_OPERATIONS } from "../src/admin/demo";
import * as declared from "../src/admin/operations";
import { admin } from "../src/admin/routes";
import { verify } from "../src/admin/verify";
import { api } from "../src/api/routes";
import type { Env } from "../src/env";
import worker from "../src/index";
import { ingest } from "../src/ingest/routes";
import { ForbiddenError } from "../src/services/errors";
import { emails } from "./helpers";

const demo: Env = { ...(env as unknown as Env), PUBLIC_READ_ONLY: "true" };
const now = Math.floor(Date.now() / 1000);
const { sql, objects } = demoData(now);

async function visit(path: string, init: { method?: string } = {}, on: Env = demo) {
	const ctx = createExecutionContext();
	const request = new Request<unknown, IncomingRequestCfProperties>(`${env.PUBLIC_URL}${path}`, {
		headers: { Accept: "text/html" },
		redirect: "manual",
		...init,
	});
	const response = await worker.fetch(request, on, ctx);
	await waitOnExecutionContext(ctx);
	return response;
}

const isOperation = (value: unknown): value is declared.Operation =>
	typeof value === "object" && value !== null && "name" in value && "input" in value;

const OPERATIONS = [
	...new Set(
		Object.values(declared)
			.flatMap((value) => (typeof value === "object" ? Object.values(value) : []))
			.concat(Object.values(declared))
			.filter(isOperation)
	),
];

const WRITES = Object.entries({ "/admin": admin, "/api": api, "/v1": ingest, "/verify": verify })
	.flatMap(([base, { routes }]) =>
		routes.map(({ method, path }) => ({ method, path: base + path }))
	)
	.filter(({ method }) => !["GET", "ALL"].includes(method));

async function fill() {
	await env.DB.batch(sql.map((statement) => env.DB.prepare(statement)));
	for (const [key, value] of Object.entries(objects)) {
		await env.SAMPLES.put(key, JSON.stringify(value));
	}
}

beforeAll(fill);

describe("the public demo", () => {
	it("knows of the operations it has to refuse", () => {
		const names = OPERATIONS.map(({ name }) => name);
		expect(names).toEqual(expect.arrayContaining(["alert.ack", "team.create", "service.delete"]));
		expect(names).toEqual(expect.arrayContaining(DEMO_OPERATIONS));
	});

	it.each(OPERATIONS.filter(({ name }) => !DEMO_OPERATIONS.includes(name)))(
		"refuses $name",
		async (operation) => {
			const ctx = { env: demo, orgId: "default", actor: "visitor", access: "full" } as const;
			await expect(declared.runOperation(operation, ctx, {})).rejects.toThrow(ForbiddenError);
		}
	);

	it("refuses every route that changes something, and leaves the data alone", async () => {
		const rows = () => env.DB.prepare("SELECT * FROM audit_log ORDER BY id").all();
		const before = (await rows()).results;
		expect(WRITES.length).toBeGreaterThan(30);
		for (const { method, path } of WRITES) {
			const response = await visit(path.replace(/:\w+(\{[^}]*\})?/g, "demo-orders"), { method });
			expect(response.status, `${method} ${path}`).toBe(403);
		}
		expect((await rows()).results).toEqual(before);
	});

	it.each([
		"/admin/apps",
		"/admin/apps/demo-shop",
		"/admin/team",
		"/admin/keys",
		"/admin/status",
		"/admin/projektor",
		"/admin/teams",
		"/admin/alerts/demo-orders/ack",
		"/api/v1/alerts",
		"/verify/abc",
	])("has nothing at %s", async (path) => {
		expect((await visit(path)).status).toBe(404);
	});

	it.each(["/admin/alerts", "/admin/alerts?state=acked", "/admin/alerts?state=resolved"])(
		"shows %s without a sign-in, a way to change it, or an address",
		async (path) => {
			const response = await visit(path);
			const page = await response.text();
			expect(response.status).toBe(200);
			expect(page).toContain("This is a demo.");
			expect(page).toContain("A real Flarebell should send email");
			expect(page).not.toContain('method="post"');
			expect(page).not.toMatch(/href="\/admin\/(apps|team|status)/);
			expect(page).not.toContain("@example.com");
		}
	);

	it.each(["demo-orders", "demo-invoices", "demo-reminders", "demo-search", "demo-export"])(
		"shows %s and each email it would have sent",
		async (id) => {
			const page = await (await visit(`/admin/alerts/${id}`)).text();
			expect(page).not.toContain("@example.com");
			expect(page).not.toContain("There is no sample");
			expect(page).toContain("a team member");
			const links = [...page.matchAll(/href="(\/admin\/alerts\/[^"]+\/emails\/[^"]+)"/g)];
			const stored = Object.keys(objects).filter((key) => key.startsWith(`demo/emails/${id}-`));
			expect(links).toHaveLength(stored.length);
			for (const [, href] of links) {
				const email = await visit(href);
				expect(email.status).toBe(200);
				const text = await email.text();
				expect(text).toContain("See the alert");
				expect(text).not.toContain("received late");
				expect(text).not.toContain("/admin/team");
			}
		}
	);

	it("has no page for an email that isn't there", async () => {
		expect((await visit("/admin/alerts/demo-orders/emails/nope")).status).toBe(404);
	});

	it("sends no email while people look around", async () => {
		await emails.reset();
		await visit("/admin/alerts");
		await visit("/admin/alerts/demo-orders");
		expect(await emails.sent()).toEqual([]);
	});

	it("can be filled again, and only touches its own rows", async () => {
		await env.DB.prepare("INSERT INTO teams VALUES ('mine', 'default', 'Mine', 1, 1)").run();
		await fill();
		const count = (table: string) =>
			env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<number>("n");
		expect(await count("teams")).toBe(2);
		expect(await count("incidents")).toBe(5);
	});

	it("holds only samples that an app could have sent", () => {
		for (const [key, value] of Object.entries(objects)) {
			if (key.startsWith("demo/samples/")) {
				expect(ErrorEventSchema.safeParse(value).error, key).toBeUndefined();
			}
		}
	});
});

describe("an ordinary Flarebell", () => {
	it.each([undefined, "", "false", "1"])("still asks for a sign-in with %j", async (value) => {
		const on = { ...demo, PUBLIC_READ_ONLY: value };
		expect((await visit("/admin/alerts", {}, on)).status).toBe(401);
	});
});
