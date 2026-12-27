// The paging example in the docs, run as written: it must accept what Flarebell sends.

import { afterEach, describe, expect, it, vi } from "vitest";
import pagerduty from "../../docs/src/examples/pagerduty-worker.js";
import { newSecret, postWebhook } from "../src/notifier/webhook";
import { webhookBody } from "../src/webhook-format";

const ALERT = {
	id: "alert-1",
	title: "TypeError in GET /orders/:id",
	state: "open" as const,
	kind: "request" as const,
	app: { id: "a", name: "shop" },
	environment: "production",
	fingerprint: "f",
	count: 5,
	firstSeenAt: 1,
	lastSeenAt: 2,
};
const env = { FLAREBELL_SECRET: newSecret(), PAGERDUTY_ROUTING_KEY: "routing-key" };

/** Sends as Flarebell does, to the example, with PagerDuty answering as given. */
async function deliver(
	type: Parameters<typeof webhookBody>[0],
	{ secret = env.FLAREBELL_SECRET, pagerDuty = 202 } = {}
) {
	const paged: unknown[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		if (String(input) === "https://events.pagerduty.com/v2/enqueue") {
			paged.push(JSON.parse(String(init?.body)));
			return new Response(null, { status: pagerDuty });
		}
		return pagerduty.fetch(new Request(input, { ...init, redirect: "manual" }), env);
	});
	const body = webhookBody(type, 3, ALERT, {
		publicUrl: "https://flarebell.test",
		withMessage: false,
	});
	const error = await postWebhook({ url: "https://pager.example/", secret }, { id: "msg-1", body });
	return { error, paged };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("the PagerDuty example", () => {
	it.each([
		["alert.opened", "trigger"],
		["alert.still_failing", "trigger"],
		["alert.acknowledged", "acknowledge"],
		["alert.resolved", "resolve"],
	] as const)("passes %s on as %s, keyed by the alert", async (type, action) => {
		const { error, paged } = await deliver(type);
		expect(error).toBeUndefined();
		expect(paged).toMatchObject([
			{
				routing_key: "routing-key",
				event_action: action,
				dedup_key: "alert-1",
				payload: { summary: "shop: TypeError in GET /orders/:id", source: "shop" },
			},
		]);
	});

	it("pages nobody for a test", async () => {
		expect(await deliver("alert.test")).toEqual({ error: undefined, paged: [] });
	});

	it("turns away a request signed with another secret", async () => {
		expect(await deliver("alert.opened", { secret: newSecret() })).toEqual({
			error: "answered 401",
			paged: [],
		});
	});

	it("fails when PagerDuty does, so that Flarebell tries again", async () => {
		expect((await deliver("alert.opened", { pagerDuty: 500 })).error).toBe("answered 502");
	});
});
