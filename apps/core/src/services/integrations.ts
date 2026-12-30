import { z } from "zod";
import type { IntegrationKeyRow, IntegrationRow } from "../db/schema";
import { clearIntegrationStates } from "../ingest/state";
import { audit, now, type ServiceCtx } from "./context";
import { ConflictError, NotFoundError, orConflict, ValidationError } from "./errors";
import { getService, ServiceId } from "./services";

export const MAX_KEYS = 2;
const ED25519_SPKI_PREFIX = [
	0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
];
const PEM = /^-----BEGIN PUBLIC KEY-----([A-Za-z0-9+/=\s]+)-----END PUBLIC KEY-----$/;

export const IntegrationId = ServiceId.extend({ integrationId: z.string() });
export const KeyId = IntegrationId.extend({ keyId: z.string() });
export const CreateIntegration = ServiceId.extend({
	environment: z.string().trim().min(1).max(50),
});
export const UpdateIntegration = IntegrationId.extend({ enabled: z.boolean() });
export const PRIVATE_KEY_PASTED =
	"That's the private key. Make a new pair, because this one has now been shared, then paste the public key.";
export const KEY_TOO_LONG = "That is too long to be a public key. Paste only the public key.";

export const AddKey = IntegrationId.extend({
	publicKey: z
		.string()
		.refine((value) => !value.includes("PRIVATE KEY"), { error: PRIVATE_KEY_PASTED, abort: true })
		.max(1000, KEY_TOO_LONG),
});

const ENV_TAKEN = "This service already has an integration for that environment";
const KEY_TAKEN = "This key is already registered on this integration";
const TOO_MANY_KEYS = `An integration can have at most ${MAX_KEYS} keys`;
const BAD_KEY = "Paste the whole Ed25519 public key, including its BEGIN and END lines";

const toKey = (row: IntegrationKeyRow) => ({
	id: row.id,
	publicKey: row.public_key,
	createdAt: row.created_at,
});

const toIntegration = (row: IntegrationRow, keys: IntegrationKeyRow[]) => ({
	id: row.id,
	serviceId: row.service_id,
	environment: row.environment,
	enabled: row.enabled === 1,
	keys: keys.filter((k) => k.integration_id === row.id).map(toKey),
	createdAt: row.created_at,
	updatedAt: row.updated_at,
});

async function canonicalPublicKey(input: string): Promise<string> {
	const body = PEM.exec(input.trim())?.[1];
	try {
		if (!body) throw new Error();
		const der = Uint8Array.from(atob(body.replace(/\s/g, "")), (c) => c.charCodeAt(0));
		if (der.length !== 44 || !ED25519_SPKI_PREFIX.every((byte, i) => der[i] === byte)) {
			throw new Error();
		}
		const key = await crypto.subtle.importKey("spki", der, { name: "Ed25519" }, true, ["verify"]);
		const spki = new Uint8Array((await crypto.subtle.exportKey("spki", key)) as ArrayBuffer);
		const base64 = btoa(String.fromCharCode(...spki))
			.match(/.{1,64}/g)
			?.join("\n");
		return `-----BEGIN PUBLIC KEY-----\n${base64}\n-----END PUBLIC KEY-----`;
	} catch {
		throw new ValidationError([{ field: "publicKey", message: BAD_KEY }]);
	}
}

async function keysOf({ env, orgId }: ServiceCtx, serviceId: string) {
	const { results } = await env.DB.prepare(
		`SELECT k.* FROM integration_keys k
			JOIN integrations i ON i.org_id = k.org_id AND i.id = k.integration_id
		WHERE k.org_id = ? AND i.service_id = ? ORDER BY k.created_at, k.id`
	)
		.bind(orgId, serviceId)
		.all<IntegrationKeyRow>();
	return results;
}

export async function listIntegrations(ctx: ServiceCtx, { serviceId }: z.output<typeof ServiceId>) {
	await getService(ctx, { serviceId });
	const { results } = await ctx.env.DB.prepare(
		"SELECT * FROM integrations WHERE org_id = ? AND service_id = ? ORDER BY environment"
	)
		.bind(ctx.orgId, serviceId)
		.all<IntegrationRow>();
	const keys = await keysOf(ctx, serviceId);
	return { integrations: results.map((row) => toIntegration(row, keys)) };
}

async function findIntegration(
	{ env, orgId }: ServiceCtx,
	{ serviceId, integrationId }: z.output<typeof IntegrationId>
) {
	const row = await env.DB.prepare(
		"SELECT * FROM integrations WHERE org_id = ? AND service_id = ? AND id = ?"
	)
		.bind(orgId, serviceId, integrationId)
		.first<IntegrationRow>();
	if (!row) throw new NotFoundError("Integration not found");
	return row;
}

export async function getIntegration(ctx: ServiceCtx, ids: z.output<typeof IntegrationId>) {
	const row = await findIntegration(ctx, ids);
	return toIntegration(row, await keysOf(ctx, ids.serviceId));
}

export const integrationStatements = (
	ctx: ServiceCtx,
	integrationId: string,
	{ serviceId, environment }: z.output<typeof CreateIntegration>,
	at: number,
	client: IntegrationRow["client"] = null
) => [
	ctx.env.DB.prepare(
		`INSERT INTO integrations (id, org_id, service_id, environment, enabled, created_at,
			updated_at, client)
		VALUES (?, ?, ?, ?, 1, ?, ?, ?)`
	).bind(integrationId, ctx.orgId, serviceId, environment, at, at, client),
	audit(ctx, "integration.create", integrationId, { serviceId, environment }),
];

export async function createIntegration(
	ctx: ServiceCtx,
	{ serviceId, environment }: z.output<typeof CreateIntegration>
) {
	await getService(ctx, { serviceId });
	const integrationId = crypto.randomUUID();
	await orConflict(
		ctx.env.DB.batch(integrationStatements(ctx, integrationId, { serviceId, environment }, now())),
		ENV_TAKEN
	);
	return getIntegration(ctx, { serviceId, integrationId });
}

export async function updateIntegration(
	ctx: ServiceCtx,
	{ serviceId, integrationId, enabled }: z.output<typeof UpdateIntegration>
) {
	await findIntegration(ctx, { serviceId, integrationId });
	await ctx.env.DB.batch([
		ctx.env.DB.prepare(
			"UPDATE integrations SET enabled = ?, updated_at = ? WHERE org_id = ? AND id = ?"
		).bind(Number(enabled), now(), ctx.orgId, integrationId),
		audit(ctx, "integration.update", integrationId, { enabled }),
	]);
	await clearIntegrationStates(ctx.env, ctx.orgId, [integrationId]);
	return getIntegration(ctx, { serviceId, integrationId });
}

export const integrationDeleteStatements = (
	ctx: ServiceCtx,
	{ serviceId, integrationId }: z.output<typeof IntegrationId>,
	environment: string
) => [
	ctx.env.DB.prepare("DELETE FROM integration_keys WHERE org_id = ? AND integration_id = ?").bind(
		ctx.orgId,
		integrationId
	),
	ctx.env.DB.prepare("DELETE FROM integrations WHERE org_id = ? AND id = ?").bind(
		ctx.orgId,
		integrationId
	),
	audit(ctx, "integration.delete", integrationId, { serviceId, environment }),
];

export async function deleteIntegration(ctx: ServiceCtx, ids: z.output<typeof IntegrationId>) {
	const { environment } = await findIntegration(ctx, ids);
	await ctx.env.DB.batch(integrationDeleteStatements(ctx, ids, environment));
	await clearIntegrationStates(ctx.env, ctx.orgId, [ids.integrationId]);
}

export async function addKey(
	ctx: ServiceCtx,
	{ serviceId, integrationId, publicKey }: z.output<typeof AddKey>
) {
	await findIntegration(ctx, { serviceId, integrationId });
	const canonical = await canonicalPublicKey(publicKey);
	const keyId = crypto.randomUUID();
	const at = now();
	const { DB } = ctx.env;
	const [inserted] = await orConflict(
		DB.batch([
			DB.prepare(
				`INSERT INTO integration_keys (id, org_id, integration_id, public_key, created_at)
				SELECT ?1, ?2, ?3, ?4, ?5
				WHERE (SELECT COUNT(*) FROM integration_keys WHERE org_id = ?2 AND integration_id = ?3) < ?6`
			).bind(keyId, ctx.orgId, integrationId, canonical, at, MAX_KEYS),
			DB.prepare(
				`INSERT INTO audit_log (id, org_id, actor, action, target, detail_json, at)
				SELECT ?1, ?2, ?3, 'integration_key.create', ?4, ?5, ?6
				WHERE EXISTS (SELECT 1 FROM integration_keys WHERE org_id = ?2 AND id = ?4)`
			).bind(
				crypto.randomUUID(),
				ctx.orgId,
				ctx.actor,
				keyId,
				JSON.stringify({ integrationId }),
				at
			),
		]),
		KEY_TAKEN
	);
	if (!inserted.meta.changes) throw new ConflictError(TOO_MANY_KEYS);
	await clearIntegrationStates(ctx.env, ctx.orgId, [integrationId]);
	return { id: keyId, publicKey: canonical, createdAt: at };
}

export async function removeKey(
	ctx: ServiceCtx,
	{ serviceId, integrationId, keyId }: z.output<typeof KeyId>
) {
	await findIntegration(ctx, { serviceId, integrationId });
	const key = await ctx.env.DB.prepare(
		"SELECT id FROM integration_keys WHERE org_id = ? AND integration_id = ? AND id = ?"
	)
		.bind(ctx.orgId, integrationId, keyId)
		.first();
	if (!key) throw new NotFoundError("Key not found");
	await ctx.env.DB.batch([
		ctx.env.DB.prepare("DELETE FROM integration_keys WHERE org_id = ? AND id = ?").bind(
			ctx.orgId,
			keyId
		),
		audit(ctx, "integration_key.delete", keyId, { integrationId }),
	]);
	await clearIntegrationStates(ctx.env, ctx.orgId, [integrationId]);
}
