import type { Context } from "hono";
import { html, raw } from "hono/html";
import { DEFAULT_ORG_ID } from "../db/schema";
import type { ServiceCtx } from "../services/context";
import type { AdminEnv } from "./access";
import { type Content, shell } from "./layout";

export type Problem = { message: string; link?: { href: string; text: string } };

export const errorText = ({ message, link }: Problem) =>
	html`<strong>Error:</strong> ${message}${link ? html` <a href="${link.href}">${link.text}</a>` : ""}`;

export function fieldError(id: string, problem: Problem | undefined): Content | "" {
	return problem ? html`<p class="err" id="${id}-error">${errorText(problem)}</p>` : "";
}

export const describedBy = (id: string, problem: unknown, hint = true) => {
	const ids = [hint && `${id}-hint`, problem && `${id}-error`].filter(Boolean).join(" ");
	return raw(`${ids ? `aria-describedby="${ids}"` : ""}${problem ? ' aria-invalid="true"' : ""}`);
};

export function errorSummary(problems: [target: string, problem: Problem][]): Content | "" {
	if (problems.length === 0) return "";
	return html`<div class="summary" role="group" aria-labelledby="summary-title" tabindex="-1" autofocus>
<h2 id="summary-title">There is a problem</h2>
<ul>${problems.map(([target, { message }]) => html`<li><a href="#${target}">${message}</a></li>`)}</ul>
</div>`;
}

export const ctxOf = (c: Context<AdminEnv>): ServiceCtx => ({
	env: c.env,
	orgId: DEFAULT_ORG_ID,
	actor: c.get("actor"),
	access: "full",
});

export const formText = (body: Record<string, unknown>, name: string, fallback = "") =>
	typeof body[name] === "string" ? (body[name] as string) : fallback;

export const appHref = (id: string) => `/admin/apps/${encodeURIComponent(id)}`;

export const teamHref = (id: string) => `/admin/team/${encodeURIComponent(id)}`;

export const renderMissingApp = (): Content =>
	shell({
		title: "App not found",
		active: "apps",
		css: raw(""),
		content: html`<p>This app doesn't exist. <a href="/admin/apps">Back to all apps</a></p>`,
	});
