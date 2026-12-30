import { test as base, type Page, type Response as PageResponse } from "@playwright/test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createTestHarness, type TestHarness } from "wrangler";
import type { Env } from "../../src/env";

const TEAM_DOMAIN = "team.cloudflareaccess.com";
const AUD = "flarebell-admin";
const CERTS_URL = `https://${TEAM_DOMAIN}/cdn-cgi/access/certs`;
export const HOOKS = "https://hooks.example.net/";
const PROJEKTOR = "https://projektor.example.net/mcp/ws-1";

// Answers as Projektor does, and fails for the project DOWN.
function fakeProjektor(body: string): Response {
	const { name, arguments: args } = JSON.parse(body).params;
	if (name === "create_issue" && args.projectId === "DOWN") {
		return new Response(null, { status: 500 });
	}
	const value = name === "create_issue" ? { id: "i", number: 1 } : [{ key: "FB" }, { key: "DOWN" }];
	return Response.json({
		jsonrpc: "2.0",
		id: 1,
		result: { content: [{ type: "text", text: JSON.stringify(value) }] },
	});
}

// The Worker keeps its real Access check: the harness sends its outbound requests through this
// process's fetch, so the certificates it asks for are the ones for our test key.
async function testAccess(): Promise<string> {
	const keys = await generateKeyPair("RS256");
	const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256" };
	const realFetch = globalThis.fetch;
	globalThis.fetch = async (input, init) => {
		const url = String(input instanceof Request ? input.url : input);
		if (url === CERTS_URL) return Response.json({ keys: [jwk] });
		// The webhooks the tests add: none of them is a real address.
		if (url.startsWith(HOOKS)) {
			return new Response(null, { status: url.includes("failing") ? 500 : 204 });
		}
		if (url === PROJEKTOR) return fakeProjektor(await new Request(input, init).text());
		return realFetch(input, init);
	};
	return new SignJWT({ email: "admin@example.com" })
		.setProtectedHeader({ alg: "RS256", kid: "k1" })
		.setIssuer(`https://${TEAM_DOMAIN}`)
		.setAudience(AUD)
		.setExpirationTime("1h")
		.sign(keys.privateKey);
}

/**
 * Empties D1, KV and R2. The server is kept: on Windows, ending its runtime can take over 10 s.
 * Durable Objects keep their state, which no other block reaches, as each connected app's id is new.
 */
export async function freshData(server: TestHarness): Promise<void> {
	const { DB, KV, SAMPLES } = await server.getWorker<Env>().getEnv();
	const tables = await DB.prepare(
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name != 'd1_migrations'
		AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'`
	).all<{ name: string }>();
	await DB.batch([
		DB.prepare("PRAGMA defer_foreign_keys = TRUE"),
		...tables.results.map(({ name }) => DB.prepare(`DELETE FROM ${name}`)),
	]);
	const { keys } = await KV.list();
	await Promise.all(keys.map(({ name }) => KV.delete(name)));
	const { objects } = await SAMPLES.list();
	await Promise.all(objects.map(({ key }) => SAMPLES.delete(key)));
}

/** Presses a button that submits a form, and returns what came back. */
export async function press(page: Page, button: string): Promise<PageResponse> {
	const posted = page.waitForResponse((res) => res.request().method() === "POST");
	await page.getByRole("button", { name: button }).click();
	return posted;
}

export const test = base.extend<object, { demo: boolean; token: string; server: TestHarness }>({
	demo: [false, { option: true, scope: "worker" }],
	token: [
		// biome-ignore lint/correctness/noEmptyPattern: Playwright reads the fixture names from the pattern.
		async ({}, use) => use(await testAccess()),
		{ scope: "worker" },
	],
	server: [
		async ({ demo }, use) => {
			const server = createTestHarness({
				root: `${import.meta.dirname}/../..`,
				workers: [
					{
						configPath: "./wrangler.toml",
						vars: {
							ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
							ACCESS_AUD: AUD,
							EMAIL_FROM: "alerts@flarebell.example.com",
							PROJEKTOR_MCP_URL: PROJEKTOR,
							PROJEKTOR_TOKEN: "pk_not_a_real_token",
							...(demo ? { PUBLIC_READ_ONLY: "true" } : {}),
						},
					},
				],
			});
			await server.listen();
			await server.getWorker<Env>().applyD1Migrations("DB");
			await use(server);
			await server.close();
		},
		{ scope: "worker" },
	],
	baseURL: async ({ server }, use) => use((await server.listen()).url.origin),
	extraHTTPHeaders: async ({ token }, use) => use({ "Cf-Access-Jwt-Assertion": token }),
});

export { expect } from "@playwright/test";
