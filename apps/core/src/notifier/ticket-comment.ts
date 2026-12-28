// The comment an alert's ticket is due because the alert came back, held in its Durable Object
// until Projektor has it, on the webhooks' retry schedule. Not a queue: the notifications
// consumer takes one at a time, so a hanging Projektor would make emails wait.

import { retryDelaySec } from "../backoff";
import type { Env } from "../env";
import type { IncidentIdentity } from "../incident-types";
import { type Comeback, commentOnReturn } from "../services/handoffs";
import { projektorConfig } from "./projektor";

const GIVE_UP_AFTER_SEC = 24 * 60 * 60;
const KEY = "ticketComment";

interface Held extends Comeback {
	id: string;
	attempts: number;
	nextAt: number;
}

const now = () => Math.floor(Date.now() / 1000);

export class TicketComment {
	constructor(
		private storage: DurableObjectStorage,
		private env: Env
	) {}

	/** Only one waits for each alert: a newer return takes the place of an older one. */
	keep(comeback: Comeback): void {
		if (!projektorConfig(this.env)) return;
		this.storage.kv.put<Held>(KEY, {
			...comeback,
			id: crypto.randomUUID(),
			attempts: 0,
			nextAt: 0,
		});
	}

	clear(): void {
		this.storage.kv.delete(KEY);
	}

	/** When there is next something to do, in seconds. */
	nextDueAt(): number | undefined {
		const held = this.storage.kv.get<Held>(KEY);
		return held && Math.max(held.nextAt, now());
	}

	async run(incident: IncidentIdentity, muted: boolean): Promise<void> {
		const held = this.storage.kv.get<Held>(KEY);
		if (!held || held.nextAt > now()) return;
		let done = muted;
		if (!done) {
			try {
				done = await commentOnReturn(this.env, incident, held);
			} catch (err) {
				console.error("commenting on an alert's ticket failed", { err: String(err) });
			}
		}
		// The alert can have come back again, or been deleted, while Projektor was asked.
		if (this.storage.kv.get<Held>(KEY)?.id !== held.id) return;
		const giveUpAt = held.at + GIVE_UP_AFTER_SEC;
		if (done || now() >= giveUpAt) return this.clear();
		const attempts = held.attempts + 1;
		const nextAt = Math.min(now() + retryDelaySec(attempts), giveUpAt);
		this.storage.kv.put<Held>(KEY, { ...held, attempts, nextAt });
	}
}
