import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const read = (app: string) =>
	readFileSync(`${import.meta.dirname}/../../${app}/public/favicon.svg`, "utf8");

it("serves the same square-cut bell mark from the dashboard and the docs", () => {
	const mark = read("core");
	expect(mark).toBe(read("docs"));
	expect(mark).toContain("<title>Flarebell</title>");
	expect(mark).toContain('fill="#f4d320"');
	expect(mark).toContain('fill="#c4122f"');
});
