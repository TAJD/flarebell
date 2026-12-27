import type { Env } from "../env";

/** A signed-in person may do everything; a key only the listed operations on the listed apps. */
export type Access = "full" | { apps: readonly string[]; actions: readonly string[] };

export interface ServiceCtx {
	env: Env;
	orgId: string;
	actor: string;
	access: Access;
}

/** For one parameter that goes to json_each. NULL means every app. */
export const appsOf = ({ access }: ServiceCtx) =>
	access === "full" ? null : JSON.stringify(access.apps);

const KEY_ACTOR = "key:";

export const keyActor = (name: string) => KEY_ACTOR + name;

/** The key's name, if a key did it. */
export const keyName = (actor: string) =>
	actor.startsWith(KEY_ACTOR) ? actor.slice(KEY_ACTOR.length) : undefined;

/** How a page or an email names who did something. */
export const actorName = (actor: string) => {
	const name = keyName(actor);
	return name === undefined ? actor : `${name} (key)`;
};

export const now = () => Math.floor(Date.now() / 1000);

export function audit(
	{ env, orgId, actor }: Pick<ServiceCtx, "env" | "orgId" | "actor">,
	action: string,
	target: string,
	detail: object = {}
): D1PreparedStatement {
	return env.DB.prepare(
		"INSERT INTO audit_log (id, org_id, actor, action, target, detail_json, at) VALUES (?, ?, ?, ?, ?, ?, ?)"
	).bind(crypto.randomUUID(), orgId, actor, action, target, JSON.stringify(detail), now());
}
