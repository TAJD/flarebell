// The form that connects an app, and the pages that change or remove one.

import { html, raw } from "hono/html";
import type { App, listTeamOptions } from "../services/apps";
import { NEW_TEAM } from "../services/connect";
import { appHref, describedBy, errorSummary, fieldError, type Problem } from "./forms";
import { type Content, shell } from "./layout";

export const DOCS_URL = "https://tajd.github.io/flarebell";
export const SIGNING_URL = `${DOCS_URL}/deploy/#8-optional-let-apps-outside-cloudflare-send-errors`;

const FIELDS = [
	"name",
	"kind",
	"team",
	"teamName",
	"email",
	"environment",
	"environments",
	"alertOn",
] as const;
export const CONNECT_FIELDS = FIELDS.filter((f) => f !== "environments");
export const CHANGE_FIELDS = FIELDS.filter((f) => f !== "environment" && f !== "alertOn");

export type Field = (typeof FIELDS)[number];
export type Values = Record<Field, string>;
export type Problems = Partial<Record<Field, Problem>>;
export type Teams = Awaited<ReturnType<typeof listTeamOptions>>;

export const DEFAULTS: Values = {
	name: "",
	kind: "hono",
	team: "",
	teamName: "",
	email: "",
	environment: "production",
	environments: "",
	alertOn: "default",
};

const css = raw(`
.check > li { padding: 16px 0; border-top: 2px solid currentColor; }
.check h2 { margin: 0; }
.mark { margin: 4px 0 12px; }
.mark .now { padding: 0 8px; background: #c4122f; color: #fff; }
.settings { margin: 0 0 24px; padding: 16px 0; border-top: 2px solid currentColor; border-bottom: 2px solid currentColor; }
.settings dl { margin-top: 12px; }
summary { min-height: 44px; padding: 8px 0; font-weight: 700; cursor: pointer; }
.settings h2 { display: inline; }
:target { scroll-margin-top: 16px; }
pre { -webkit-user-select: all; user-select: all; }
ol.steps { list-style: decimal; padding-left: 1.5rem; }
ol.steps > li { padding-left: 4px; }
.members li { padding: 4px 0; }
.members .act { margin: 4px 0 8px; }
.hooks li { padding: 8px 0; border-top: 1px solid currentColor; }
.hooks span { display: block; }
.hook-acts { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
.hook-acts .ctl { border-color: var(--ink); color: var(--ink); }
main > h2 { margin-top: 32px; }
.unregistered { margin-top: 32px; }
.privacy .choice, .kind .choice { margin-bottom: 12px; }
.kind .note { margin: -8px 0 12px 36px; }
.unreg li { padding: 8px 0; border-top: 1px solid currentColor; }
.unreg .t { display: block; font-weight: 800; }
.unreg .meta { display: flex; flex-wrap: wrap; gap: 4px 16px; }
@supports selector(:has(*)) {
	.team:has(select):not(:has(option[value="new"]:checked)) .newteam { display: none; }
}
`);

export const page = (
	title: string,
	content: Content,
	extra: { button?: boolean; active?: "apps" } = {}
) => shell({ title, active: "apps", css, content, ...extra });

function textField(
	id: Field,
	label: string,
	hint: string,
	values: Values,
	problems: Problems,
	extra = ""
): Content {
	return html`<div class="field">
<label for="${id}">${label}</label>
<p class="hint" id="${id}-hint">${hint}</p>
${fieldError(id, problems[id])}
<input type="text" id="${id}" name="${id}" value="${values[id]}" ${describedBy(id, problems[id])}${raw(extra)}>
</div>`;
}

function choices(
	id: Field,
	legend: string,
	options: [value: string, label: string | Content, note?: Content][],
	values: Values,
	problems: Problems
): Content {
	return html`<fieldset class="${id}" role="radiogroup" ${describedBy(id, problems[id], false)}>
<legend>${legend}</legend>
${fieldError(id, problems[id])}
${options.map(
	([value, label, note]) =>
		html`<label class="choice"><input type="radio" id="${id}-${value}" name="${id}" value="${value}"${
			values[id] === value ? raw(" checked") : ""
		}${note ? html` aria-describedby="${id}-${value}-note"` : ""}><span>${label}</span></label>${
			note ? html`<p class="note" id="${id}-${value}-note">${note}</p>` : ""
		}`
)}
</fieldset>`;
}

const FIELD_TARGET: Record<Field, (teams: Teams) => string> = {
	name: () => "name",
	kind: () => "kind-hono",
	team: (teams) => (teams.length > 0 ? "team" : "teamName"),
	teamName: () => "teamName",
	email: () => "email",
	environment: () => "environment",
	environments: () => "environments",
	alertOn: () => "alertOn-first",
};

function summary(problems: Problems, teams: Teams): Content | "" {
	return errorSummary(
		FIELDS.flatMap((field): [string, Problem][] => {
			const problem = problems[field];
			return problem ? [[FIELD_TARGET[field](teams), problem]] : [];
		})
	);
}

function teamBlock(teams: Teams, values: Values, problems: Problems): Content {
	const select = teams.length
		? html`<div class="field">
<label for="team">Team</label>
<p class="hint" id="team-hint">The people who get alerts for this app.</p>
${fieldError("team", problems.team)}
<select id="team" name="team" ${describedBy("team", problems.team)}>
${teams.map(
	({ id, name }) =>
		html`<option value="${id}"${(values.team || teams[0].id) === id ? raw(" selected") : ""}>${name}</option>`
)}
<option value="${NEW_TEAM}"${values.team === NEW_TEAM ? raw(" selected") : ""}>A new team</option>
</select>
</div>`
		: "";
	return html`<div class="team">
${select}
<div class="newteam">
${textField("teamName", "New team name", teams.length ? "For example Platform." : "The people who get alerts for this app, for example Platform.", values, problems, ' autocomplete="off"')}
${textField("email", "First email address", "They must confirm by email before they get alerts. We send them a link when you save.", values, problems, ' autocomplete="off"')}
</div>
</div>`;
}

export const KINDS: [value: string, name: string, about: string][] = [
	[
		"hono",
		"A Cloudflare Worker that uses Hono",
		"In the same Cloudflare account as Flarebell. No keys needed.",
	],
	[
		"js",
		"Any other JavaScript or TypeScript server",
		"Node, Bun, Deno, serverless functions, or a Worker without Hono.",
	],
	["other", "Another language", "Your app signs in and sends errors over HTTP."],
];

const saysHow = html`It can't report until Flarebell has a signing key. <a href="${SIGNING_URL}">How to add one</a>`;

export function renderForm(
	teams: Teams,
	canSign: boolean,
	values: Values = DEFAULTS,
	problems: Problems = {}
): Content {
	return page(
		"Connect an app",
		html`${summary(problems, teams)}
<form class="stack" method="post" action="/admin/apps" novalidate>
${textField("name", "App name", "The app must report under this same name, for example my-api. Capitals don't matter.", values, problems, ' spellcheck="false" autocomplete="off"')}
${choices(
	"kind",
	"What kind of app is it?",
	KINDS.map(([value, name, about]) => [
		value,
		html`<strong>${name}.</strong> ${about}`,
		value === "hono" || canSign ? undefined : saysHow,
	]),
	values,
	problems
)}
${teamBlock(teams, values, problems)}
${textField("environment", "Environment", "Errors from other environments won't send alerts.", values, problems, ' spellcheck="false" autocomplete="off"')}
${choices(
	"alertOn",
	"When to alert",
	[
		["first", "On the first error"],
		["default", "After 5 of the same error in 5 minutes"],
	],
	values,
	problems
)}
<div class="actions">
<button class="btn" type="submit">Connect app</button>
<a href="/admin/apps">Cancel</a>
</div>
</form>`
	);
}

const NEW_NAME = {
	hono: "The app must report under this same name. If you change it, change it in the app's code too and deploy. Until then, Flarebell drops its errors.",
	key: "Capitals don't matter. An app that signs in with a key needs no change of its own.",
};

export function renderChange(
	app: App,
	teams: Teams,
	canSign: boolean,
	values: Values,
	problems: Problems = {}
): Content {
	const kindNote = (kind: string) => {
		if (kind === "hono") {
			return app.integration
				? html`Choosing this deletes the app's keys. Its errors are dropped until the Worker is deployed with the middleware.`
				: undefined;
		}
		if (app.integration) return undefined;
		return html`The app gets new steps, starting with a key.${canSign ? "" : html` ${saysHow}`}`;
	};
	return page(
		`Change ${app.name}`,
		html`${summary(problems, teams)}
<form class="stack" method="post" action="${appHref(app.id)}/settings" novalidate>
${textField("name", "App name", app.integration ? NEW_NAME.key : NEW_NAME.hono, values, problems, ' spellcheck="false" autocomplete="off"')}
${choices(
	"kind",
	"What kind of app is it?",
	KINDS.map(([value, name, about]) => [
		value,
		html`<strong>${name}.</strong> ${about}`,
		kindNote(value),
	]),
	values,
	problems
)}
${teamBlock(teams, values, problems)}
${textField("environments", "Environments", "Only errors from these send alerts. Put commas between them, for example production, staging.", values, problems, ' spellcheck="false" autocomplete="off"')}
<p>When to alert has <a href="${appHref(app.id)}/alerts">its own page</a>.</p>
<div class="actions">
<button class="btn" type="submit">Save settings</button>
<a href="${appHref(app.id)}">Cancel</a>
</div>
</form>`
	);
}

export const renderRemove = (app: App): Content =>
	page(
		`Remove ${app.name}?`,
		html`<p>This deletes its alerts and their history, its alert settings${app.integration ? " and its keys" : ""}. It can't be undone.</p>
<p>It sends no more emails. If the app keeps reporting, Flarebell drops its errors and lists it under Not connected yet. The team ${app.team} stays as it is.</p>
<form method="post" action="${appHref(app.id)}/remove">
<div class="actions">
<button class="btn" type="submit">Remove ${app.name}</button>
<a href="${appHref(app.id)}">Cancel</a>
</div>
</form>`
	);
