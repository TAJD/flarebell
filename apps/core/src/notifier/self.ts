import { normalize, toErrorInfo } from "@flarebell/shared";
import type { Env } from "../env";
import { createNotifier, describeError } from "./email";
import { type Content, renderSelfError } from "./render";

const REPEAT_AFTER_MS = 10 * 60 * 1000;

const lastSent = new Map<string, number>();

export async function reportSelf(env: Env, where: string, err: unknown): Promise<void> {
	const error = toErrorInfo(err);
	console.error("flarebell error", { where, err: describeError(err), stack: error.stack });
	const key = `${where}:${error.name}:${normalize(error.message)}`;
	await emailOperator(env, key, renderSelfError(where, error, env.PUBLIC_URL));
}

export async function emailOperator(env: Env, key: string, content: Content): Promise<void> {
	if (!env.OPERATOR_EMAIL) return;
	if (Date.now() < (lastSent.get(key) ?? 0) + REPEAT_AFTER_MS) return;
	lastSent.set(key, Date.now());
	try {
		await createNotifier(env).send({ to: env.OPERATOR_EMAIL, ...content });
	} catch (sendErr) {
		lastSent.delete(key);
		console.error("emailing the operator failed", { err: describeError(sendErr) });
	}
}
