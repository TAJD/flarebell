import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { type ProblemReport, Problems } from "../notifier/problems";

export const CLOCK_TOLERANCE_SEC = 60;

export class TokenReplay extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.storage.sql.exec(
			"CREATE TABLE IF NOT EXISTS seen (jti TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)"
		);
	}

	claim(jti: string, expiresAt: number): boolean {
		const { sql } = this.ctx.storage;
		sql.exec(
			"DELETE FROM seen WHERE expires_at + ? < ?",
			CLOCK_TOLERANCE_SEC,
			Math.floor(Date.now() / 1000)
		);
		return (
			sql
				.exec(
					"INSERT INTO seen (jti, expires_at) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING jti",
					jti,
					expiresAt
				)
				.toArray().length === 1
		);
	}

	// One object of this class keeps Flarebell's own problems instead. A class of its own would add a
	// migration to wrangler.toml, and an earlier version couldn't be deployed again after it.
	report(report: ProblemReport): Promise<void> {
		return new Problems(this.ctx.storage, this.env).report(report);
	}

	alarm(): Promise<void> {
		return new Problems(this.ctx.storage, this.env).check();
	}
}
