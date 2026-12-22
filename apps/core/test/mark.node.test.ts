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

it("serves the mark for emails as a PNG at four times its size in the header", () => {
	const png = readFileSync(`${import.meta.dirname}/../public/mark.png`);
	expect(png.subarray(1, 4).toString()).toBe("PNG");
	expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([20 * 4, 28 * 4]);
});
