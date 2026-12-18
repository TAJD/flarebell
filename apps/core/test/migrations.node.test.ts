import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("registers every migration file for the tests, in order", () => {
	const files = readdirSync(`${import.meta.dirname}/../migrations`)
		.filter((f) => f.endsWith(".sql"))
		.sort();
	const source = readFileSync(`${import.meta.dirname}/migrations.ts`, "utf8");
	const imports = [...source.matchAll(/import (\w+) from "\.\.\/migrations\/(.+\.sql)\?raw"/g)];
	const listed = source.match(/MIGRATIONS = \[([^\]]*)\]/)?.[1].match(/\w+/g);

	expect(files.length).toBeGreaterThan(0);
	expect(imports.map((m) => m[2])).toEqual(files);
	expect(listed).toEqual(imports.map((m) => m[1]));
});
