// What the API answers is built in one place, so that nothing a service returns, such as who was
// emailed, can reach a key by being passed through.

import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

const API = `${import.meta.dirname}/../../src/api`;

it("answers only with what format.ts built, or with an error", () => {
	expect(readdirSync(API).sort()).toEqual(["format.ts", "routes.ts"]);
	const source = readFileSync(`${API}/routes.ts`, "utf8");

	const answers = [...source.matchAll(/\bc\.(json|body|text|html)\(\s*(\{ error:|\w+Answer\()?/g)];

	expect(answers.length).toBeGreaterThan(0);
	for (const [call, method, built] of answers) {
		expect([method, Boolean(built)], call).toEqual(["json", true]);
	}
	expect(source).not.toContain("new Response");
});
