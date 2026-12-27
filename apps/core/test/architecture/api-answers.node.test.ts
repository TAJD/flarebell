// What the API answers is built in one place, so that nothing a service returns, such as who was
// emailed, can reach a key by being passed through.

import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

const API = `${import.meta.dirname}/../../src/api`;

const source = (file: string) => readFileSync(`${API}/${file}`, "utf8");

it("has no other file that could answer", () => {
	expect(readdirSync(API).sort()).toEqual(["format.ts", "mcp.ts", "routes.ts", "run.ts"]);
	for (const file of readdirSync(API)) expect(source(file), file).not.toContain("new Response");
});

it("answers a route only with what a call gave, or with an error", () => {
	const answers = [
		...source("routes.ts").matchAll(
			/\bc\.(json|body|text|html)\(\s*(\{ error:|await runAlert\()?/g
		),
	];

	expect(answers.length).toBeGreaterThan(0);
	for (const [call, method, built] of answers) {
		expect([method, Boolean(built)], call).toEqual(["json", true]);
	}
});

it("gives from a call only what format.ts built", () => {
	const run = source("run.ts");
	const returned = [...run.matchAll(/\breturn\b\s*(\w*)/g)].map(([, name]) => name);

	expect(returned.length).toBeGreaterThan(0);
	for (const name of returned) expect(["listAnswer", "show"]).toContain(name);
	expect(run).toMatch(/const show = async \([^)]*\) =>\s*alertAnswer\(/);
});

it("puts in a tool's result only what a call gave, or an error", () => {
	const mcp = source("mcp.ts");
	const results = [...mcp.matchAll(/\bcontent\(\s*(await runAlert\(|errorBody\()?/g)];

	expect(results.length).toBeGreaterThan(0);
	for (const [call, built] of results) expect(Boolean(built), call).toBe(true);
	expect(mcp).not.toContain("runOperation");
});
