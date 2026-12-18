import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";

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
}
