import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import type { ErrorEventInput } from "@flarebell/shared";
import { fingerprint } from "@flarebell/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { recordEvents } from "../src/consumer";
import type { Env } from "../src/env";
import { prepareEvents } from "../src/intake";
import { validateEvent } from "../src/validate-event";
import { errorEvents, notifications, seedService } from "./helpers";

let nextId = 0;

async function app(privacy?: string) {
	const id = `privacy-${nextId++}`;
	await seedService(id);
	if (privacy) await setLevel(id, privacy);
	return id;
}

const setLevel = async (id: string, privacy: string) => {
	await env.DB.prepare("UPDATE services SET privacy = ? WHERE id = ?").bind(privacy, id).run();
	await env.KV.delete(`service:default:${id}`);
};

const input = (service: string, extra: object = {}): ErrorEventInput => ({
	service,
	method: "GET",
	status: 500,
	path: "/users/12345",
	headers: { "user-agent": "phone" },
	error: {
		name: "KeyError",
		message: "no order for 'Ada Lovelace'",
		stack: "KeyError: 'Ada Lovelace'\n    at f (src/a.ts:1:2)",
	},
	count: 5,
	...extra,
});

const report = async (service: string, extra: object = {}) => {
	await errorEvents.reset();
	await exports.ReportEntrypoint.report(input(service, extra));
	const [queued] = await errorEvents.sent();
	return queued;
};

const stored = async (service: string) => {
	const rows = await env.DB.prepare("SELECT * FROM incidents WHERE service_id = ?")
		.bind(service)
		.all<{ count: number; error_message: string | null; sample_r2_key: string }>();
	const sample = await env.SAMPLES.get(rows.results[0]?.sample_r2_key ?? "none");
	return { rows: rows.results, sample: sample ? await sample.text() : "" };
};

beforeEach(async () => {
	await errorEvents.reset();
	await notifications.reset();
	vi.restoreAllMocks();
});

describe("before the queue", () => {
	it("leaves a standard app's event whole", async () => {
		const queued = await report(await app());
		expect(queued.error?.message).toBe("no order for 'Ada Lovelace'");
		expect(queued).toHaveProperty("headers");
	});

	it("masks a masked app's event", async () => {
		const queued = await report(await app("masked"));
		expect(queued.error?.message).toBe("no order for <str>");
		expect(queued.path).toBe("/users/:id");
		expect(JSON.stringify(queued)).not.toContain("Ada");
		expect(queued).not.toHaveProperty("headers");
	});

	it("keeps only type and location", async () => {
		const queued = await report(await app("location"));
		expect(queued.error).toEqual({
			name: "KeyError",
			message: "",
			stack: "    at f (src/a.ts:1:2)",
		});
	});

	it("keeps only type and location for a name no app has", async () => {
		expect((await report("privacy-nobody")).error?.message).toBe("");
	});

	it("keeps only type and location when the settings can't be read", async () => {
		const id = await app();
		const broken = {
			...env,
			KV: { get: () => Promise.reject(new Error("down")) },
			DB: {
				prepare: () => {
					throw new Error("down");
				},
			},
		} as unknown as Env;
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { event } = validateEvent(input(id));
		const [queued] = await prepareEvents(broken, event ? [event] : []);
		expect(queued.error?.message).toBe("");
	});

	it("treats settings cached before the upgrade as standard", async () => {
		const id = await app("masked");
		const config = { id, orgId: "default", name: id, alertEnvironments: [], rules: [] };
		await env.KV.put(`service:default:${id}`, JSON.stringify({ config }));
		expect((await report(id)).error?.message).toBe("no order for 'Ada Lovelace'");
	});
});

describe("grouping", () => {
	it("is worked out before reducing, so a change of level reopens nothing", async () => {
		const id = await app();
		const { event } = validateEvent(input(id));
		const whole = event && (await fingerprint(event));
		const groups = [];
		for (const level of ["standard", "masked", "location"]) {
			await setLevel(id, level);
			groups.push((await report(id)).group);
		}
		expect(groups).toEqual([whole, whole, whole]);
	});

	it("puts an error in one alert, whatever capitals the app reports its name in", async () => {
		const id = await app("masked");
		const queued = [await report(id), await report(id.toUpperCase())];
		expect(queued[1]).toMatchObject({ service: id, group: queued[0].group });
		expect(queued[1].error?.message).not.toContain("Ada");
		await recordEvents(env, queued);
		expect((await stored(id)).rows).toMatchObject([{ count: 10 }]);
	});

	it("records the alert under it, and keeps it out of the sample", async () => {
		const id = await app("location");
		const queued = await report(id);
		await recordEvents(env, [queued]);
		await setLevel(id, "standard");
		await recordEvents(env, [await report(id)]);
		const { rows, sample } = await stored(id);
		expect(rows).toMatchObject([{ error_message: "" }]);
		expect(sample).toContain("KeyError");
		expect(sample).not.toContain("Ada");
		expect(sample).not.toContain('"group"');
	});

	it("takes a message queued before the upgrade", async () => {
		const id = await app();
		const { event } = validateEvent(input(id));
		if (event) await recordEvents(env, [event]);
		await recordEvents(env, [await report(id)]);
		expect((await stored(id)).rows).toHaveLength(1);
	});

	it("can't be set by the app", async () => {
		const id = await app();
		const queued = await report(id, { group: "chosen" });
		expect(queued.group).not.toBe("chosen");
	});
});

describe("when the queue is down", () => {
	it("records the reduced event", async () => {
		const id = await app("location");
		await errorEvents.fail(true);
		const ctx = createExecutionContext();
		await exports.ReportEntrypoint.report(input(id));
		await waitOnExecutionContext(ctx);
		const { sample } = await stored(id);
		expect(sample).toContain("KeyError");
		expect(sample).not.toContain("Ada");
		expect(JSON.stringify(await notifications.sent())).not.toContain("Ada");
	});
});
