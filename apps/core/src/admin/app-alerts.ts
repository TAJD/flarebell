// An app's alert settings: its rules, as two questions each.

import { ERROR_KINDS } from "@flarebell/shared";
import { type Context, Hono } from "hono";
import { html, raw } from "hono/html";
import { compareRules, DEFAULT_RULE } from "../rules-cache";
import { ConflictError, NotFoundError, ValidationError } from "../services/errors";
import {
	CreateRule,
	createRule,
	deleteRule,
	isMainRule,
	listRules,
	ruleFields,
	UpdateRule,
	updateRule,
} from "../services/rules";
import { getService } from "../services/services";
import type { AdminEnv } from "./access";
import {
	appHref,
	ctxOf,
	describedBy,
	errorSummary,
	fieldError,
	formText,
	type Problem,
	renderMissingApp,
} from "./forms";
import { type Content, shell } from "./layout";
import {
	groupName,
	KIND_PLURALS,
	ruleSentence,
	UNIT_MINUTES,
	type Unit,
	wholeUnit,
} from "./rule-words";

type Rule = Awaited<ReturnType<typeof listRules>>["rules"][number];
type Service = Awaited<ReturnType<typeof getService>>;

const FIELDS = [
	"kind",
	"name",
	"when",
	"count",
	"window",
	"windowUnit",
	"ends",
	"quiet",
	"quietUnit",
] as const;
type Field = (typeof FIELDS)[number];
type Values = Record<Field, string>;
type Problems = Partial<Record<Field, Problem>>;

const css = raw(`
main > section, ol.groups > li { max-width: 40rem; }
main > h2, main > section h2 { margin-top: 32px; }
ol.groups > li { padding: 12px 0; border-top: 1px solid currentColor; }
ol.groups h3 { margin: 0; }
ol.groups p, main > section p { margin: 4px 0; }
.sub { display: flex; flex-wrap: wrap; gap: 0 24px; margin: 0 0 8px 36px; }
.sub .field { margin-bottom: 8px; }
.pair { display: flex; flex-wrap: wrap; gap: 8px; }
.field .pair input { width: 8rem; }
.field .pair select { width: auto; }
`);

const page = (title: string, content: Content) => shell({ title, active: "apps", css, content });

const listHref = (service: Service) => `${appHref(service.id)}/alerts`;
const ruleHref = (service: Service, ruleId: string) =>
	`${listHref(service)}/${encodeURIComponent(ruleId)}`;

const forApp = (service: Service) =>
	html`<p>For <a href="${appHref(service.id)}">${service.name}</a></p>`;

function renderList(service: Service, rules: Rule[], notice: Content | ""): Content {
	const main = rules.find(isMainRule);
	const groups = rules.filter((rule) => !isMainRule(rule)).sort(compareRules);
	return page(
		"Alert settings",
		html`${notice}
${forApp(service)}
<section aria-labelledby="most">
<h2 id="most">Most errors</h2>
<p>${ruleSentence(main ?? DEFAULT_RULE)}</p>
<a class="link" href="${ruleHref(service, "main")}">Change<span class="sr"> the settings for most errors</span></a>
</section>
<h2>Some errors</h2>
${
	groups.length
		? html`<p>An error gets the settings of the first group here that covers it. If none does, it gets the settings for most errors.</p>
<ol class="groups">${groups.map((rule) => {
				const name = groupName(rule.errorKind, rule.routePattern);
				return html`<li><h3>${name}</h3>
<p>${ruleSentence(rule)}</p>
<a class="link" href="${ruleHref(service, rule.id)}">Change<span class="sr"> the settings for ${name}</span></a></li>`;
			})}</ol>`
		: html`<p>All errors get the same settings. Add a group to treat jobs, a path or another set of errors differently.</p>`
}
<p><a class="link" href="${ruleHref(service, "new")}">Add a group</a></p>`
	);
}

function valuesOf(rule: Rule | undefined): Values {
	const stored = rule ?? { ...DEFAULT_RULE, errorKind: null, routePattern: null };
	const [window, windowUnit] = wholeUnit(stored.windowMin);
	const [quiet, quietUnit] = wholeUnit(stored.resolveAfterMin);
	return {
		kind: stored.errorKind ?? "",
		name: stored.routePattern ?? "",
		when: !stored.enabled ? "never" : stored.count === 1 ? "first" : "repeat",
		count: String(stored.count === 1 ? DEFAULT_RULE.count : stored.count),
		window: String(window),
		windowUnit,
		ends: stored.autoResolve ? "auto" : "hand",
		quiet: String(quiet),
		quietUnit,
	};
}

const WHOLE = /^\s*\d+\s*$/;

/** The rule settings the form asks to change. What isn't asked for keeps its stored value. */
function readForm(values: Values, main: boolean) {
	const changes: Partial<Omit<Rule, "id">> = {};
	const problems: Problems = {};

	const minutes = (field: "window" | "quiet", longest: string) => {
		const unit = values[`${field}Unit`];
		const min =
			WHOLE.test(values[field]) && Object.hasOwn(UNIT_MINUTES, unit)
				? Number(values[field]) * UNIT_MINUTES[unit as Unit]
				: Number.NaN;
		const schema = field === "window" ? ruleFields.windowMin : ruleFields.resolveAfterMin;
		if (schema.safeParse(min).success) return min;
		problems[field] = { message: `Enter a whole number, for a time from 1 minute to ${longest}.` };
	};

	if (values.when === "first") Object.assign(changes, { enabled: true, count: 1 });
	else if (values.when === "never") changes.enabled = false;
	else if (values.when === "repeat") {
		changes.enabled = true;
		const count = WHOLE.test(values.count) ? Number(values.count) : Number.NaN;
		if (ruleFields.count.safeParse(count).success) changes.count = count;
		else problems.count = { message: "Enter a whole number of errors, from 1 to 1,000,000." };
		changes.windowMin = minutes("window", "1 day");
	} else problems.when = { message: "Choose when to alert." };

	if (values.ends === "auto") {
		changes.autoResolve = true;
		changes.resolveAfterMin = minutes("quiet", "7 days");
	} else if (values.ends === "hand") changes.autoResolve = false;
	else problems.ends = { message: "Choose when an alert ends." };

	if (!main) {
		changes.errorKind = ERROR_KINDS.find((kind) => kind === values.kind) ?? null;
		changes.routePattern = values.name.trim() || null;
		if (!changes.errorKind && !changes.routePattern) {
			problems.kind = { message: "Choose a kind of error, give a name, or both." };
		}
	}
	return { changes, problems };
}

const TARGETS: Partial<Record<Field, string>> = { when: "when-first", ends: "ends-auto" };

const radio = (name: Field, value: string, values: Values, label: string) =>
	html`<label class="choice"><input type="radio" id="${name}-${value}" name="${name}" value="${value}"${
		values[name] === value ? raw(" checked") : ""
	}>${label}</label>`;

const option = (value: string, chosen: string, label: string) =>
	html`<option value="${value}"${value === chosen ? raw(" selected") : ""}>${label}</option>`;

const numberInput = (id: Field, values: Values, problems: Problems) =>
	html`<input type="text" inputmode="numeric" autocomplete="off" id="${id}" name="${id}" value="${values[id]}" ${describedBy(id, problems[id], false)}>`;

function duration(
	id: "window" | "quiet",
	label: string,
	values: Values,
	problems: Problems
): Content {
	const unit = `${id}Unit` as const;
	return html`<div class="field">
<label for="${id}">${label}</label>
${fieldError(id, problems[id])}
<div class="pair">${numberInput(id, values, problems)}
<select name="${unit}" aria-label="${label}: minutes, hours or days">${Object.keys(UNIT_MINUTES).map((u) => option(u, values[unit], u))}</select>
</div>
</div>`;
}

function targetFields(values: Values, problems: Problems): Content {
	return html`<div class="field">
<label for="kind">Kind of error</label>
${fieldError("kind", problems.kind)}
<select id="kind" name="kind" ${describedBy("kind", problems.kind, false)}>
${option("", values.kind, "Any kind")}
${ERROR_KINDS.map((kind) => option(kind, values.kind, KIND_PLURALS[kind]))}
</select>
</div>
<div class="field">
<label for="name">Name</label>
<p class="hint" id="name-hint">A job's name or a path, such as Shop.Workers.* or /orders/:id. End it with * to cover everything that starts that way. Leave it empty for any name.</p>
${fieldError("name", problems.name)}
<input type="text" id="name" name="name" value="${values.name}" spellcheck="false" autocomplete="off" ${describedBy("name", problems.name)}>
</div>`;
}

interface Form {
	service: Service;
	/** "main", "new" or a rule's id. */
	ruleId: string;
	main: boolean;
	rule: Rule | undefined;
}

function renderForm(
	{ service, ruleId, main, rule }: Form,
	values: Values,
	problems: Problems = {}
): Content {
	const title = main ? "Most errors" : rule ? "Change a group" : "Add a group";
	const listed = FIELDS.flatMap((field): [string, Problem][] => {
		const problem = problems[field];
		return problem ? [[TARGETS[field] ?? field, problem]] : [];
	});
	return page(
		title,
		html`${errorSummary(listed)}
${forApp(service)}
<form class="stack" method="post" action="${ruleHref(service, ruleId)}" novalidate>
${main ? "" : targetFields(values, problems)}
<fieldset>
<legend>When to alert</legend>
${fieldError("when", problems.when)}
${radio("when", "first", values, "On the first error")}
${radio("when", "repeat", values, "When the same error keeps happening")}
<div class="sub">
<div class="field">
<label for="count">Number of errors</label>
${fieldError("count", problems.count)}
<div class="pair">${numberInput("count", values, problems)}</div>
</div>
${duration("window", "Within", values, problems)}
</div>
${radio("when", "never", values, "Never. These errors won't show on the Alerts page either.")}
</fieldset>
<fieldset>
<legend>When an alert ends</legend>
${fieldError("ends", problems.ends)}
${radio("ends", "auto", values, "By itself, after a quiet period")}
<div class="sub">${duration("quiet", "Time without an error", values, problems)}</div>
${radio("ends", "hand", values, "Only when someone resolves it")}
</fieldset>
<div class="actions">
<button class="btn" type="submit">Save settings</button>
<a href="${listHref(service)}">Cancel</a>
</div>
</form>
${
	rule && !main
		? html`<h2>Remove this group</h2>
<form class="act" method="post" action="${ruleHref(service, ruleId)}/delete">
<button class="ctl" type="submit" aria-describedby="remove-hint">Remove this group</button>
<p id="remove-hint">Its errors then get the settings of the next group that covers them, or those for most errors.</p>
</form>`
		: ""
}`
	);
}

const renderMissingGroup = (service: Service) =>
	page(
		"Group not found",
		html`<p>This group doesn't exist. <a href="${listHref(service)}">Back to the alert settings</a></p>`
	);

export const alertSettingsPages = new Hono<AdminEnv>();

const serviceIdOf = (c: Context<AdminEnv>) => c.req.param("serviceId") as string;

async function load(c: Context<AdminEnv>) {
	const ctx = ctxOf(c);
	const serviceId = serviceIdOf(c);
	const service = await getService(ctx, { serviceId });
	const { rules } = await listRules(ctx, { serviceId });
	return { ctx, service, rules };
}

function findForm(service: Service, rules: Rule[], ruleId: string): Form | undefined {
	if (ruleId === "new") return { service, ruleId, main: false, rule: undefined };
	if (ruleId === "main") return { service, ruleId, main: true, rule: rules.find(isMainRule) };
	const rule = rules.find((r) => r.id === ruleId);
	return rule && { service, ruleId, main: isMainRule(rule), rule };
}

alertSettingsPages.onError((err, c) => {
	if (err instanceof NotFoundError) return c.html(renderMissingApp(), 404);
	throw err;
});

alertSettingsPages.get("/", async (c) => {
	const { service, rules } = await load(c);
	const saved = rules.find((rule) => rule.id === c.req.query("saved"));
	const notice = saved
		? html`<div class="notice" role="status"><h2>Settings saved</h2>
<p>${isMainRule(saved) ? "Most errors" : groupName(saved.errorKind, saved.routePattern)}: ${ruleSentence(saved)}</p>
<p>Open alerts follow these settings too.</p></div>`
		: c.req.query("removed")
			? html`<div class="notice" role="status"><p>Group removed. Open alerts follow the settings that now cover them.</p></div>`
			: c.req.query("notice") === "signin"
				? html`<div class="notice" role="status"><p>Nothing was changed. If you pressed a button and then had to sign in again, press it again.</p></div>`
				: "";
	return c.html(renderList(service, rules, notice));
});

alertSettingsPages.get("/:ruleId", async (c) => {
	const { service, rules } = await load(c);
	const form = findForm(service, rules, c.req.param("ruleId"));
	if (!form) return c.html(renderMissingGroup(service), 404);
	return c.html(renderForm(form, valuesOf(form.rule)));
});

alertSettingsPages.post("/:ruleId", async (c) => {
	const { ctx, service, rules } = await load(c);
	const form = findForm(service, rules, c.req.param("ruleId"));
	if (!form) return c.html(renderMissingGroup(service), 404);
	const body = await c.req.parseBody();
	const values = Object.fromEntries(FIELDS.map((f) => [f, formText(body, f)])) as Values;
	const { changes, problems } = readForm(values, form.main);
	if (Object.keys(problems).length) return c.html(renderForm(form, values, problems), 422);
	const serviceId = service.id;
	try {
		let saved: Rule;
		if (form.rule) {
			const parsed = UpdateRule.safeParse({ ...changes, serviceId, ruleId: form.rule.id });
			if (!parsed.success) throw ValidationError.fromZod(parsed.error);
			saved = await updateRule(ctx, parsed.data);
		} else {
			const parsed = CreateRule.safeParse({ ...changes, serviceId });
			if (!parsed.success) throw ValidationError.fromZod(parsed.error);
			saved = await createRule(ctx, parsed.data);
		}
		return c.redirect(`${listHref(service)}?saved=${encodeURIComponent(saved.id)}`, 303);
	} catch (err) {
		if (err instanceof ValidationError) {
			for (const { field, message } of err.issues) {
				problems[field === "errorKind" ? "kind" : "name"] = { message };
			}
			return c.html(renderForm(form, values, problems), 422);
		}
		if (!(err instanceof ConflictError)) throw err;
		const { errorKind = null, routePattern = null } = changes;
		const taken = (await listRules(ctx, { serviceId })).rules.find(
			(r) => r.errorKind === errorKind && r.routePattern === routePattern
		);
		if (!taken) throw err;
		const name = groupName(errorKind, routePattern);
		problems[routePattern === null ? "kind" : "name"] = {
			message: `There is already a group for ${name[0].toLowerCase()}${name.slice(1)}.`,
			link: { href: ruleHref(service, taken.id), text: "Change that group instead" },
		};
		return c.html(renderForm(form, values, problems), 409);
	}
});

// Signing in again after a press comes back here without the form.
alertSettingsPages.get("/:ruleId/delete", (c) =>
	c.redirect(`${appHref(c.req.param("serviceId") as string)}/alerts?notice=signin`, 303)
);

alertSettingsPages.post("/:ruleId/delete", async (c) => {
	const { ctx, service, rules } = await load(c);
	const rule = rules.find((r) => r.id === c.req.param("ruleId"));
	if (!rule || isMainRule(rule)) return c.html(renderMissingGroup(service), 404);
	await deleteRule(ctx, { serviceId: service.id, ruleId: rule.id });
	return c.redirect(`${listHref(service)}?removed=1`, 303);
});
