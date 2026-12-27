// Keys that let a tool or an agent use the API. Only a key's hash is kept.

import { z } from "zod";
import { audit, now, type ServiceCtx } from "./context";
import { ConflictError, NotFoundError, orConflict, ValidationError } from "./errors";

export const MAX_KEYS = 20;
export const KEY_NAME_MAX = 60;
const REVOKED_SHOWN = 20;
const USED_REFRESH_SEC = 3600;
const PREFIX = "fbk_";
export const KEY_SHAPE = /^fbk_[A-Za-z0-9_-]{43}$/;

const ALWAYS = ["alert.list", "alert.read"];

/** What a key can be allowed beside seeing alerts. */
export const KEY_ACTIONS = [
	{ id: "ack", label: "Acknowledge", operations: ["alert.ack"], ticked: true },
	{ id: "note", label: "Add notes", operations: ["alert.note"], ticked: true },
	{
		id: "resolve",
		label: "Resolve (with undo)",
		operations: ["alert.resolve", "alert.undo_resolve"],
		ticked: false,
	},
	{
		id: "mute",
		label: "Mute (with unmute)",
		operations: ["alert.mute", "alert.unmute"],
		ticked: false,
	},
] as const;

export const CreateKey = z.strictObject({
	name: z
		.string()
		.trim()
		.min(1, "Give the key a name.")
		.max(KEY_NAME_MAX, `A name can be at most ${KEY_NAME_MAX} characters.`)
		.regex(/^\P{Cc}*$/u, "Leave line breaks and other control characters out of the name."),
	apps: z.array(z.string()).min(1, "Choose at least one app."),
	actions: z.array(z.literal(KEY_ACTIONS.map((action) => action.id))),
});
export const ApiKeyId = z.strictObject({ keyId: z.string() });

interface Row {
	id: string;
	name: string;
	apps_json: string;
	actions_json: string;
	created_at: number;
	last_used_at: number | null;
	revoked_at: number | null;
}

async function hash(key: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const newKey = () =>
	PREFIX +
	btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");

const toKey = (row: Row) => {
	const operations = JSON.parse(row.actions_json) as string[];
	return {
		id: row.id,
		name: row.name,
		apps: JSON.parse(row.apps_json) as string[],
		actions: KEY_ACTIONS.filter((action) => operations.includes(action.operations[0])).map(
			(action) => action.id
		),
		createdAt: row.created_at,
		lastUsedAt: row.last_used_at,
		revokedAt: row.revoked_at,
	};
};

export type ApiKey = ReturnType<typeof toKey>;

/** The live keys, then the latest revoked ones, so that the history says what a name was. */
export async function listKeys({ env, orgId }: ServiceCtx) {
	const columns = "id, name, apps_json, actions_json, created_at, last_used_at, revoked_at";
	const [live, revoked] = await env.DB.batch<Row>([
		env.DB.prepare(
			`SELECT ${columns} FROM api_keys WHERE org_id = ? AND revoked_at IS NULL ORDER BY name`
		).bind(orgId),
		env.DB.prepare(
			`SELECT ${columns} FROM api_keys WHERE org_id = ? AND revoked_at IS NOT NULL
			ORDER BY revoked_at DESC LIMIT ${REVOKED_SHOWN}`
		).bind(orgId),
	]);
	return { keys: live.results.map(toKey), revoked: revoked.results.map(toKey) };
}

/** The answer holds the key. Nothing returns it again. */
export async function createKey(ctx: ServiceCtx, input: z.output<typeof CreateKey>) {
	const { env, orgId, actor } = ctx;
	const apps = [...new Set(input.apps)];
	const [known, held] = await env.DB.batch<{ total: number }>([
		env.DB.prepare(
			`SELECT COUNT(*) AS total FROM services
			WHERE org_id = ?1 AND id IN (SELECT value FROM json_each(?2))`
		).bind(orgId, JSON.stringify(apps)),
		env.DB.prepare(
			"SELECT COUNT(*) AS total FROM api_keys WHERE org_id = ? AND revoked_at IS NULL"
		).bind(orgId),
	]);
	if (known.results[0].total !== apps.length) {
		throw new ValidationError([{ field: "apps", message: "Choose apps from the list." }]);
	}
	if (held.results[0].total >= MAX_KEYS) {
		throw new ConflictError(`You can have ${MAX_KEYS} keys. Revoke one to make another.`);
	}
	const id = crypto.randomUUID();
	const key = newKey();
	const actions = [
		...ALWAYS,
		...KEY_ACTIONS.flatMap((action) =>
			input.actions.includes(action.id) ? action.operations : []
		),
	];
	await orConflict(
		env.DB.batch([
			env.DB.prepare(
				`INSERT INTO api_keys (id, org_id, name, key_hash, apps_json, actions_json, created_by, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
			).bind(
				id,
				orgId,
				input.name,
				await hash(key),
				JSON.stringify(apps),
				JSON.stringify(actions),
				actor,
				now()
			),
			audit(ctx, "api_key.create", id, { name: input.name, apps, actions }),
		]),
		"A key has had this name already. Names aren't reused, so choose another."
	);
	return { id, name: input.name, key };
}

export async function revokeKey(ctx: ServiceCtx, { keyId }: z.output<typeof ApiKeyId>) {
	const { env, orgId } = ctx;
	const row = await env.DB.prepare(
		"SELECT name, apps_json, actions_json FROM api_keys WHERE org_id = ? AND id = ? AND revoked_at IS NULL"
	)
		.bind(orgId, keyId)
		.first<Pick<Row, "name" | "apps_json" | "actions_json">>();
	if (!row) throw new NotFoundError("Key not found");
	await env.DB.batch([
		env.DB.prepare("UPDATE api_keys SET revoked_at = ? WHERE org_id = ? AND id = ?").bind(
			now(),
			orgId,
			keyId
		),
		audit(ctx, "api_key.revoke", keyId, {
			name: row.name,
			apps: JSON.parse(row.apps_json),
			actions: JSON.parse(row.actions_json),
		}),
	]);
}

export type FoundKey =
	| { ok: false; reason: "unknown" | "revoked"; keyId?: string }
	| {
			ok: true;
			keyId: string;
			name: string;
			apps: string[];
			actions: string[];
			lastUsedAt: number | null;
	  };

/** Read on every request, with no cache, so that revoking works at once. */
export async function findKey(
	env: ServiceCtx["env"],
	orgId: string,
	key: string
): Promise<FoundKey> {
	const row = await env.DB.prepare(
		`SELECT id, name, apps_json, actions_json, last_used_at, revoked_at FROM api_keys
		WHERE org_id = ? AND key_hash = ?`
	)
		.bind(orgId, await hash(key))
		.first<Row>();
	if (!row) return { ok: false, reason: "unknown" };
	if (row.revoked_at !== null) return { ok: false, reason: "revoked", keyId: row.id };
	return {
		ok: true,
		keyId: row.id,
		name: row.name,
		apps: JSON.parse(row.apps_json),
		actions: JSON.parse(row.actions_json),
		lastUsedAt: row.last_used_at,
	};
}

/** Saved at most once an hour. A failure is no reason to refuse the request. */
export async function markKeyUsed(
	env: ServiceCtx["env"],
	orgId: string,
	{ keyId, lastUsedAt }: { keyId: string; lastUsedAt: number | null }
): Promise<void> {
	const at = now();
	if (lastUsedAt !== null && at - lastUsedAt < USED_REFRESH_SEC) return;
	try {
		await env.DB.prepare("UPDATE api_keys SET last_used_at = ? WHERE org_id = ? AND id = ?")
			.bind(at, orgId, keyId)
			.run();
	} catch (err) {
		console.error("recording when a key was last used failed", { keyId, err: String(err) });
	}
}
