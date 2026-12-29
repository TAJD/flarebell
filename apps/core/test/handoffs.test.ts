// Sending an alert to an agent as a Projektor ticket. No test calls a real Projektor: the
// outbound fetch is replaced by one that answers in the shapes of Projektor's MCP route.

import {
	createExecutionContext,
	env,
	runDurableObjectAlarm,
	runInDurableObject,
	waitOnExecutionContext,
} from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { incidentName } from "../src/incident-types";
import worker from "../src/index";
import { projektorConfig } from "../src/notifier/projektor";
import { DEFAULT_RULE } from "../src/rules-cache";
import { cleanUp } from "../src/services/retention";
import { ahead, notifications, runDue, seedAlert, seedService } from "./helpers";

const ORIGIN = "https://flarebell.test";
const ISSUER = "https://team.cloudflareaccess.com";
const MCP = "https://projektor.example/mcp/ws-1";
const TOKEN = "pk_TOKENMARKER";
const CLIENT_SECRET = "SECRETMARKER";
const THEIRS = "PROJEKTORWORDS";
const CONNECTED = {
	PROJEKTOR_MCP_URL: MCP,
	PROJEKTOR_TOKEN: TOKEN,
	PROJEKTOR_ACCESS_CLIENT_ID: "client.access",
	PROJEKTOR_ACCESS_CLIENT_SECRET: CLIENT_SECRET,
};

interface Call {
	tool: string;
	args: Record<string, unknown>;
	headers: Headers;
	redirect?: string;
}

type Answer = (args: Record<string, unknown>) => Response | Promise<Response>;

const rpc = (body: object, status = 200) =>
	Response.json({ jsonrpc: "2.0", id: 1, ...body }, { status });
const content = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const ok = (value: unknown) => rpc({ result: content(value) });
const toolError = () =>
	rpc({
		result: { ...content({ error: { code: "validation", message: THEIRS } }), isError: true },
	});
const rpcError = (code: number, status = 200) =>
	rpc({ error: { code, message: `${THEIRS} ${TOKEN}` } }, status);
const timedOut: Answer = () => {
	throw new DOMException(THEIRS, "TimeoutError");
};

const HOOK = "https://hooks.example/a";

const calls: Call[] = [];
const hooked: string[] = [];
const answers: Record<string, Answer> = {};
let filed = 0;
const called = (tool: string) => calls.filter((c) => c.tool === tool);

let token: string;
let settings: Partial<Env>;
let nextApp = 0;
const advance = (by: number) => vi.setSystemTime(Date.now() + by * 1000);

beforeAll(async () => {
	const keys = await generateKeyPair("RS256");
	const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256" };
	token = await new SignJWT({ email: "admin@x.test" })
		.setProtectedHeader({ alg: "RS256", kid: "k1" })
		.setIssuer(ISSUER)
		.setAudience("flarebell-admin")
		.setExpirationTime("1000d")
		.sign(keys.privateKey);
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = String(input);
		if (url === `${ISSUER}/cdn-cgi/access/certs`) return Response.json({ keys: [jwk] });
		if (url === HOOK) {
			hooked.push(JSON.parse(String(init?.body)).type);
			return new Response(null, { status: 204 });
		}
		expect(url).toBe(MCP);
		const { method, params } = JSON.parse(String(init?.body));
		expect(method).toBe("tools/call");
		calls.push({
			tool: params.name,
			args: params.arguments,
			headers: new Headers(init?.headers),
			redirect: init?.redirect,
		});
		return answers[params.name](params.arguments);
	});
});

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(ahead());
	calls.length = 0;
	hooked.length = 0;
	filed = 0;
	settings = CONNECTED;
	answers.list_projects = () => ok([{ key: "OPS" }, { key: "FB" }]);
	answers.search_issues = () => ok({ items: [] });
	answers.create_issue = () => ok({ id: crypto.randomUUID(), number: ++filed, rank: "a0" });
});
afterEach(async () => {
	vi.useRealTimers();
	await env.DB.prepare("DELETE FROM handoff_settings").run();
});

async function send(path: string, values?: Record<string, string>, ctx = createExecutionContext()) {
	const res = await worker.fetch(
		new Request(`${ORIGIN}${path}`, {
			method: values ? "POST" : "GET",
			headers: {
				"Cf-Access-Jwt-Assertion": token,
				...(values && { "Content-Type": "application/x-www-form-urlencoded", Origin: ORIGIN }),
			},
			body: values && new URLSearchParams(values).toString(),
			redirect: "manual",
		}),
		{ ...env, ...settings } as Env,
		ctx
	);
	return { status: res.status, location: res.headers.get("Location"), text: await res.text() };
}

async function call(path: string, values?: Record<string, string>) {
	const ctx = createExecutionContext();
	const res = await send(path, values, ctx);
	await waitOnExecutionContext(ctx);
	return res;
}

/** An app with a project of its own. */
async function app(project: string | null = "FB") {
	const id = `handoff-${nextApp++}`;
	await seedService(id);
	await env.DB.prepare(
		"UPDATE services SET projektor_project = ? WHERE org_id = 'default' AND id = ?"
	)
		.bind(project, id)
		.run();
	return id;
}

const alertPage = async (id: string) => (await call(`/admin/alerts/${id}`)).text;
const press = (id: string) => call(`/admin/alerts/${id}/agent`, {});
const row = (id: string) =>
	env.DB.prepare("SELECT * FROM handoffs WHERE org_id = 'default' AND incident_id = ?")
		.bind(id)
		.first<{ id: string; status: string; ref: string | null; attempts: number }>();
const projectOf = async (service: string) =>
	(
		await env.DB.prepare(
			"SELECT projektor_project AS p FROM services WHERE org_id = 'default' AND id = ?"
		)
			.bind(service)
			.first<{ p: string | null }>()
	)?.p;
const audit = async (target: string) =>
	(
		await env.DB.prepare(
			"SELECT action, detail_json FROM audit_log WHERE org_id = 'default' AND target = ?"
		)
			.bind(target)
			.all<{ action: string; detail_json: string }>()
	).results;

describe("the connection", () => {
	const config = (changes: Partial<Env>) => projektorConfig({ ...CONNECTED, ...changes } as Env);

	it("is off without both settings, or with half of the Access pair", () => {
		expect(config({})).toBeDefined();
		expect(config({ PROJEKTOR_MCP_URL: undefined })).toBeUndefined();
		expect(config({ PROJEKTOR_TOKEN: undefined })).toBeUndefined();
		expect(config({ PROJEKTOR_ACCESS_CLIENT_ID: undefined })).toBeUndefined();
		expect(config({ PROJEKTOR_ACCESS_CLIENT_SECRET: undefined })).toBeUndefined();
		expect(
			config({ PROJEKTOR_ACCESS_CLIENT_ID: "", PROJEKTOR_ACCESS_CLIENT_SECRET: "" })?.access
		).toBeUndefined();
	});

	it("takes only https, or http on this machine", () => {
		for (const url of ["http://projektor.example/mcp/w", "ftp://projektor.example", "nonsense"]) {
			expect(config({ PROJEKTOR_MCP_URL: url }), url).toBeUndefined();
		}
		expect(config({ PROJEKTOR_MCP_URL: "http://localhost:8787/mcp/w" })).toBeDefined();
	});

	it("says what to set, and offers nothing else", async () => {
		const service = await app();
		const id = await seedAlert(service);
		settings = {};
		expect(await alertPage(id)).not.toContain("Send to agent");
		const setup = (await call(`/admin/apps/${service}`)).text;
		expect(setup).toContain("PROJEKTOR_MCP_URL");
		expect(setup).not.toContain('name="project"');
		const page = (await call("/admin/projektor")).text;
		expect(page).toContain("PROJEKTOR_MCP_URL");
		expect(page).not.toContain("Sending is running.");
		expect(page).not.toContain('class="switch"');
		await env.DB.prepare("INSERT INTO handoff_settings VALUES ('default', 1)").run();
		const stopped = (await call("/admin/projektor")).text;
		expect(stopped).toContain("Sending is stopped.");
		expect(stopped).toContain("Start sending");
		await press(id);
		expect(calls).toEqual([]);
	});
});

describe("an app's project", () => {
	const save = (service: string, project: string) =>
		call(`/admin/apps/${service}/projektor`, { project });

	it("is saved in capitals once Projektor answers for it", async () => {
		const service = await app(null);
		const res = await save(service, " fb ");
		expect(res.location).toBe(`/admin/apps/${service}?saved=project`);
		expect(calls).toMatchObject([{ tool: "list_projects", args: { writable: true } }]);
		expect(await projectOf(service)).toBe("FB");
		const page = (await call(res.location as string)).text;
		expect(page).toContain("Project saved.");
		expect(page).toContain('value="FB"');
		expect(await audit(service)).toEqual([
			{ action: "handoff.set_project", detail_json: '{"project":"FB"}' },
		]);
	});

	it("is cleared without asking Projektor", async () => {
		const service = await app();
		await save(service, "");
		expect(await projectOf(service)).toBeNull();
		expect(calls).toEqual([]);
	});

	it("is not saved unless the token can write to it", async () => {
		const service = await app(null);
		const absent = await save(service, "NOPE");
		expect(absent.status).toBe(422);
		expect(absent.text).toContain(
			"Not saved: Projektor has no project NOPE that this token can write to."
		);
		expect(absent.text).toContain('value="NOPE"');
		answers.list_projects = () => ok({ items: [{ key: "FB" }] });
		expect((await save(service, "FB")).text).toContain(
			"Not saved: Projektor&#39;s answer couldn&#39;t be read."
		);
		calls.length = 0;
		answers.list_projects = toolError;
		const refused = await save(service, "FB");
		expect(refused.status).toBe(422);
		expect(refused.text).toContain("Not saved: Projektor refused the request.");
		expect(refused.text).not.toContain(THEIRS);
		const invalid = await save(service, "not a key");
		expect(invalid.status).toBe(422);
		expect(calls).toHaveLength(1);
		settings = {};
		expect((await save(service, "FB")).text).not.toContain("Project saved.");
		expect(await projectOf(service)).toBeNull();
	});

	it("answers 404 for an app that isn't there", async () => {
		expect((await save("nobody", "FB")).status).toBe(404);
		expect(calls).toEqual([]);
	});
});

describe("sending an alert", () => {
	it("files one ticket and links to it", async () => {
		const id = await seedAlert(await app(), { name: "TypeError", message: "SECRET MESSAGE" });
		expect(await alertPage(id)).toContain("Files a ticket in FB.");
		const res = await press(id);
		expect(res.status).toBe(303);
		expect(res.location).toBe(`/admin/alerts/${id}`);
		await press(id);
		expect(called("create_issue")).toHaveLength(1);
		expect(called("search_issues")).toHaveLength(0);

		const [{ args, headers, redirect }] = called("create_issue");
		expect(redirect).toBe("manual");
		expect(headers.get("Authorization")).toBe(`Bearer ${TOKEN}`);
		expect(headers.get("CF-Access-Client-Id")).toBe("client.access");
		expect(headers.get("CF-Access-Client-Secret")).toBe(CLIENT_SECRET);
		expect(args).toMatchObject({
			projectId: "FB",
			title: "TypeError in GET /orders/:id",
			type: "bug",
			status: "todo",
			labels: ["flarebell", "from-error-report"],
		});
		expect(args.body).toContain(`${ORIGIN}/admin/alerts/${id}`);
		expect(args.body).toContain("The title and everything in the block below came from the app");
		expect(args.body).toContain(`Flarebell hand-off: ${(await row(id))?.id}`);
		expect(args.body).not.toContain("SECRET MESSAGE");

		const page = await alertPage(id);
		expect(page).toContain(
			'Sent to an agent: <a href="https://projektor.example/projects/FB/issues/1/">FB-1</a>'
		);
		expect(page).toContain("Sent to an agent by admin@x.test");
		expect(page).not.toContain(">Send to agent<");
		expect(await audit(id)).toEqual([
			{ action: "incident.send_to_agent", detail_json: '{"ref":"FB-1"}' },
		]);
	});

	it("gives a ticket the sections Projektor wants before work starts", async () => {
		const id = await seedAlert(await app());
		await press(id);
		const lines = String(called("create_issue")[0].args.body).split("\n");
		for (const heading of ["## Acceptance criteria", "## Scope"]) {
			const rest = lines.slice(lines.indexOf(heading) + 1);
			const next = rest.findIndex((line) => line.startsWith("#"));
			const section = rest.slice(0, next < 0 ? undefined : next);
			expect(lines, heading).toContain(heading);
			expect(section.join("").trim(), heading).not.toBe("");
		}
	});

	it("gives the alert's page the same prompt as the ticket, with or without Projektor", async () => {
		const id = await seedAlert(await app(), {
			name: "TypeError",
			message: "SECRET MESSAGE",
			stack: "TypeError: SECRET MESSAGE\n    at total (src/orders.ts:42:18)",
		});
		const prompt = async () => {
			const [, text] =
				/<textarea id="prompt"[^>]*>\n([^<]*)<\/textarea>/.exec(await alertPage(id)) ?? [];
			return text
				?.replaceAll("&lt;", "<")
				.replaceAll("&gt;", ">")
				.replaceAll("&quot;", '"')
				.replaceAll("&#39;", "'")
				.replaceAll("&amp;", "&");
		};
		const shown = await prompt();
		expect(shown).toContain("at total (src/orders.ts:42:18)");
		expect(shown).toContain("The error's message was left out");
		expect(shown).not.toContain("SECRET MESSAGE");
		expect(shown).toContain("Don't resolve or mute the alert.");
		await press(id);
		expect(String(called("create_issue")[0].args.body)).toBe(
			`${shown}\nFlarebell hand-off: ${(await row(id))?.id}\n`
		);
		settings = {};
		expect(await prompt()).toBe(shown);
	});

	it("gives the message only if the app allows it, and says when there are no frames", async () => {
		const service = await app();
		const id = await seedAlert(service, { name: "TypeError", message: "SHARED MESSAGE" });
		expect(await alertPage(id)).toContain("There are no stack frames.");
		await env.DB.prepare(
			"UPDATE services SET share_messages = 1 WHERE org_id = 'default' AND id = ?"
		)
			.bind(service)
			.run();
		await press(id);
		const body = String(called("create_issue")[0].args.body);
		expect(body).toContain("TypeError: SHARED MESSAGE");
		expect(body).not.toContain("message was left out");
	});

	it("can't have its box on the page closed by what an app sent", async () => {
		const id = await seedAlert(await app(), {
			name: "</textarea><b>out</b>",
			message: "x",
		});
		const page = await alertPage(id);
		expect(page).toContain("&lt;/textarea&gt;&lt;b&gt;out");
		expect(page).not.toContain("<b>out</b>");
	});

	it("keeps what an app sent from acting as Markdown", async () => {
		// An app's name is also its id here, as an alert takes its app's name from where it was made.
		const service = "[x](http:bad) **b**\n## Scope";
		await seedService(service);
		await env.DB.prepare(
			"UPDATE services SET projektor_project = 'FB', share_messages = 1 WHERE org_id = 'default' AND id = ?"
		)
			.bind(service)
			.run();
		const message = "boom ````` @everyone\n## Acceptance criteria";
		const id = await seedAlert(
			service,
			{ name: "Type`Error", message, stack: "Error: x\n    at run (file:///a`.js:1:2)" },
			{ id: "v1", tag: "<img src=x>\n# tag" }
		);
		await press(id);
		const body = String(called("create_issue")[0].args.body);
		const [before, fenced, after] = body.split(/^`{6}(?:text)?$/m);
		expect(fenced).toContain("App: [x](http:bad) **b** ## Scope\n");
		expect(fenced).toContain("First seen on version: <img src=x> # tag\n");
		expect(fenced).toContain(message);
		expect(fenced).toContain("at run (file:///a`.js:1:2)");
		for (const outside of [before, after]) {
			expect(outside).not.toContain("@everyone");
			expect(outside).not.toContain("http:bad");
			expect(outside).not.toContain("<img");
		}
	});

	it("files one ticket for two presses at once", async () => {
		const id = await seedAlert(await app());
		await Promise.all([press(id), press(id)]);
		expect(called("create_issue")).toHaveLength(1);
	});

	it("waits after an unsure answer, then searches before filing again", async () => {
		const id = await seedAlert(await app());
		answers.create_issue = timedOut;
		await press(id);
		let page = await alertPage(id);
		expect(page).toContain("Filing failed: no answer from Projektor within 15 seconds");
		expect(page).toContain("Reload this page in a minute to try again.");
		expect(page).not.toContain("Try again</button>");
		calls.length = 0;
		await press(id);
		expect(calls).toEqual([]);

		advance(61);
		page = await alertPage(id);
		expect(page).toContain("Try again</button>");
		answers.search_issues = () => ok({ items: [{ ref: "FB-7", title: "t" }] });
		await press(id);
		expect(calls).toMatchObject([
			{ tool: "search_issues", args: { query: (await row(id))?.id, projectId: "FB" } },
		]);
		expect(await row(id)).toMatchObject({ status: "filed", ref: "FB-7", attempts: 2 });
	});

	it("files when the search finds nothing, in the project of the first press", async () => {
		const service = await app();
		const id = await seedAlert(service);
		answers.create_issue = timedOut;
		await press(id);
		advance(61);
		await env.DB.prepare(
			"UPDATE services SET projektor_project = 'NEW' WHERE org_id = 'default' AND id = ?"
		)
			.bind(service)
			.run();
		expect(await alertPage(id)).toContain("Files a ticket in FB.");
		calls.length = 0;
		answers.create_issue = () => ok({ id: "i", number: 3 });
		await press(id);
		expect(calls.map((c) => c.tool)).toEqual(["search_issues", "create_issue"]);
		expect(called("create_issue")[0].args.projectId).toBe("FB");
		expect(await row(id)).toMatchObject({ status: "filed", ref: "FB-3" });
	});

	it("can be pressed again at once after a refusal", async () => {
		const id = await seedAlert(await app());
		answers.create_issue = toolError;
		await press(id);
		expect(await alertPage(id)).toContain("Filing failed: Projektor refused the request");
		answers.create_issue = () => ok({ id: "i", number: 4 });
		await press(id);
		expect(await row(id)).toMatchObject({ status: "filed", ref: "FB-4", attempts: 2 });
	});

	it("keeps a ticket whose answer comes after a later press has failed", async () => {
		const id = await seedAlert(await app());
		let answer: (res: Response) => void = () => {};
		answers.create_issue = () =>
			new Promise<Response>((resolve) => {
				answer = resolve;
			});
		const ctx = createExecutionContext();
		const first = send(`/admin/alerts/${id}/agent`, {}, ctx);
		await vi.waitFor(() => expect(called("create_issue")).toHaveLength(1));
		expect(await alertPage(id)).toContain("Being sent.");

		advance(61);
		const held = answer;
		answers.create_issue = toolError;
		await press(id);
		expect(await row(id)).toMatchObject({ status: "failed", attempts: 2 });

		held(ok({ id: "i", number: 9 }));
		await first;
		await waitOnExecutionContext(ctx);
		expect(await row(id)).toMatchObject({ status: "filed", ref: "FB-9" });
	});

	it("doesn't let a late failure undo a ticket", async () => {
		const id = await seedAlert(await app());
		let answer: (res: Response) => void = () => {};
		answers.create_issue = () =>
			new Promise<Response>((resolve) => {
				answer = resolve;
			});
		const ctx = createExecutionContext();
		const first = send(`/admin/alerts/${id}/agent`, {}, ctx);
		await vi.waitFor(() => expect(called("create_issue")).toHaveLength(1));
		advance(61);
		const held = answer;
		answers.search_issues = () => ok({ items: [{ ref: "FB-2" }] });
		await press(id);
		held(toolError());
		await first;
		await waitOnExecutionContext(ctx);
		expect(await row(id)).toMatchObject({ status: "filed", ref: "FB-2" });
		expect(await audit(id)).toHaveLength(1);
	});

	it("doesn't hold up the alerts of an app while Projektor hangs", async () => {
		const service = await app();
		const id = await seedAlert(service);
		answers.create_issue = () => new Promise<Response>(() => {});
		send(`/admin/alerts/${id}/agent`, {});
		await vi.waitFor(() => expect(called("create_issue")).toHaveLength(1));
		await notifications.reset();
		await seedAlert(service);
		expect(await notifications.sent()).toHaveLength(1);
	});

	it.each<[string, Answer, string]>([
		[
			"no connection",
			() => Promise.reject(new TypeError(THEIRS)),
			"couldn&#39;t connect to Projektor",
		],
		["a timeout", timedOut, "no answer from Projektor within 15 seconds"],
		[
			"401",
			() => new Response(THEIRS, { status: 401 }),
			"Projektor or Cloudflare Access refused Flarebell&#39;s credentials, which may have expired",
		],
		[
			"403",
			() => rpcError(-32003, 403),
			"Projektor or Cloudflare Access refused Flarebell&#39;s credentials, which may have expired",
		],
		[
			"a scope error",
			() => rpcError(-32003),
			"Projektor or Cloudflare Access refused Flarebell&#39;s credentials, which may have expired",
		],
		[
			"a redirect",
			() => new Response(null, { status: 302, headers: { Location: "https://x.test" } }),
			"Cloudflare Access turned Flarebell away",
		],
		["404", () => new Response(THEIRS, { status: 404 }), "Projektor answered 404"],
		["500", () => new Response(THEIRS, { status: 500 }), "Projektor answered 500"],
		["bad input", () => rpcError(-32602), "Projektor refused the request"],
		["its own failure", () => rpcError(-32603), "Projektor reported an error"],
		["its internal error", () => rpcError(-32000), "Projektor reported an error"],
		["no JSON", () => new Response(THEIRS), "Projektor&#39;s answer couldn&#39;t be read"],
		["no number", () => ok({ id: THEIRS }), "Projektor&#39;s answer couldn&#39;t be read"],
		["no content", () => rpc({ result: {} }), "Projektor&#39;s answer couldn&#39;t be read"],
	])("says what happened after %s, and nothing of the token", async (_, answer, reason) => {
		const logs = (["log", "warn", "error"] as const).map((level) => vi.spyOn(console, level));
		const id = await seedAlert(await app());
		answers.create_issue = answer;
		await press(id);
		const page = await alertPage(id);
		expect(page).toContain(`Filing failed: ${reason}`);
		const stored = JSON.stringify([await row(id), await audit(id)]);
		const logged = JSON.stringify(logs.flatMap((spy) => spy.mock.calls));
		for (const kept of [page, stored, logged]) {
			expect(kept).not.toContain(TOKEN);
			expect(kept).not.toContain(CLIENT_SECRET);
			expect(kept).not.toContain(THEIRS);
		}
		for (const spy of logs) spy.mockRestore();
	});

	it.each<[string, Answer]>([
		["that fails", toolError],
		["with no items", () => ok(null)],
		["with a ref of another project", () => ok({ items: [{ ref: "XX-1" }] })],
	])("files nothing after a search %s", async (_, answer) => {
		const id = await seedAlert(await app());
		answers.create_issue = timedOut;
		await press(id);
		advance(61);
		calls.length = 0;
		answers.search_issues = answer;
		await press(id);
		expect(called("create_issue")).toHaveLength(0);
		expect((await row(id))?.status).not.toBe("filed");
	});

	it("stops at ten new alerts an app in a day", async () => {
		const service = await app();
		const ids: string[] = [];
		for (let i = 0; i < 11; i++) ids.push(await seedAlert(service));
		answers.create_issue = toolError;
		await press(ids[0]);
		answers.create_issue = () => ok({ id: "i", number: ++filed });
		for (const id of ids.slice(1, 10)) await press(id);
		calls.length = 0;
		await press(ids[10]);
		expect(calls).toEqual([]);
		expect(await alertPage(ids[10])).toContain("has sent 10 alerts to an agent today");
		// A retry is not a new alert.
		await press(ids[0]);
		expect((await row(ids[0]))?.status).toBe("filed");
		advance(86_400);
		await press(ids[10]);
		expect((await row(ids[10]))?.status).toBe("filed");
	});

	it("goes back to the alert after a dropped sign-in", async () => {
		const id = await seedAlert(await app());
		const res = await call(`/admin/alerts/${id}/agent`);
		expect(res.location).toBe(`/admin/alerts/${id}?notice=signin`);
		expect(calls).toEqual([]);
	});

	it("answers 404 for an alert that isn't there", async () => {
		expect((await press("nothing")).status).toBe(404);
		expect(calls).toEqual([]);
	});
});

describe("the switch", () => {
	it("stops every ticket, and starts them again", async () => {
		const service = await app();
		const [done, id] = [await seedAlert(service), await seedAlert(service)];
		await press(done);
		const page = (await call("/admin/projektor")).text;
		expect(page).toContain("projektor.example");
		expect(page).toContain("Sending is running.");
		expect(page).toContain(`href="/admin/apps/${service}"`);
		expect(page).not.toContain(TOKEN);
		expect((await call("/admin/apps")).text).toContain('href="/admin/projektor"');

		expect((await call("/admin/projektor/stop", {})).location).toBe("/admin/projektor");
		calls.length = 0;
		await press(id);
		expect(calls).toEqual([]);
		expect(await row(id)).toBeNull();
		expect((await call("/admin/projektor")).text).toContain("Start sending");
		expect(await alertPage(id)).toContain("Sending alerts to an agent is stopped.");
		expect(await alertPage(done)).toContain(">FB-1</a>");

		await call("/admin/projektor/start", {});
		await press(id);
		expect(await row(id)).toMatchObject({ status: "filed" });
		expect((await audit("default")).map((a) => a.action)).toEqual([
			"handoff.stop",
			"handoff.start",
		]);
	});

	it("goes back to the page after a dropped sign-in", async () => {
		for (const path of ["stop", "start"]) {
			const res = await call(`/admin/projektor/${path}`);
			expect(res.location).toBe("/admin/projektor?notice=signin");
		}
		expect((await call("/admin/projektor?notice=signin")).text).toContain("Nothing was changed.");
	});
});

describe("clean-up", () => {
	it("goes with the app, and with an alert past its age", async () => {
		const [deleted, aged] = [await app(), await app()];
		const [first, second] = [await seedAlert(deleted), await seedAlert(aged)];
		await press(first);
		await press(second);

		const ctx = createExecutionContext();
		const res = await worker.fetch(
			new Request(`${ORIGIN}/admin/services/${deleted}`, {
				method: "DELETE",
				headers: { "Cf-Access-Jwt-Assertion": token, Origin: ORIGIN },
			}),
			env,
			ctx
		);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(204);
		expect(await row(first)).toBeNull();

		await call(`/admin/alerts/${second}/resolve`, {});
		// A night, long after the alert is past its age.
		const night = (Math.floor(Date.now() / 86_400_000) + 200) * 86_400 + 3 * 3600;
		vi.setSystemTime(night * 1000);
		await cleanUp(env, night * 1000);
		expect(await row(second)).toBeNull();
	});
});

describe("when the alert comes back", () => {
	// The alert's Durable Object comments, with the Worker's own settings.
	beforeAll(() => {
		Object.assign(env, CONNECTED);
	});
	afterAll(() => {
		for (const name of Object.keys(CONNECTED))
			delete (env as unknown as Record<string, unknown>)[name];
	});
	beforeEach(() => {
		answers.add_comment = () => ok({ id: "c1" });
	});

	let next = 0;

	/** An alert that has been resolved, and sent to an agent unless `sent` is false. */
	async function resolved({ sent = true, environment = "production", hook = false } = {}) {
		const service = await app();
		if (hook) {
			await env.DB.prepare(
				"INSERT INTO webhooks (id, org_id, team_id, name, url, secret, created_at) VALUES (?, 'default', ?, 'a', ?, 'whsec_MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTIz', 1)"
			)
				.bind(`hook-${service}`, `team-${service}`, HOOK)
				.run();
		}
		const fingerprint = `back-${next++}`;
		const stub = env.INCIDENT.getByName(incidentName("default", service, environment, fingerprint));
		/** The error happens: it opens the alert, or brings a resolved one back. */
		const fail = async (muted = false) => {
			advance(1);
			const { incidentId } = await stub.record({
				incident: {
					orgId: "default",
					serviceId: service,
					serviceName: service,
					environment,
					fingerprint,
					title: "TypeError in GET /orders/:id",
				},
				rule: { ...DEFAULT_RULE, count: 1 },
				muted,
				events: [
					{
						count: 1,
						timestamp: Math.floor(Date.now() / 1000),
						error: { name: "TypeError", message: "SECRET MESSAGE", stack: "" },
						version: { id: "v-id", tag: "v1_2" },
					},
				],
			});
			return incidentId;
		};
		const id = await fail();
		await runDue(stub);
		if (sent) await press(id);
		await stub.resolve("admin@x.test");
		await runDue(stub);
		calls.length = 0;
		hooked.length = 0;
		return { id, stub, fail };
	}

	type Back = Awaited<ReturnType<typeof resolved>>;

	const comeBack = async ({ fail, stub }: Back) => {
		await fail();
		await runDue(stub);
	};
	const waiting = ({ stub }: Back) =>
		runInDurableObject(stub, (_, state) => state.storage.kv.get("ticketComment"));
	const comment = (id: string) =>
		env.DB.prepare(
			"SELECT commented_at, comment_error FROM handoffs WHERE org_id = 'default' AND incident_id = ?"
		)
			.bind(id)
			.first<{ commented_at: number | null; comment_error: string | null }>();

	it("comments on the ticket it already has, and files no other", async () => {
		const alert = await resolved();
		await comeBack(alert);
		expect(calls.map((c) => c.tool)).toEqual(["add_comment"]);
		const { issueId, body } = calls[0].args as { issueId: string; body: string };
		expect(issueId).toBe("FB-1");
		expect(body).toContain("this error came back");
		expect(body).toContain(`When: ${new Date().toISOString().slice(0, 16)}`);
		expect(body).toContain("Errors since it came back: 1");
		expect(body).toContain("Version, as the app named it: v1\\_2");
		expect(body).toContain(`${ORIGIN}/admin/alerts/${alert.id}`);
		expect(body).not.toContain("SECRET MESSAGE");
		expect((await comment(alert.id))?.commented_at).toBeTruthy();
		expect(await waiting(alert)).toBeUndefined();
		expect(await alertPage(alert.id)).not.toContain("wasn't told");
	});

	it("comments at most once an hour", async () => {
		const alert = await resolved();
		await comeBack(alert);
		await alert.stub.resolve("admin@x.test");
		advance(60);
		await comeBack(alert);
		expect(called("add_comment")).toHaveLength(1);
		await alert.stub.resolve("admin@x.test");
		advance(3600);
		await comeBack(alert);
		expect(called("add_comment")).toHaveLength(2);
	});

	it("says nothing of an undone resolve", async () => {
		const alert = await resolved();
		await alert.stub.undoResolve();
		await runDue(alert.stub);
		expect(calls).toEqual([]);
	});

	it.each<[string, (alert: Back) => Promise<unknown>]>([
		["muted", (alert) => alert.stub.mute(null, "admin@x.test").then(() => comeBack(alert))],
		[
			"in an environment that doesn't alert",
			async (alert) => {
				await alert.fail(true);
				await runDue(alert.stub);
			},
		],
		[
			"with sending stopped",
			async (alert) => {
				await call("/admin/projektor/stop", {});
				await comeBack(alert);
			},
		],
	])("says nothing while %s", async (_, happen) => {
		const alert = await resolved();
		await happen(alert);
		expect(calls).toEqual([]);
		expect(await waiting(alert)).toBeUndefined();
	});

	it("says nothing about an alert that was never sent", async () => {
		const alert = await resolved({ sent: false });
		await comeBack(alert);
		expect(calls).toEqual([]);
		expect(await waiting(alert)).toBeUndefined();
	});

	it("tries again as the webhooks do, and says on the page that it failed", async () => {
		const alert = await resolved();
		answers.add_comment = () => new Response(THEIRS, { status: 500 });
		await comeBack(alert);
		const page = await alertPage(alert.id);
		expect(page).toContain(
			"The ticket wasn't told that this alert came back: Projektor answered 500"
		);
		expect(page).toContain("FB-1");
		expect(page).not.toContain(THEIRS);
		advance(29);
		await runDurableObjectAlarm(alert.stub);
		expect(called("add_comment")).toHaveLength(1);
		advance(1);
		answers.add_comment = () => ok({ id: "c1" });
		await runDurableObjectAlarm(alert.stub);
		expect(called("add_comment")).toHaveLength(2);
		expect(await comment(alert.id)).toMatchObject({ comment_error: null });
		expect(await alertPage(alert.id)).not.toContain("wasn't told");
	});

	it("gives up after a day", async () => {
		const alert = await resolved();
		answers.add_comment = timedOut;
		await comeBack(alert);
		advance(24 * 3600);
		await runDurableObjectAlarm(alert.stub);
		expect(called("add_comment")).toHaveLength(2);
		expect(await waiting(alert)).toBeUndefined();
		expect((await comment(alert.id))?.comment_error).toBe(
			"no answer from Projektor within 15 seconds"
		);
	});

	it("doesn't hold up an email or a webhook while Projektor hangs", async () => {
		const alert = await resolved({ hook: true });
		let answer = () => {};
		const hanging = new Promise<void>((resolve) => {
			answer = resolve;
		});
		answers.add_comment = () => hanging.then(() => ok({ id: "c1" }));
		await notifications.reset();
		await alert.fail();
		expect((await notifications.sent()).map((m) => m.transition)).toEqual(["regressed"]);
		const run = runDurableObjectAlarm(alert.stub);
		await vi.waitFor(() => expect(hooked).toContain("alert.reopened"));
		expect(await comment(alert.id)).toMatchObject({ commented_at: null });
		await runInDurableObject(alert.stub, () => answer());
		await run;
	});
});
