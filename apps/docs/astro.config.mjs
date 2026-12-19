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
				{ label: "Overview", link: "/" },
				{ label: "Supported languages", slug: "languages" },
				{ label: "Deploy", slug: "deploy" },
				{ label: "Connect an app", slug: "connect" },
				{ label: "Alerts and rules", slug: "alerts" },
				{ label: "Troubleshooting", slug: "troubleshooting" },
			],
		}),
	],
});
