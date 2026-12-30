// Who gets alerts. The pages are under /admin/team, because /admin/teams is the admin API's.

import { type Context, Hono } from "hono";
import { html, raw } from "hono/html";
import { ConflictError, NotFoundError, ValidationError } from "../services/errors";
import type { Person } from "../services/members";
import {
	getTeamDetails,
	listTeamSummaries,
	NAMES_SHOWN,
	PAGE_LIMIT,
	type TeamDetails,
} from "../services/team-pages";
import type { AdminEnv } from "./access";
import {
	appHref,
	ctxOf,
	describedBy,
	errorSummary,
	fieldError,
	formText,
	type Problem,
	teamHref,
} from "./forms";
import { type Content, formGuards, pageHeaders, shell } from "./layout";
import { memberOperations, runOperation, teamOperations } from "./operations";
import { emailCode, NOT_SENT, personStatus, readEmailCode } from "./people";

const NAME_MAX = 100;

type Field = "email" | "name";
type Refused = { field: Field; typed: string; problem: Problem };

const css = raw(`
.people > li { padding: 12px 0; border-top: 1px solid currentColor; }
.people .acts { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
.people .ctl { border-color: var(--ink); color: var(--ink); }
main > h2 { margin-top: 32px; }
`);

const page = (title: string, content: Content) => shell({ title, active: "teams", css, content });

const conjunction = new Intl.ListFormat("en-GB");

function nameList(names: string[], total = names.length): string {
	const more = total - NAMES_SHOWN;
	return conjunction.format(more > 0 ? [...names.slice(0, NAMES_SHOWN), `${more} more`] : names);
}

const limited = (rows: unknown[], what: string): Content | "" =>
	rows.length < PAGE_LIMIT
		? ""
		: html`<p>Only the first ${PAGE_LIMIT} ${what} are shown. The admin API lists them all.</p>`;

const appNames = (team: TeamDetails) => nameList(team.apps.map((app) => app.name));

function renderList(teams: Awaited<ReturnType<typeof listTeamSummaries>>, notice?: string) {
	const alerted = ({ alerted: n, hasWebhook }: (typeof teams)[number]) => {
		if (n > 0) return html`<span>${n === 1 ? "1 person gets" : `${n} people get`} alerts</span>`;
		return hasWebhook
			? html`<span>Alerts go to a webhook only</span>`
			: html`<span><strong class="problem">Nobody gets alerts</strong></span>`;
	};
	return page(
		"Teams",
		html`${notice === "deleted" ? said(html`Team deleted.`) : ""}
<p>A team is the people who get emailed when one of its apps fails.</p>
${
	teams.length
		? html`<ul class="apps">${teams.map(
				(team) => html`<li><a class="app" href="${teamHref(team.id)}">
<span class="t">${team.name}</span>
<span class="meta">
${alerted(team)}
<span>${team.apps.length ? `Apps: ${nameList(team.apps, team.appCount)}` : "No apps"}</span>
</span>
</a></li>`
			)}</ul>`
		: html`<p>There are no teams yet.</p>`
}
${limited(teams, "teams")}
<p>You make a new team when you <a href="/admin/apps/new">connect an app</a>.</p>`
	);
}

const said = (message: Content): Content =>
	html`<div class="notice" role="status" tabindex="-1" autofocus><p>${message}</p></div>`;

function notice({ people }: TeamDetails, query: Record<string, string>): Content | "" {
	const code = readEmailCode(query.email);
	const person = people.find(({ id }) => id === (query.added ?? query.resent));
	if (person) {
		const done = query.added ? html`${person.email} was added` : html`${person.email}`;
		if (code === "sent") {
			const sent = query.added
				? html`${done}. We sent them a link, and they get alerts once they open it and confirm.`
				: html`We sent ${done} a new link. Any earlier link no longer works.`;
			return said(
				html`${sent} If it doesn't arrive, check Junk and, on Microsoft 365, quarantine.`
			);
		}
		if (code) {
			const failed = query.added
				? html`${done}, but the confirmation email could not be sent.`
				: html`The new link for ${done} could not be sent.`;
			return said(html`<strong>${failed}</strong> ${NOT_SENT[code]}`);
		}
		return person.confirmed ? said(html`${person.email} has already confirmed.`) : "";
	}
	const messages: Record<string, string> = {
		removed: "They were removed, and get no more alerts from this team.",
		gone: "That person isn't on this team any more.",
		renamed: "Team renamed.",
		apps: "This team still has apps, so it can't be deleted.",
		signin:
			"Nothing was changed. If you filled in a form or pressed a button and then had to sign in again, do it again.",
	};
	return Object.hasOwn(messages, query.notice ?? "") ? said(html`${messages[query.notice]}`) : "";
}

function sentence(team: TeamDetails): Content {
	const alerted = team.people.filter((person) => person.confirmed).map((person) => person.email);
	if (alerted.length) {
		const get = alerted.length === 1 ? "gets" : "get";
		return team.apps.length
			? html`<p>${nameList(alerted)} ${get} alerts for ${appNames(team)}.</p>`
			: html`<p>${nameList(alerted)} ${get} this team's alerts, but it has no apps.</p>`;
	}
	if (!team.apps.length)
		return html`<p>This team has no apps, and nobody would get its alerts.</p>`;
	return team.hasWebhook
		? html`<p>Nobody gets emails about ${appNames(team)}. Alerts go to this team's webhooks only.</p>`
		: html`<div class="notice"><p><strong>Nobody gets alerts</strong> for ${appNames(team)}.</p></div>`;
}

const personHref = (team: TeamDetails, { id }: Person, action: "resend" | "remove") =>
	`${teamHref(team.id)}/members/${encodeURIComponent(id)}/${action}`;

const personItem = (team: TeamDetails, person: Person): Content => html`<li>
<strong>${person.email}</strong><br>${person.confirmed ? "Gets alerts" : personStatus(person)}
<div class="acts">
${
	person.confirmed
		? ""
		: html`<form method="post" action="${personHref(team, person, "resend")}">
<button class="ctl" type="submit">Send a new link<span class="sr"> to ${person.email}</span></button>
</form>`
}
<a class="ctl" href="${personHref(team, person, "remove")}">Remove<span class="sr"> ${person.email}</span></a>
</div>
</li>`;

function renderTeam(team: TeamDetails, query: Record<string, string>, refused?: Refused): Content {
	const problems = { [refused?.field ?? ""]: refused?.problem };
	return page(
		team.name,
		html`${refused ? errorSummary([[refused.field, refused.problem]]) : notice(team, query)}
${sentence(team)}
<h2>People</h2>
${
	team.people.length
		? html`<ul class="people">${team.people.map((person) => personItem(team, person))}</ul>`
		: html`<p>No one is on this team yet.</p>`
}
${limited(team.people, "people")}
<h2>Add someone</h2>
<form class="stack" method="post" action="${teamHref(team.id)}/members" novalidate>
<div class="field">
<label for="email">Email address</label>
<p class="hint" id="email-hint">They must confirm by email before they get alerts. To reach a whole group, add its shared address.</p>
${fieldError("email", problems.email)}
<input type="email" id="email" name="email" value="${refused?.field === "email" ? refused.typed : ""}" autocomplete="off" spellcheck="false" ${describedBy("email", problems.email)}>
</div>
<button class="btn" type="submit">Add to team</button>
</form>
<h2>Apps</h2>
${
	team.apps.length
		? html`<ul>${team.apps.map((app) => html`<li><a class="link" href="${appHref(app.id)}">${app.name}</a></li>`)}</ul>`
		: html`<p>This team has no apps. <a class="link" href="${teamHref(team.id)}/delete">Delete this team</a></p>`
}
${limited(team.apps, "apps")}
<h2>Rename this team</h2>
<form class="stack" method="post" action="${teamHref(team.id)}/rename" novalidate>
<div class="field">
<label for="name">Team name</label>
${fieldError("name", problems.name)}
<input type="text" id="name" name="name" value="${refused?.field === "name" ? refused.typed : team.name}" autocomplete="off" ${describedBy("name", problems.name, false)}>
</div>
<button class="btn" type="submit">Rename</button>
</form>`
	);
}

const confirmForm = (team: TeamDetails, action: string, button: string): Content =>
	html`<form method="post" action="${action}">
<div class="actions">
<button class="btn" type="submit">${button}</button>
<a href="${teamHref(team.id)}">Cancel</a>
</div>
</form>`;

function renderRemove(team: TeamDetails, person: Person): Content {
	const last = person.confirmed && team.people.filter((other) => other.confirmed).length === 1;
	const apps = appNames(team);
	let effect = html`<p>They stop getting alerts for ${apps}.</p>`;
	if (!team.apps.length) effect = html`<p>This team has no apps, so no alerts are affected.</p>`;
	else if (!person.confirmed) {
		effect = html`<p>They haven't confirmed, so they get no alerts for ${apps} yet. Their link stops working.</p>`;
	} else if (last) {
		effect = html`<div class="notice"><p><strong>They are the last person who gets alerts for ${apps}.</strong></p>
<p>${team.hasWebhook ? "After this, nobody gets an email. Alerts still go to this team's webhooks." : "After this, nobody is told when they fail."}</p></div>`;
	}
	return page(
		`Remove ${person.email}?`,
		html`<p>This takes them off the team ${team.name}. Other teams they are on don't change.</p>
${effect}
${confirmForm(team, personHref(team, person, "remove"), "Remove from team")}`
	);
}

const renderDelete = (team: TeamDetails): Content =>
	page(
		`Delete ${team.name}?`,
		html`<p>This also deletes its list of people${team.hasWebhook ? " and its webhooks" : ""}. It can't be undone.</p>
${confirmForm(team, `${teamHref(team.id)}/delete`, "Delete team")}`
	);

export const teamPages = new Hono<AdminEnv>();

teamPages.use(...pageHeaders);

for (const guard of formGuards) teamPages.post("*", guard);

teamPages.onError((err, c) => {
	if (!(err instanceof NotFoundError)) throw err;
	return c.html(
		page(
			"Team not found",
			html`<p>This team doesn't exist. <a href="/admin/team">Back to all teams</a></p>`
		),
		404
	);
});

const teamOf = (c: Context<AdminEnv>) =>
	getTeamDetails(ctxOf(c), { teamId: c.req.param("teamId") as string });

const back = (c: Context<AdminEnv>, query: Record<string, string>) =>
	c.redirect(`${teamHref(c.req.param("teamId") as string)}?${new URLSearchParams(query)}`, 303);

/** Undefined when the person was removed while the request was on its way. */
const unlessGone = <T>(change: Promise<T>) =>
	change.catch((err) => {
		if (err instanceof NotFoundError) return undefined;
		throw err;
	});

async function refuse(
	c: Context<AdminEnv>,
	err: unknown,
	field: Field,
	typed: string,
	invalid: string
) {
	const conflict = err instanceof ConflictError;
	if (!conflict && !(err instanceof ValidationError)) throw err;
	const problem = { message: conflict ? err.message : invalid };
	return c.html(renderTeam(await teamOf(c), {}, { field, typed, problem }), conflict ? 409 : 422);
}

teamPages.get("/", async (c) =>
	c.html(renderList(await listTeamSummaries(ctxOf(c)), c.req.query("notice")))
);

teamPages.get("/:teamId", async (c) => c.html(renderTeam(await teamOf(c), c.req.query())));

for (const form of ["members", "rename", "members/:memberId/resend"]) {
	// Signing in again after a press comes back here without the form.
	teamPages.get(`/:teamId/${form}`, (c) => back(c, { notice: "signin" }));
}

teamPages.post("/:teamId/members", async (c) => {
	const typed = formText(await c.req.parseBody(), "email");
	try {
		const teamId = c.req.param("teamId");
		const added = await runOperation(memberOperations.add, ctxOf(c), { teamId, email: typed });
		return back(c, { added: added.id, email: emailCode(added) ?? "" });
	} catch (err) {
		return refuse(c, err, "email", typed, "Enter an email address, such as name@example.com");
	}
});

teamPages.post("/:teamId/rename", async (c) => {
	const typed = formText(await c.req.parseBody(), "name");
	try {
		const teamId = c.req.param("teamId");
		await runOperation(teamOperations.update, ctxOf(c), { teamId, name: typed });
		return back(c, { notice: "renamed" });
	} catch (err) {
		const invalid = typed.trim()
			? `Use ${NAME_MAX} characters or fewer for the team name`
			: "Enter a name for the team";
		return refuse(c, err, "name", typed, invalid);
	}
});

teamPages.post("/:teamId/members/:memberId/resend", async (c) => {
	await teamOf(c);
	const { teamId, memberId } = c.req.param();
	const member = await unlessGone(
		runOperation(memberOperations.update, ctxOf(c), { teamId, memberId })
	);
	if (!member) return back(c, { notice: "gone" });
	return back(c, { resent: memberId, email: emailCode(member) ?? "" });
});

teamPages.on(["GET", "POST"], "/:teamId/members/:memberId/remove", async (c) => {
	const team = await teamOf(c);
	const { teamId, memberId } = c.req.param();
	const person = team.people.find(({ id }) => id === memberId);
	if (!person) return back(c, { notice: "gone" });
	if (c.req.method === "GET") return c.html(renderRemove(team, person));
	const removed = await unlessGone(
		runOperation(memberOperations.remove, ctxOf(c), { teamId, memberId }).then(() => true)
	);
	return back(c, { notice: removed ? "removed" : "gone" });
});

teamPages.on(["GET", "POST"], "/:teamId/delete", async (c) => {
	const team = await teamOf(c);
	if (team.apps.length) return back(c, { notice: "apps" });
	if (c.req.method === "GET") return c.html(renderDelete(team));
	try {
		await runOperation(teamOperations.delete, ctxOf(c), { teamId: team.id });
	} catch (err) {
		// An app joined the team after the check above.
		if (err instanceof ConflictError) return back(c, { notice: "apps" });
		throw err;
	}
	return c.redirect("/admin/team?notice=deleted", 303);
});
