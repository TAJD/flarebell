import type { ErrorKind } from "@flarebell/shared";
import { describe, expect, it } from "vitest";
import { errorTitle } from "../src/title";

const error = { name: "KeyError", message: "no id" };

describe("an alert's title", () => {
	it.each<[ErrorKind, string, string]>([
		["request", "KeyError in GET /orders", "KeyError in GET "],
		["page", "KeyError in page /orders", "KeyError in a page"],
		["job", "KeyError in job /orders", "KeyError in a job"],
		["process", "KeyError in process /orders", "KeyError in a process"],
		["log", "KeyError logged by /orders", "KeyError in the log"],
		["browser", "KeyError in the browser on /orders", "KeyError in the browser"],
	])("names a %s, with a route and without", (errorKind, routed, bare) => {
		const event = { errorKind, method: "GET", status: 500, error };
		expect(errorTitle(event, "/orders")).toBe(routed);
		expect(errorTitle(event, "")).toBe(bare);
	});

	it("is a request's for an event queued before kinds", () => {
		expect(errorTitle({ method: "POST", status: 503 }, "/pay")).toBe("503 in POST /pay");
	});
});
