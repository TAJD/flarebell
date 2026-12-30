import type { ErrorKind } from "@flarebell/shared";
import type { RuleConfig } from "../incident-types";

export const KIND_PLURALS: Record<ErrorKind, string> = {
	request: "Web requests",
	page: "Pages",
	job: "Jobs",
	process: "Processes",
	log: "Logged errors",
	browser: "Browser errors",
};

export const UNIT_MINUTES = { minutes: 1, hours: 60, days: 1440 } as const;
export type Unit = keyof typeof UNIT_MINUTES;

/** A number of minutes in the largest unit that keeps it whole, so saving it back changes nothing. */
export function wholeUnit(min: number): [number, Unit] {
	const unit = min % 1440 === 0 ? "days" : min % 60 === 0 ? "hours" : "minutes";
	return [min / UNIT_MINUTES[unit], unit];
}

function length(min: number): string {
	const [n, unit] = wholeUnit(min);
	return `${n.toLocaleString("en-US")} ${n === 1 ? unit.slice(0, -1) : unit}`;
}

/** Not for a rule that alerts on the first error. */
export const afterWords = ({ count, windowMin }: Pick<RuleConfig, "count" | "windowMin">) =>
	`after ${count.toLocaleString("en-US")} of the same error in ${length(windowMin)}`;

export type Sentenced = Pick<
	RuleConfig,
	"enabled" | "count" | "windowMin" | "autoResolve" | "resolveAfterMin"
>;

export function ruleSentence(rule: Sentenced): string {
	if (!rule.enabled) return "Never alerts. These errors don't show on the Alerts page either.";
	const when = rule.count === 1 ? "Alerts on the first error." : `Alerts ${afterWords(rule)}.`;
	const ends =
		rule.autoResolve === false
			? "Ends only when someone resolves it."
			: `Ends after ${length(rule.resolveAfterMin)} without an error.`;
	return `${when} ${ends}`;
}

export function groupName(errorKind: ErrorKind | null, routePattern: string | null): string {
	const kind = errorKind ? KIND_PLURALS[errorKind] : "Errors";
	return routePattern === null ? kind : `${kind} named ${routePattern}`;
}
