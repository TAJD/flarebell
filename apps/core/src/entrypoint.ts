import { WorkerEntrypoint } from "cloudflare:workers";
import type { ErrorEventInput } from "@flarebell/shared";
import { recordEvents } from "./consumer";
import type { Env } from "./env";
import { prepareEvents } from "./intake";
import { validateEvent } from "./validate-event";

export class ReportEntrypoint extends WorkerEntrypoint<Env> {
	async report(input: ErrorEventInput): Promise<{ accepted: boolean }> {
		const { event, issues } = validateEvent(input);
		if (!event) {
			console.warn("rejected an invalid event", { issues });
			return { accepted: false };
		}
		const [queued] = await prepareEvents(this.env, [event]);
		try {
			await this.env.ERROR_EVENTS.send(queued);
			return { accepted: true };
		} catch (err) {
			console.warn("error-events queue unavailable, recording directly", { err: String(err) });
			const [accepted] = await recordEvents(this.env, [queued]);
			return { accepted };
		}
	}
}
