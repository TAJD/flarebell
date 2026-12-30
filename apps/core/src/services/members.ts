import { z } from "zod";
import type { TeamMemberRow } from "../db/schema";
import type { Env } from "../env";
import { createNotifier, describeError } from "../notifier/email";
import { sendOpenAlerts } from "../notifier/index";
import { renderConfirmation } from "../notifier/render";
import { reportSelf } from "../notifier/self";
import { audit, now, type ServiceCtx } from "./context";
import { ConflictError, NotFoundError, orConflict } from "./errors";
import { getTeam, TeamId } from "./teams";

const CONFIRM_WITHIN_SEC = 7 * 24 * 3600;
const LINK_GAP_SEC = 60;
const ALREADY_MEMBER = "This address is already on the team";
export const PLAN_RESTRICTED =
	"On the Workers Free plan, Cloudflare only delivers to addresses verified in your account. " +
	"Add this one as a destination address in Email Routing, then send the link again.";

export const EmailAddress = z.string().trim().toLowerCase().pipe(z.email().max(254));

export const MemberId = TeamId.extend({ memberId: z.string() });
export const AddMember = TeamId.extend({ email: EmailAddress });
export const UpdateMember = MemberId.extend({
	email: z
		.never({
			error:
				"An address can't be changed. Add the new address, wait for it to be confirmed, then remove the old one.",
		})
		.optional(),
});

export class LinkTooSoon extends ConflictError {}

const toMember = (row: TeamMemberRow) => ({
	id: row.id,
	teamId: row.team_id,
	email: row.email,
	verifiedAt: row.verified_at,
	createdAt: row.created_at,
});

const toHex = (bytes: Uint8Array) =>
	[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

async function sha256(value: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
	return toHex(new Uint8Array(digest));
}

export async function newToken() {
	const token = toHex(crypto.getRandomValues(new Uint8Array(32)));
	return { token, hash: await sha256(token), expiresAt: now() + CONFIRM_WITHIN_SEC };
}

export async function deliverConfirmation(
	env: Env,
	to: string,
	team: string,
	token: string
): Promise<"restricted" | "failed" | null> {
	const link = new URL(`/verify/${token}`, env.PUBLIC_URL).href;
	try {
		await createNotifier(env).send({ to, ...renderConfirmation(team, link) });
		return null;
	} catch (err) {
		console.error("sending a confirmation failed", { err: describeError(err) });
		return (err as { code?: string }).code === "E_RECIPIENT_PLAN_RESTRICTED"
			? "restricted"
			: "failed";
	}
}

async function sendConfirmation(env: Env, to: string, team: string, token: string) {
	const failure = await deliverConfirmation(env, to, team, token);
	if (!failure) return { sent: true };
	return {
		sent: false,
		error: failure === "restricted" ? PLAN_RESTRICTED : "The confirmation email could not be sent.",
	};
}

export const memberStatements = (
	ctx: ServiceCtx,
	{ memberId, teamId, email }: { memberId: string; teamId: string; email: string },
	{ hash, expiresAt }: { hash: string; expiresAt: number }
) => [
	ctx.env.DB.prepare(
		`INSERT INTO team_members
			(id, org_id, team_id, email, created_at, verify_token_hash, verify_expires_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)`
	).bind(memberId, ctx.orgId, teamId, email, now(), hash, expiresAt),
	audit(ctx, "member.add", memberId, { teamId, email }),
];

export async function listMembers(ctx: ServiceCtx, { teamId }: z.output<typeof TeamId>) {
	await getTeam(ctx, { teamId });
	const { results } = await ctx.env.DB.prepare(
		"SELECT * FROM team_members WHERE org_id = ? AND team_id = ? ORDER BY email"
	)
		.bind(ctx.orgId, teamId)
		.all<TeamMemberRow>();
	return { members: results.map(toMember) };
}

/** Those who get alerts come first, so that a limit leaves out the others. */
export async function teamPeople({ env, orgId }: ServiceCtx, teamId: string, limit: number) {
	const { results } = await env.DB.prepare(
		`SELECT id, email, verified_at, verify_expires_at FROM team_members
		WHERE org_id = ? AND team_id = ? ORDER BY verified_at IS NULL, email LIMIT ?`
	)
		.bind(orgId, teamId, limit)
		.all<Pick<TeamMemberRow, "id" | "email" | "verified_at" | "verify_expires_at">>();
	const at = now();
	return results.map((row) => ({
		id: row.id,
		email: row.email,
		confirmed: row.verified_at !== null,
		expired: row.verified_at === null && (row.verify_expires_at ?? 0) <= at,
	}));
}

export type Person = Awaited<ReturnType<typeof teamPeople>>[number];

export async function getMember(
	{ env, orgId }: ServiceCtx,
	{ teamId, memberId }: z.output<typeof MemberId>
) {
	const row = await env.DB.prepare(
		"SELECT * FROM team_members WHERE org_id = ? AND team_id = ? AND id = ?"
	)
		.bind(orgId, teamId, memberId)
		.first<TeamMemberRow>();
	if (!row) throw new NotFoundError("Member not found");
	return toMember(row);
}

export async function addMember(ctx: ServiceCtx, { teamId, email }: z.output<typeof AddMember>) {
	const team = await getTeam(ctx, { teamId });
	const memberId = crypto.randomUUID();
	const { token, hash, expiresAt } = await newToken();
	await orConflict(
		ctx.env.DB.batch(memberStatements(ctx, { memberId, teamId, email }, { hash, expiresAt })),
		ALREADY_MEMBER
	);
	const confirmation = await sendConfirmation(ctx.env, email, team.name, token);
	return { ...(await getMember(ctx, { teamId, memberId })), confirmation };
}

/** Sends a new link, unless the person has confirmed already. */
export async function updateMember(
	ctx: ServiceCtx,
	{ teamId, memberId }: z.output<typeof UpdateMember>
) {
	const { env, orgId, actor } = ctx;
	const team = await getTeam(ctx, { teamId });
	const { email } = await getMember(ctx, { teamId, memberId });
	const { token, hash, expiresAt } = await newToken();
	const [updated] = await env.DB.batch([
		env.DB.prepare(
			`UPDATE team_members SET verify_token_hash = ?, verify_expires_at = ?
			WHERE org_id = ? AND id = ? AND verified_at IS NULL
				AND (verify_expires_at IS NULL OR verify_expires_at <= ?)`
		).bind(hash, expiresAt, orgId, memberId, expiresAt - LINK_GAP_SEC),
		env.DB.prepare(
			`INSERT INTO audit_log (id, org_id, actor, action, target, detail_json, at)
			SELECT ?, org_id, ?, 'member.update', id, ?, ? FROM team_members
			WHERE org_id = ? AND id = ? AND verify_token_hash = ?`
		).bind(
			crypto.randomUUID(),
			actor,
			JSON.stringify({ teamId, email }),
			now(),
			orgId,
			memberId,
			hash
		),
	]);
	if (!updated.meta.changes) {
		const member = await getMember(ctx, { teamId, memberId });
		if (member.verifiedAt !== null) return member;
		throw new LinkTooSoon(
			"A link was sent to this person less than a minute ago, and it still works. Send a new one a minute after it."
		);
	}
	const confirmation = await sendConfirmation(env, email, team.name, token);
	return { ...(await getMember(ctx, { teamId, memberId })), confirmation };
}

export async function removeMember(ctx: ServiceCtx, ids: z.output<typeof MemberId>) {
	const { env, orgId, actor } = ctx;
	const { teamId, memberId } = ids;
	const { email } = await getMember(ctx, ids);
	// The audit row is written only by the request that removes the person.
	const [, removed] = await env.DB.batch([
		env.DB.prepare(
			`INSERT INTO audit_log (id, org_id, actor, action, target, detail_json, at)
			SELECT ?, org_id, ?, 'member.remove', id, ?, ? FROM team_members WHERE org_id = ? AND id = ?`
		).bind(crypto.randomUUID(), actor, JSON.stringify({ teamId, email }), now(), orgId, memberId),
		env.DB.prepare("DELETE FROM team_members WHERE org_id = ? AND id = ?").bind(orgId, memberId),
	]);
	if (!removed.meta.changes) throw new NotFoundError("Member not found");
}

export async function findInvitation(env: Env, token: string) {
	const row = await env.DB.prepare(
		`SELECT m.id, m.org_id, m.email, m.verified_at, t.name AS team FROM team_members m
		JOIN teams t ON t.id = m.team_id AND t.org_id = m.org_id
		WHERE m.verify_token_hash = ? AND m.verify_expires_at > ?`
	)
		.bind(await sha256(token), now())
		.first<{
			id: string;
			org_id: string;
			email: string;
			verified_at: number | null;
			team: string;
		}>();
	if (!row) throw new NotFoundError("Invitation not found");
	return row;
}

export async function confirmMember(env: Env, token: string) {
	const invitation = await findInvitation(env, token);
	if (invitation.verified_at === null) {
		const { id, org_id: orgId, email } = invitation;
		const [confirmed] = await env.DB.batch([
			env.DB.prepare(
				"UPDATE team_members SET verified_at = ? WHERE org_id = ? AND id = ? AND verify_token_hash = ? AND verified_at IS NULL"
			).bind(now(), orgId, id, await sha256(token)),
			audit({ env, orgId, actor: email }, "member.confirm", id),
		]);
		// Two presses can both get here; only the one that changed the row sends.
		if (confirmed.meta.changes > 0) {
			try {
				await sendOpenAlerts(env, orgId, id);
			} catch (err) {
				await reportSelf(env, "notifier", err);
			}
		}
	}
	return invitation;
}
