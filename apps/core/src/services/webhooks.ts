import { z } from "zod";
import { latestResult, newSecret, postWebhook } from "../notifier/webhook";
import { webhookBody } from "../webhook-format";
import { audit, now, type ServiceCtx } from "./context";
import { ConflictError, NotFoundError, orConflict, ValidationError } from "./errors";
import { getTeam, TeamId } from "./teams";

export const MAX_WEBHOOKS = 5;
export const URL_MAX = 2000;
export const NAME_MAX = 100;

export const WebhookId = TeamId.extend({ webhookId: z.string() });
export const AddWebhook = TeamId.extend({
	name: z
		.string()
		.trim()
		.min(1, "Give the webhook a name.")
		.max(NAME_MAX, `A name can be at most ${NAME_MAX} characters.`),
	url: z
		.string()
		.trim()
		.min(1, "Enter the address to send to.")
		.max(URL_MAX, `An address can be at most ${URL_MAX.toLocaleString("en-US")} characters.`),
});

interface Row {
	id: string;
	team_id: string;
	name: string;
	url: string;
	secret: string;
	created_at: number;
	last_ok_at: number | null;
	last_error: string | null;
	last_error_at: number | null;
}

/** Everything about a webhook that may be shown: of its address, the host only. */
const toWebhook = (row: Row) => ({
	id: row.id,
	teamId: row.team_id,
	name: row.name,
	host: new URL(row.url).host,
	createdAt: row.created_at,
	lastOkAt: row.last_ok_at,
	lastError: row.last_error,
	lastErrorAt: row.last_error_at,
});

export type Webhook = ReturnType<typeof toWebhook>;

/** The address to store. The messages never repeat what was entered. */
function checkAddress(entered: string, publicUrl: string): URL {
	const refuse = (message: string) => new ValidationError([{ field: "url", message }]);
	const url = URL.canParse(entered) ? new URL(entered) : undefined;
	if (url?.protocol !== "https:") throw refuse("Enter an address that starts with https://");
	if (url.username || url.password) {
		throw refuse("Leave the user name and password out of the address.");
	}
	const host = (name: string) => name.replace(/\.$/, "");
	if (host(url.hostname) === host(new URL(publicUrl).hostname)) {
		throw refuse("This is Flarebell's own address. Enter the address of the receiver.");
	}
	return url;
}

async function find(
	{ env, orgId }: ServiceCtx,
	{ teamId, webhookId }: z.output<typeof WebhookId>
): Promise<Row> {
	const row = await env.DB.prepare(
		"SELECT * FROM webhooks WHERE org_id = ? AND team_id = ? AND id = ?"
	)
		.bind(orgId, teamId, webhookId)
		.first<Row>();
	if (!row) throw new NotFoundError("Webhook not found");
	return row;
}

export async function listWebhooks(ctx: ServiceCtx, { teamId }: z.output<typeof TeamId>) {
	await getTeam(ctx, { teamId });
	const { results } = await ctx.env.DB.prepare(
		"SELECT * FROM webhooks WHERE org_id = ? AND team_id = ? ORDER BY name"
	)
		.bind(ctx.orgId, teamId)
		.all<Row>();
	return { webhooks: results.map(toWebhook) };
}

/** The answer holds the signing secret. Nothing returns it again. */
export async function addWebhook(
	ctx: ServiceCtx,
	{ teamId, name, url }: z.output<typeof AddWebhook>
) {
	await getTeam(ctx, { teamId });
	const address = checkAddress(url, ctx.env.PUBLIC_URL);
	const held = await ctx.env.DB.prepare(
		"SELECT COUNT(*) AS total FROM webhooks WHERE org_id = ? AND team_id = ?"
	)
		.bind(ctx.orgId, teamId)
		.first<number>("total");
	if ((held ?? 0) >= MAX_WEBHOOKS) {
		throw new ConflictError(
			`A team can have ${MAX_WEBHOOKS} webhooks. Remove one before adding another.`
		);
	}
	const webhookId = crypto.randomUUID();
	const secret = newSecret();
	await orConflict(
		ctx.env.DB.batch([
			ctx.env.DB.prepare(
				`INSERT INTO webhooks (id, org_id, team_id, name, url, secret, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?)`
			).bind(webhookId, ctx.orgId, teamId, name, address.href, secret, now()),
			audit(ctx, "webhook.add", webhookId, { teamId, name, host: address.host }),
		]),
		"The team already has a webhook with this name."
	);
	return { ...toWebhook(await find(ctx, { teamId, webhookId })), secret };
}

export async function removeWebhook(ctx: ServiceCtx, ids: z.output<typeof WebhookId>) {
	const { name, host } = toWebhook(await find(ctx, ids));
	await ctx.env.DB.batch([
		ctx.env.DB.prepare("DELETE FROM webhooks WHERE org_id = ? AND id = ?").bind(
			ctx.orgId,
			ids.webhookId
		),
		audit(ctx, "webhook.remove", ids.webhookId, { teamId: ids.teamId, name, host }),
	]);
}

/** Sends a made-up alert now, once, and says what happened. */
export async function testWebhook(ctx: ServiceCtx, ids: z.output<typeof WebhookId>) {
	const row = await find(ctx, ids);
	const { name, host } = toWebhook(row);
	const at = now();
	const body = webhookBody(
		"alert.test",
		at,
		{
			id: "test",
			title: "Test alert from Flarebell",
			state: "open",
			kind: "request",
			app: { id: "test", name: "example" },
			environment: "production",
			fingerprint: "test",
			count: 1,
			openedAt: at,
			firstSeenAt: at,
			lastSeenAt: at,
			error: { name: "TestError", message: "" },
		},
		{ publicUrl: ctx.env.PUBLIC_URL, withMessage: false }
	);
	const error = await postWebhook(row, { id: crypto.randomUUID(), body });
	await ctx.env.DB.batch([
		latestResult(ctx.env.DB, ctx.orgId, row.id, error, now()),
		audit(ctx, "webhook.test", row.id, { teamId: ids.teamId, name, host, error }),
	]);
	return { name, delivered: !error, error };
}
