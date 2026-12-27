// A Worker that takes Flarebell's webhooks and passes them to PagerDuty's Events API v2.
// Secrets: FLAREBELL_SECRET (whsec_..., shown when you add the webhook) and
// PAGERDUTY_ROUTING_KEY (the integration key of a PagerDuty service).

const ACTIONS = {
	"alert.opened": "trigger",
	"alert.reopened": "trigger",
	"alert.still_failing": "trigger",
	"alert.still_open": "trigger",
	"alert.acknowledged": "acknowledge",
	"alert.resolved": "resolve",
};

const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/** True if Flarebell signed this body, within the last five minutes. */
async function signedByFlarebell(headers, body, secret) {
	const id = headers.get("webhook-id");
	const timestamp = headers.get("webhook-timestamp");
	if (!id || !(Math.abs(Date.now() / 1000 - Number(timestamp)) <= 300)) return false;
	const key = await crypto.subtle.importKey(
		"raw",
		fromBase64(secret.replace("whsec_", "")),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["verify"]
	);
	const signed = new TextEncoder().encode(`${id}.${timestamp}.${body}`);
	// The header can hold several signatures, separated by spaces.
	for (const part of (headers.get("webhook-signature") ?? "").split(" ")) {
		const [version, signature] = part.split(",");
		if (version !== "v1" || !signature) continue;
		if (await crypto.subtle.verify("HMAC", key, fromBase64(signature), signed)) return true;
	}
	return false;
}

export default {
	async fetch(request, env) {
		if (request.method !== "POST") return new Response(null, { status: 405 });
		const body = await request.text();
		if (!(await signedByFlarebell(request.headers, body, env.FLAREBELL_SECRET))) {
			return new Response("bad signature", { status: 401 });
		}
		const { type, data } = JSON.parse(body);
		const action = ACTIONS[type];
		// alert.test, and any event added later, is accepted without paging anyone.
		if (!action) return new Response(null, { status: 204 });
		const { alert } = data;
		const sent = await fetch("https://events.pagerduty.com/v2/enqueue", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				routing_key: env.PAGERDUTY_ROUTING_KEY,
				event_action: action,
				// One PagerDuty incident for each Flarebell alert. Sending an event twice does no harm.
				dedup_key: alert.id,
				payload: {
					summary: `${alert.app.name}: ${alert.title}`.slice(0, 1024),
					source: alert.app.name,
					severity: "error",
					custom_details: {
						environment: alert.environment,
						count: alert.count,
						error: alert.error,
					},
				},
				links: [{ href: alert.url, text: "Open in Flarebell" }],
			}),
		});
		// Anything but a success makes Flarebell send the event again.
		return new Response(null, { status: sent.ok ? 204 : 502 });
	},
};
