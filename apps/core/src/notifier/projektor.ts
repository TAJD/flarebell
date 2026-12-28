// The only code that reads the Projektor settings and secrets, and the only code that calls it.
// Projektor's words are never passed on: every error here is our own.

import type { Env } from "../env";

const TIMEOUT_MS = 15_000;

export interface Projektor {
	url: URL;
	token: string;
	access?: { id: string; secret: string };
}

export type ToolResult =
	| { status: "ok"; value: unknown }
	/** Refused: it did nothing. Unsure: it may have done what was asked. */
	| { status: "refused" | "unsure"; error: string };

const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function projektorConfig(env: Env): Projektor | undefined {
	const {
		PROJEKTOR_MCP_URL: address,
		PROJEKTOR_TOKEN: token,
		PROJEKTOR_ACCESS_CLIENT_ID: id,
		PROJEKTOR_ACCESS_CLIENT_SECRET: secret,
	} = env;
	if (!address || !token || Boolean(id) !== Boolean(secret) || !URL.canParse(address)) return;
	const url = new URL(address);
	if (url.protocol !== "https:" && !(url.protocol === "http:" && LOCAL.has(url.hostname))) return;
	return { url, token, access: id && secret ? { id, secret } : undefined };
}

const refused = (error: string): ToolResult => ({ status: "refused", error });
const unsure = (error: string): ToolResult => ({ status: "unsure", error });

export const UNREADABLE_ANSWER = "Projektor's answer couldn't be read";
const BAD_CREDENTIALS =
	"Projektor or Cloudflare Access refused Flarebell's credentials, which may have expired";

export async function callTool(
	{ url, token, access }: Projektor,
	name: string,
	args: object
): Promise<ToolResult> {
	let response: Response;
	let text: string;
	try {
		response = await fetch(url, {
			method: "POST",
			redirect: "manual",
			signal: AbortSignal.timeout(TIMEOUT_MS),
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json",
				Authorization: `Bearer ${token}`,
				...(access && {
					"CF-Access-Client-Id": access.id,
					"CF-Access-Client-Secret": access.secret,
				}),
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name, arguments: args },
			}),
		});
		const { status } = response;
		if (status !== 200) {
			await response.body?.cancel();
			if (status >= 300 && status < 400) return refused("Cloudflare Access turned Flarebell away");
			if (status === 401 || status === 403) return refused(BAD_CREDENTIALS);
			return (status >= 400 && status < 500 ? refused : unsure)(`Projektor answered ${status}`);
		}
		text = await response.text();
	} catch (err) {
		return unsure(
			(err as Error).name === "TimeoutError"
				? "no answer from Projektor within 15 seconds"
				: "couldn't connect to Projektor"
		);
	}
	try {
		const { error, result } = JSON.parse(text);
		if (error) {
			if (error.code === -32003) return refused(BAD_CREDENTIALS);
			// -32603 and Projektor's own -32000 are its failures, not ours.
			const badInput = error.code === -32700 || (error.code >= -32602 && error.code <= -32600);
			return badInput
				? refused("Projektor refused the request")
				: unsure("Projektor reported an error");
		}
		if (result.isError) return refused("Projektor refused the request");
		return { status: "ok", value: JSON.parse(result.content[0].text) };
	} catch {
		return unsure(UNREADABLE_ANSWER);
	}
}
