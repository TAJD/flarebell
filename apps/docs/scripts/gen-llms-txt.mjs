import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { DESCRIPTION, SITE_URL } from "../src/site.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const content = join(root, "src", "content", "docs");

const field = (frontmatter, name) =>
	frontmatter.match(new RegExp(`^${name}: "?(.*?)"?$`, "m"))?.[1] ?? "";

const pages = readdirSync(content, { recursive: true })
	.filter((file) => file.endsWith(".md"))
	.map((file) => {
		const frontmatter = readFileSync(join(content, file), "utf8").match(/^---\n([\s\S]*?)\n---/)[1];
		const slug = relative(content, join(content, file))
			.replace(/\\/g, "/")
			.replace(/\.md$/, "")
			.replace(/(^|\/)index$/, "");
		return {
			url: slug ? `${SITE_URL}${slug}/` : SITE_URL,
			title: field(frontmatter, "title"),
			description: field(frontmatter, "description"),
		};
	})
	.sort((a, b) => a.url.localeCompare(b.url));

const lines = [
	"# Flarebell",
	"",
	`> ${DESCRIPTION}`,
	"",
	"## Docs",
	"",
	...pages.map(({ url, title, description }) => `- [${title}](${url}): ${description}`),
];
writeFileSync(join(root, "dist", "llms.txt"), `${lines.join("\n")}\n`);
