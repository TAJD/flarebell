import { ERROR_KINDS } from "@flarebell/shared";
import { z } from "zod";
import type { RuleRow } from "../db/schema";
import { clearServiceConfig, DEFAULT_RULE } from "../rules-cache";
import { audit, now, type ServiceCtx } from "./context";
import { NotFoundError, orConflict } from "./errors";
import { getService, ServiceId } from "./services";

const WEEK_MIN = 7 * 24 * 60;

export const ruleFields = {
	routePattern: z
		.string()
		.max(500)
		.regex(/^[^*]+\*?$/, "* may only come at the end, after at least one other character")
		.nullable(),
	errorKind: z.enum(ERROR_KINDS).nullable(),
	count: z.int().min(1).max(1_000_000),
	windowMin: z.int().min(1).max(1440),
	cooldownMin: z.int().min(1).max(WEEK_MIN),
	resolveAfterMin: z.int().min(1).max(WEEK_MIN),
	hourlyCap: z.int().min(1).max(1000),
	enabled: z.boolean(),
	autoResolve: z.boolean(),
};

export const RuleId = ServiceId.extend({ ruleId: z.string() });
export const CreateRule = ServiceId.extend({
	routePattern: ruleFields.routePattern.default(null),
	errorKind: ruleFields.errorKind.default(null),
	count: ruleFields.count.default(DEFAULT_RULE.count),
	windowMin: ruleFields.windowMin.default(DEFAULT_RULE.windowMin),
	cooldownMin: ruleFields.cooldownMin.default(DEFAULT_RULE.cooldownMin),
	resolveAfterMin: ruleFields.resolveAfterMin.default(DEFAULT_RULE.resolveAfterMin),
	hourlyCap: ruleFields.hourlyCap.default(DEFAULT_RULE.hourlyCap),
	enabled: ruleFields.enabled.default(DEFAULT_RULE.enabled),
	autoResolve: ruleFields.autoResolve.default(DEFAULT_RULE.autoResolve),
});
export const UpdateRule = z.strictObject(ruleFields).partial().extend(RuleId.shape);

const TARGET_TAKEN = "This service already has a rule for that kind of error and route pattern";

/** The rule for the errors that no narrower rule covers. */
export const isMainRule = (rule: { routePattern: string | null; errorKind: string | null }) =>
	rule.routePattern === null && rule.errorKind === null;

const toRule = (row: RuleRow) => {
	const { count, windowMin } = JSON.parse(row.params_json) as { count: number; windowMin: number };
	return {
		id: row.id,
		serviceId: row.service_id,
		routePattern: row.route_pattern,
		errorKind: row.error_kind,
		count,
		windowMin,
		cooldownMin: row.cooldown_min,
		resolveAfterMin: row.resolve_after_min,
		hourlyCap: row.hourly_cap,
		enabled: row.enabled === 1,
		autoResolve: row.auto_resolve === 1,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
};

export async function listRules(ctx: ServiceCtx, { serviceId }: z.output<typeof ServiceId>) {
	await getService(ctx, { serviceId });
	const { results } = await ctx.env.DB.prepare(
		"SELECT * FROM rules WHERE org_id = ? AND service_id = ? ORDER BY route_pattern"
	)
		.bind(ctx.orgId, serviceId)
		.all<RuleRow>();
	return { rules: results.map(toRule) };
}

export async function getRule(
	{ env, orgId }: ServiceCtx,
	{ serviceId, ruleId }: z.output<typeof RuleId>
) {
	const row = await env.DB.prepare(
		"SELECT * FROM rules WHERE org_id = ? AND service_id = ? AND id = ?"
	)
		.bind(orgId, serviceId, ruleId)
		.first<RuleRow>();
	if (!row) throw new NotFoundError("Rule not found");
	return toRule(row);
}

export const ruleStatements = (
	ctx: ServiceCtx,
	ruleId: string,
	input: z.output<typeof CreateRule>,
	at: number
) => [
	ctx.env.DB.prepare(
		`INSERT INTO rules (id, org_id, service_id, route_pattern, params_json, cooldown_min,
			resolve_after_min, hourly_cap, enabled, auto_resolve, created_at, updated_at, error_kind)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
	).bind(
		ruleId,
		ctx.orgId,
		input.serviceId,
		input.routePattern,
		JSON.stringify({ count: input.count, windowMin: input.windowMin }),
		input.cooldownMin,
		input.resolveAfterMin,
		input.hourlyCap,
		Number(input.enabled),
		Number(input.autoResolve),
		at,
		at,
		input.errorKind
	),
	audit(ctx, "rule.create", ruleId, input),
];

export async function createRule(ctx: ServiceCtx, input: z.output<typeof CreateRule>) {
	const { serviceId } = input;
	const service = await getService(ctx, { serviceId });
	const ruleId = crypto.randomUUID();
	await orConflict(ctx.env.DB.batch(ruleStatements(ctx, ruleId, input, now())), TARGET_TAKEN);
	await clearServiceConfig(ctx.env, service.name, ctx.orgId);
	return getRule(ctx, { serviceId, ruleId });
}

export async function updateRule(
	ctx: ServiceCtx,
	{ serviceId, ruleId, ...changes }: z.output<typeof UpdateRule>
) {
	const service = await getService(ctx, { serviceId });
	const next = { ...(await getRule(ctx, { serviceId, ruleId })), ...changes };
	await orConflict(
		ctx.env.DB.batch([
			ctx.env.DB.prepare(
				`UPDATE rules SET route_pattern = ?, error_kind = ?, params_json = ?, cooldown_min = ?,
					resolve_after_min = ?, hourly_cap = ?, enabled = ?, auto_resolve = ?, updated_at = ?
				WHERE org_id = ? AND id = ?`
			).bind(
				next.routePattern,
				next.errorKind,
				JSON.stringify({ count: next.count, windowMin: next.windowMin }),
				next.cooldownMin,
				next.resolveAfterMin,
				next.hourlyCap,
				Number(next.enabled),
				Number(next.autoResolve),
				now(),
				ctx.orgId,
				ruleId
			),
			audit(ctx, "rule.update", ruleId, changes),
		]),
		TARGET_TAKEN
	);
	await clearServiceConfig(ctx.env, service.name, ctx.orgId);
	return getRule(ctx, { serviceId, ruleId });
}

export async function deleteRule(ctx: ServiceCtx, ids: z.output<typeof RuleId>) {
	const service = await getService(ctx, ids);
	const { routePattern, errorKind } = await getRule(ctx, ids);
	await ctx.env.DB.batch([
		ctx.env.DB.prepare("DELETE FROM rules WHERE org_id = ? AND id = ?").bind(ctx.orgId, ids.ruleId),
		audit(ctx, "rule.delete", ids.ruleId, { serviceId: ids.serviceId, routePattern, errorKind }),
	]);
	await clearServiceConfig(ctx.env, service.name, ctx.orgId);
}
