// Flarebell's own open problems: one email to the operator when one starts, one when it's over.
// Kept in a Durable Object, because the database may be what failed.

import type { ErrorInfo } from "@flarebell/shared";
import type { Env } from "../env";
import { createNotifier, describeError, EmailFailure } from "./email";
import { type Content, renderEmailBack, renderSelfError, renderSelfOver } from "./render";

const TRY_AGAIN_SEC = 5 * 60;
const GIVE_UP_SEC = 7 * 24 * 60 * 60;
const PLACES_MAX = 10;

export interface ProblemReport {
	key: string;
	/** Email itself failed, so nothing is sent until an email gets through. */
	email: boolean;
	where: string;
	error: ErrorInfo;
	/** How long without it before it counts as over. */
	quietSec: number;
}

export interface Problem extends ProblemReport {
	places: string[];
	startedAt: number;
	reportedAt: number;
	/** When it was last known to fail. For email, that includes the tries made from here. */
	failedAt: number;
	told: boolean;
}

const now = () => Math.floor(Date.now() / 1000);

export class Problems {
	constructor(
		private readonly storage: DurableObjectStorage,
		private readonly env: Env
	) {
		storage.sql.exec("CREATE TABLE IF NOT EXISTS problems (key TEXT PRIMARY KEY, problem TEXT)");
	}

	async report(report: ProblemReport): Promise<void> {
		const at = now();
		const known = this.all().find(({ key }) => key === report.key);
		const places = new Set([...(known?.places ?? []), report.where]);
		const problem: Problem = {
			...(known ?? { ...report, startedAt: at, told: false }),
			places: [...places].slice(0, PLACES_MAX),
			reportedAt: at,
			failedAt: at,
		};
		this.save(problem);
		if (known) return;
		if (!problem.email) await this.tellStart(problem);
		await this.schedule();
	}

	async check(): Promise<void> {
		for (const problem of this.all()) {
			if (!isOver(problem)) {
				if (!problem.told && !problem.email) await this.tellStart(problem);
			} else if (now() - problem.reportedAt > GIVE_UP_SEC || (await this.tellOver(problem))) {
				this.storage.sql.exec("DELETE FROM problems WHERE key = ?", problem.key);
			}
		}
		await this.schedule();
	}

	private async tellStart({ key, where, error }: Problem): Promise<void> {
		const failed = await this.send(renderSelfError(where, error, this.env.PUBLIC_URL));
		if (!failed) this.change(key, { told: true });
	}

	private async tellOver(problem: Problem): Promise<boolean> {
		const render = problem.email ? renderEmailBack : renderSelfOver;
		const failed = await this.send(render(problem, this.env.PUBLIC_URL));
		if (problem.email && failed instanceof EmailFailure) {
			this.change(problem.key, { failedAt: now() });
		}
		return !failed;
	}

	private async send(content: Content): Promise<unknown> {
		try {
			await createNotifier(this.env).send({ to: this.env.OPERATOR_EMAIL ?? "", ...content });
		} catch (err) {
			console.error("emailing the operator failed", { err: describeError(err) });
			return err;
		}
	}

	private all(): Problem[] {
		return this.storage.sql
			.exec<{ problem: string }>("SELECT problem FROM problems ORDER BY rowid")
			.toArray()
			.map(({ problem }) => JSON.parse(problem));
	}

	private save(problem: Problem): void {
		this.storage.sql.exec(
			"INSERT INTO problems VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET problem = ?2",
			problem.key,
			JSON.stringify(problem)
		);
	}

	/** Reads it again first: it can be reported while an email is on its way. */
	private change(key: string, changes: Partial<Problem>): void {
		const problem = this.all().find((p) => p.key === key);
		if (problem) this.save({ ...problem, ...changes });
	}

	private async schedule(): Promise<void> {
		const due = this.all().map((problem) =>
			isOver(problem) || (!problem.told && !problem.email)
				? now() + TRY_AGAIN_SEC
				: problem.reportedAt + problem.quietSec
		);
		if (due.length > 0) await this.storage.setAlarm(Math.min(...due) * 1000);
	}
}

const isOver = ({ reportedAt, quietSec }: Problem) => now() - reportedAt >= quietSec;
