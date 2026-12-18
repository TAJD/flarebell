import { WorkerEntrypoint } from "cloudflare:workers";
import { type ErrorEventInput, ErrorEventSchema, scrub } from "@flarebell/shared";
import { recordEvents } from "./consumer";
import type { Env } from "./env";

export class ReportEntrypoint extends WorkerEntrypoint<Env> {
	async report(input: ErrorEventInput): Promise<{ accepted: boolean }> {
		const parsed = ErrorEventSchema.safeParse(input);
		if (!parsed.success) {
			console.warn("rejected an invalid event", {
				issues: parsed.error.issues.map(({ path, code }) => ({ path: path.join("."), code })),
			});
			return { accepted: false };
		}
		const event = scrub(parsed.data);
		try {
			await this.env.ERROR_EVENTS.send(event);
			return { accepted: true };
		} catch (err) {
			console.warn("error-events queue unavailable, recording directly", { err: String(err) });
			const [accepted] = await recordEvents(this.env, [event]);
			return { accepted };
		}
	}
}
