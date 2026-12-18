import { expect, it } from "vitest";
import { ErrorEventSchema, scrub } from "../src";

const event = ErrorEventSchema.parse({
	service: "api",
	method: "GET",
	status: 500,
	route: "/login?token=abc",
	path: "/login?token=abc#top",
	error: {
		name: "Error",
		message: "no user ada@example.com at https://x.test/cb?code=s3cret (retry)",
		stack: "Error: no user ada@example.com\n    at login (src/a.ts:1:1)",
	},
	headers: {
		Authorization: "Bearer s3cret",
		cookie: "session=s3cret",
		"CF-Access-Jwt-Assertion": "s3cret",
		"user-agent": "curl",
		referer: "https://x.test/cb?code=s3cret",
	},
});

it("drops query strings, secret headers and email addresses", () => {
	expect(scrub(event)).toMatchObject({
		route: "/login",
		path: "/login",
		error: {
			name: "Error",
			message: "no user [email] at https://x.test/cb (retry)",
			stack: "Error: no user [email]\n    at login (src/a.ts:1:1)",
		},
	});
	expect(scrub(event).headers).toEqual({ "user-agent": "curl", referer: "https://x.test/cb" });
	expect(JSON.stringify(scrub(event))).not.toMatch(/s3cret|ada@/);
});

it("keeps the sender fingerprint", () => {
	expect(scrub({ ...event, fingerprint: "f" }).fingerprint).toBe("f");
});

it("leaves the original untouched and is safe to run twice", () => {
	const before = structuredClone(event);
	const once = scrub(event);
	expect(event).toEqual(before);
	expect(scrub(once)).toEqual(once);
});

it("adds no fields to an event that has none to scrub", () => {
	const bare = ErrorEventSchema.parse({ service: "api", method: "GET", status: 500 });
	expect(scrub(bare)).toEqual(bare);
});
