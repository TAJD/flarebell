import { describe, expect, it } from "vitest";
import { fingerprint, scrub } from "../src";
import { ErrorEventSchema } from "../src/event";

type Release = { site: string; file: string; line: number; col: number; minified: string };

const RELEASES: Release[] = [
	{ site: "https://red-rugs.example", file: "app-c6ceabce.js", line: 1, col: 0, minified: "a" },
	{ site: "https://blue-lamps.example", file: "app-91fd03aa.js", line: 3, col: 1, minified: "qz" },
];

const url = ({ site, file, line, col }: Release, at: number) =>
	`${site}/assets/js/${file}:${line}:${at + col}`;

interface Sample {
	name: string;
	message: (release: Release) => string;
	stack: (release: Release) => string;
}

// Captured from Chromium 161, with the addresses filled back in.
const chrome = (message: string, ...frames: ((r: Release) => string)[]): Sample => ({
	name: "TypeError",
	message: () => message,
	stack: (r) => [`TypeError: ${message}`, ...frames.map((f) => `    at ${f(r)}`)].join("\n"),
});

const CHROME = {
	minifiedName: chrome(
		"Cannot read properties of undefined (reading 'total')",
		(r) => `${r.minified} (${url(r, 64)})`,
		(r) => `run (${url(r, 145)})`,
		(r) => url(r, 189)
	),
	otherProperty: chrome(
		"Cannot read properties of undefined (reading 'label')",
		(r) => `${r.minified} (${url(r, 64)})`,
		(r) => `run (${url(r, 145)})`
	),
	namedFunction: chrome(
		"Cannot read properties of undefined (reading 'label')",
		(r) => `renderPriceLabel (${url(r, 115)})`,
		(r) => `run (${url(r, 145)})`
	),
	noName: chrome(
		"Cannot read properties of null (reading 'total')",
		(r) => url(r, 257),
		(r) => `run (${url(r, 145)})`
	),
	nativeTop: {
		name: "RangeError",
		message: () => "First argument to Intl.Locale constructor can't be empty or missing",
		stack: (r) =>
			[
				"RangeError: First argument to Intl.Locale constructor can't be empty or missing",
				"    at new Locale (<anonymous>)",
				`    at ${url(r, 280)}`,
			].join("\n"),
	},
} satisfies Record<string, Sample>;

// Written by hand in Firefox's documented format. The object's name is minified too.
const firefox = (fn: (r: Release) => string, property: string): Sample => ({
	name: "TypeError",
	message: (r) => `can't access property "${property}", ${r.minified}.basket is undefined`,
	stack: (r) => `${fn(r)}@${url(r, 64)}\nrun@${url(r, 145)}\n@${url(r, 189)}\n`,
});

// Written by hand in Safari's documented format.
const safari = (fn: (r: Release) => string, property: string): Sample => ({
	name: "TypeError",
	message: (r) => `undefined is not an object (evaluating '${r.minified}.basket.${property}')`,
	stack: (r) => `${fn(r)}@${url(r, 64)}\nrun@${url(r, 145)}\nglobal code@${url(r, 189)}`,
});

const digest = (sample: Sample, release: Release, path = "/products/red-rug") =>
	fingerprint(
		scrub(
			ErrorEventSchema.parse({
				service: "shop",
				errorKind: "browser",
				path,
				error: {
					name: sample.name,
					message: sample.message(release),
					stack: sample.stack(release),
				},
			})
		)
	);

const SAMPLES: [string, Sample][] = [
	...Object.entries(CHROME).map(([name, s]): [string, Sample] => [`Chrome ${name}`, s]),
	["Firefox named", firefox(() => "showBasketTotal", "total")],
	["Firefox minified", firefox((r) => r.minified, "total")],
	["Firefox method", firefox((r) => `${r.minified}.prototype.showBasketTotal`, "total")],
	["Firefox anonymous", firefox((r) => `showBasketTotal/${r.minified}/<`, "total")],
	["Safari named", safari(() => "showBasketTotal", "total")],
	["Safari minified", safari((r) => r.minified, "total")],
];

describe("fingerprint of a browser error", () => {
	it.each(SAMPLES)("%s is one alert across domains, releases and pages", async (_, sample) => {
		const [first, second] = RELEASES;
		expect(await digest(sample, second, "/products/blue-lamp")).toBe(await digest(sample, first));
	});

	it.each([
		["Chrome, two properties", CHROME.minifiedName, CHROME.otherProperty],
		["Chrome, two functions", CHROME.otherProperty, CHROME.namedFunction],
		["Chrome, a null and an undefined", CHROME.minifiedName, CHROME.noName],
		["Firefox, two properties", firefox((r) => r.minified, "a"), firefox((r) => r.minified, "b")],
		["Firefox, two functions", firefox(() => "addItem", "a"), firefox(() => "removeItem", "a")],
		["Safari, two functions", safari(() => "addItem", "a"), safari(() => "removeItem", "a")],
	])("%s in one bundle are two alerts", async (_, one, other) => {
		expect(await digest(one, RELEASES[0])).not.toBe(await digest(other, RELEASES[0]));
	});

	it("leaves out an address in the message", async () => {
		const failed: Sample = {
			name: "TypeError",
			message: (r) =>
				`Failed to fetch dynamically imported module: ${r.site}/assets/js/${r.file.replace("app", "basket")}`,
			stack: () => "",
		};
		expect(await digest(failed, RELEASES[1])).toBe(await digest(failed, RELEASES[0]));
	});

	it("keeps the sender's own fingerprint", async () => {
		const of = (name: string) =>
			fingerprint({
				service: "shop",
				errorKind: "browser",
				fingerprint: "checkout",
				error: { name, message: name },
			});
		expect(await of("RangeError")).toBe(await of("TypeError"));
	});

	// A pattern that backtracks across lines or names takes minutes, and the test times out.
	it.each([
		["many empty lines", "\n".repeat(200_000)],
		["many carriage returns", "\r".repeat(200_000)],
		["a huge function name", `${"<".repeat(200_000)}a@https://shop.example/a.js:1:2`],
	])("is quick with a stack of %s", async (_, stack) => {
		const error = { name: "Error", message: "x", stack };
		expect(await fingerprint({ service: "shop", errorKind: "browser", error })).toBeTruthy();
	});
});
