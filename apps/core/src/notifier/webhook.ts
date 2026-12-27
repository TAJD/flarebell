// One request to a webhook, as Standard Webhooks 1.0 describes it.

const TIMEOUT_SEC = 15;
const SECRET_PREFIX = "whsec_";

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

export const newSecret = () => SECRET_PREFIX + toBase64(crypto.getRandomValues(new Uint8Array(32)));

export async function sign(
	secret: string,
	id: string,
	timestamp: number,
	body: string
): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		fromBase64(secret.slice(SECRET_PREFIX.length)),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"]
	);
	const signed = new TextEncoder().encode(`${id}.${timestamp}.${body}`);
	return `v1,${toBase64(new Uint8Array(await crypto.subtle.sign("HMAC", key, signed)))}`;
}

/**
 * Undefined if it was accepted, or else why not. In our own words only: an error or an answer
 * can quote the address.
 */
export async function postWebhook(
	{ url, secret }: { url: string; secret: string },
	{ id, body }: { id: string; body: string }
): Promise<string | undefined> {
	const timestamp = Math.floor(Date.now() / 1000);
	try {
		const response = await fetch(url, {
			method: "POST",
			redirect: "manual",
			signal: AbortSignal.timeout(TIMEOUT_SEC * 1000),
			headers: {
				"content-type": "application/json",
				"user-agent": "Flarebell",
				"webhook-id": id,
				"webhook-timestamp": String(timestamp),
				"webhook-signature": await sign(secret, id, timestamp, body),
			},
			body,
		});
		await response.body?.cancel();
		return response.ok ? undefined : `answered ${response.status}`;
	} catch (err) {
		return (err as Error).name === "TimeoutError"
			? `no answer within ${TIMEOUT_SEC} seconds`
			: "couldn't connect";
	}
}

/** Keeps the webhook's latest result, for its team to see. */
export function latestResult(
	db: D1Database,
	orgId: string,
	webhookId: string,
	error: string | undefined,
	at: number
): D1PreparedStatement {
	return error === undefined
		? db
				.prepare(
					"UPDATE webhooks SET last_ok_at = ?, last_error = NULL, last_error_at = NULL WHERE org_id = ? AND id = ?"
				)
				.bind(at, orgId, webhookId)
		: db
				.prepare(
					"UPDATE webhooks SET last_error = ?, last_error_at = ? WHERE org_id = ? AND id = ?"
				)
				.bind(error, at, orgId, webhookId);
}
