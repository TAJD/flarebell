import { describe, expect, it } from "vitest";
import { validateEvent } from "../src/validate-event";

// Joined so that secret scanning doesn't take the made-up token for a real one.
const JWT = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJub2JvZHkifQ", "c2lnbmF0dXJl"].join(".");
const pad = (length: number) =>
	". "
		.repeat(length)
		.slice(0, length - 1)
		.concat(" ");

const event = (extra: object) =>
	validateEvent({ service: "api", method: "GET", status: 500, ...extra }).event;

describe("an event sent without the ready-made files", () => {
	it.each([
		["a token", JWT, "[token]", 40],
		["a card", "4111111111111111", "[card]", 15],
		["an email address", "jane.example@example.com", "[email]", 13],
	])("loses %s that crosses a limit, not half of it", (_, value, placeholder, kept) => {
		const at = (max: number) => `${pad(max - kept)}${value}`;
		const parsed = event({
			path: `/${at(999)}`,
			error: { name: "E", message: at(2048), stack: at(4096) },
			headers: { "x-note": at(500) },
		});
		const want = (max: number) => `${pad(max - kept)}${placeholder}`.slice(0, max);
		expect(parsed?.error?.message).toBe(want(2048));
		expect(parsed?.error?.stack).toBe(want(4096));
		expect(parsed?.path).toBe(`/${want(999)}`);
		expect(parsed?.headers?.["x-note"]).toBe(want(500));
	});

	it("comes out as before when it is within the limits, even if removing makes it longer", () => {
		const message = `${pad(2045)}::1`;
		expect(event({ error: { name: "E", message } })?.error?.message).toBe(`${pad(2045)}[ip]`);
	});
});
