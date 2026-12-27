import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import type { ErrorEventInput } from "@flarebell/shared";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { errorEvents, notifications, seedService } from "./helpers";

const report = (input: unknown) => exports.ReportEntrypoint.report(input as ErrorEventInput);

const valid: ErrorEventInput = {
	service: "svc",
	method: "GET",
	status: 500,
	route: "/issues/:id",
	path: "/issues/42?token=s3cret",
	error: { name: "Error", message: "no user ada@example.com" },
};

const incidents = async (route: string) =>
	(
		await env.DB.prepare("SELECT state, count, environment FROM incidents WHERE title LIKE ?")
			.bind(`%${route}`)
			.all()
	).results;

beforeAll(() => seedService());
beforeEach(async () => {
	await errorEvents.reset();
	await notifications.reset();
});

describe("report over RPC", () => {
	it("queues a valid event with defaults filled in, scrubbed again", async () => {
		expect(await report({ ...valid, body: "never stored" })).toEqual({ accepted: true });
		const [event] = await errorEvents.sent();
		expect(event).toEqual({
			service: "svc",
			environment: "production",
			errorKind: "request",
			method: "GET",
			status: 500,
			route: "/issues/:id",
			path: "/issues/42",
			error: { name: "Error", message: "no user [email]" },
			count: 1,
			timestamp: expect.any(Number),
			group: expect.any(String),
		});
	});

	it.each([
		["a missing service", { ...valid, service: undefined }],
		["an impossible status", { ...valid, status: 7 }],
		["something that isn't an event", "boom"],
		["nothing", undefined],
	])("turns away %s without throwing", async (_, input) => {
		expect(await report(input)).toEqual({ accepted: false });
		expect(await errorEvents.sent()).toEqual([]);
	});
});

describe("when the queue is full", () => {
	beforeEach(() => errorEvents.fail(true));

	it("records the event directly, and it can still alert", async () => {
		expect(await report({ ...valid, route: "/full", count: 5 })).toEqual({ accepted: true });
		expect(await incidents("/full")).toMatchObject([{ state: "open", count: 5 }]);
		expect((await notifications.sent()).map((m) => m.transition)).toEqual(["open"]);
	});

	it("records a non-production event without alerting", async () => {
		await report({ ...valid, route: "/staging", environment: "staging", count: 50 });
		expect(await incidents("/staging")).toMatchObject([{ environment: "staging", count: 50 }]);
		expect(await notifications.sent()).toEqual([]);
	});
});
