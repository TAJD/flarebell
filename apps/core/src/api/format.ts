// The only code that builds an answer of the API. Each field is named here, so that nothing a
// service returns, such as who was emailed, gets out by being added to it.

import type { Env } from "../env";
import { stackFrames } from "../notifier/render";
import { keyName } from "../services/context";
import {
	type AlertActivity,
	type AlertNote,
	type AlertRow,
	type getAlert,
	isMuted,
	type listAlerts,
	markOf,
} from "../services/incidents";
import { alertObject, type WebhookAlert } from "../webhook-format";

const MAX_FRAMES = 20;

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

/** Who did something. A person's address is never given. */
function by(actor: string) {
	const name = keyName(actor);
	return name === undefined ? { kind: "person" } : { kind: "key", name };
}

const acknowledged = (state: AlertRow["state"], actor: string | null | undefined) =>
	state === "acked" && actor ? by(actor) : null;

type Stored = Omit<AlertRow, "emails" | "sends" | "confirmed" | "hooked" | "service">;

/** As D1 has it, which has no stack and only the start of the message. */
const fromRow = (row: Stored & { service: string }, versionTag?: string | null): WebhookAlert => ({
	id: row.id,
	title: row.title,
	state: row.state,
	kind: row.error_kind ?? "request",
	app: { id: row.service_id, name: row.service },
	environment: row.environment,
	fingerprint: row.app_fingerprint ?? row.fingerprint,
	count: row.count,
	openedAt: row.opened_at ?? undefined,
	firstSeenAt: row.first_seen_at,
	lastSeenAt: row.last_seen_at,
	firstSeenVersion: row.first_seen_version
		? { id: row.first_seen_version, tag: versionTag ?? undefined }
		: undefined,
	newInVersion: markOf(row) ?? undefined,
	error:
		row.error_name === null
			? undefined
			: { name: row.error_name, message: row.error_message ?? "" },
});

function shared(alert: WebhookAlert, mutedUntil: number | null | undefined, row: Stored, env: Env) {
	const muted = isMuted({ muted_until: mutedUntil ?? null }, Math.floor(Date.now() / 1000));
	return {
		...alertObject(alert, {
			publicUrl: env.PUBLIC_URL,
			withMessage: row.share_messages === 1,
		}),
		muted_until: muted ? iso(mutedUntil as number) : null,
	};
}

export function listAnswer(
	{ rows, counts }: Awaited<ReturnType<typeof listAlerts>>,
	tab: keyof typeof counts,
	env: Env
) {
	return {
		alerts: rows.map((row) => ({
			...shared(fromRow(row, row.version_tag), row.muted_until, row, env),
			acknowledged_by: acknowledged(row.state, row.acked_by),
		})),
		total: counts[tab],
	};
}

const note = ({ actor, at, body }: AlertNote) => ({ by: by(actor), at: iso(at), text: body });

export function alertAnswer(found: Awaited<ReturnType<typeof getAlert>>, env: Env) {
	const current = found.current;
	const alert: WebhookAlert = current
		? { ...current.asSent, id: found.id }
		: fromRow(found, found.version?.tag);
	const object = shared(alert, current ? current.mutedUntil : found.muted_until, found, env);
	const acker = found.activity.find((a: AlertActivity) => a.action === "incident.ack")?.actor;
	const { error } = alert;
	return {
		...object,
		error: object.error && {
			...object.error,
			frames: stackFrames(
				{ name: error?.name ?? "", message: error?.message ?? "", stack: current?.stack },
				MAX_FRAMES
			),
		},
		acknowledged_by: acknowledged(alert.state, acker),
		notes: found.notes.map(note).reverse(),
	};
}
