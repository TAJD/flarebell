import { normalize, toErrorInfo } from "@flarebell/shared";
import type { Env } from "../env";
import { createNotifier, describeError, EmailFailure } from "./email";
import { type Content, renderSelfError } from "./render";

const REPEAT_AFTER_MS = 10 * 60 * 1000;
const REPORT_AFTER_MS = 60 * 1000;
// Longer than the hour between two late retries, or a lasting problem would seem to stop.
const QUIET_SEC = 90 * 60;
const EMAIL_QUIET_SEC = 30 * 60;

const lastSent = new Map<string, number>();
const lastReported = new Map<string, number>();

/** `quietSec` is how long without the error before it counts as over. */
export async function reportSelf(
	env: Env,
	where: string,
	err: unknown,
	quietSec = QUIET_SEC
): Promise<void> {
	const error = toErrorInfo(err);
	console.error("flarebell error", { where, err: describeError(err), stack: error.stack });
	if (!env.OPERATOR_EMAIL) return;
	const email = err instanceof EmailFailure;
	// Not by place: when the database is down, the same error comes from everywhere.
	const key = email ? "email" : `${quietSec}:${error.name}:${normalize(error.message)}`;
	const seen = `${where}:${key}`;
	if (Date.now() < (lastReported.get(seen) ?? 0) + REPORT_AFTER_MS) return;
	lastReported.set(seen, Date.now());
	try {
		await env.TOKEN_REPLAY.getByName("flarebell:problems").report({
			key,
			email,
			where,
			error,
			quietSec: email ? EMAIL_QUIET_SEC : quietSec,
		});
	} catch (reportErr) {
		console.error("keeping a problem failed", { err: describeError(reportErr) });
		await emailOperator(env, key, renderSelfError(where, error, env.PUBLIC_URL));
	}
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
