import type { Env } from "../env";

export interface ServiceCtx {
	env: Env;
	orgId: string;
	actor: string;
}

export const now = () => Math.floor(Date.now() / 1000);

export function audit(
	{ env, orgId, actor }: ServiceCtx,
	action: string,
	target: string,
	detail: object = {}
): D1PreparedStatement {
	return env.DB.prepare(
		"INSERT INTO audit_log (id, org_id, actor, action, target, detail_json, at) VALUES (?, ?, ?, ?, ?, ?, ?)"
	).bind(crypto.randomUUID(), orgId, actor, action, target, JSON.stringify(detail), now());
}
