import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";
import starlightLinksValidator from "starlight-links-validator";
import { BASE, DESCRIPTION, REPO_URL, SITE_ORIGIN } from "./src/site.mjs";

export default defineConfig({
	site: SITE_ORIGIN,
	base: BASE,
	integrations: [
		starlight({
			title: "Flarebell",
			description: DESCRIPTION,
			favicon: "/favicon.svg",
			customCss: ["./src/styles/flarebell.css"],
			social: [{ icon: "github", label: "GitHub", href: REPO_URL }],
			head: [
				{
					tag: "link",
					attrs: {
						rel: "preload",
						href: `${BASE}/fonts/gabarito-latin-wght-normal.woff2`,
						as: "font",
						type: "font/woff2",
						crossorigin: "anonymous",
					},
				},
				{
					tag: "script",
					content:
						"const focusable = () => document.querySelectorAll('pre, table').forEach((el) => { if (el.scrollWidth > el.clientWidth) el.tabIndex = 0; else el.removeAttribute('tabindex'); }); addEventListener('DOMContentLoaded', focusable); addEventListener('resize', focusable);",
				},
			],
			plugins: [starlightLinksValidator()],
			sidebar: [
				{
					label: "Start here",
					items: [
						{ label: "Overview", link: "/" },
						{ slug: "deploy" },
						{ slug: "connect" },
						{ slug: "languages" },
						{ slug: "upgrade-notes" },
					],
				},
				{
					label: "Send errors",
					items: [{ slug: "send-hono" }, { slug: "send-typescript" }, { slug: "send-other" }],
				},
				{
					label: "Use Flarebell",
					items: [{ slug: "alerts" }, { slug: "emails" }, { slug: "alert-settings" }],
				},
				{
					label: "Reference",
					items: [{ slug: "admin-api" }, { slug: "troubleshooting" }],
				},
			],
		}),
	],
});
