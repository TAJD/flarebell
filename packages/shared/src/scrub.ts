import type { ErrorEvent } from "./event";

const SECRET_HEADERS = new Set([
	"authorization",
	"proxy-authorization",
	"cookie",
	"set-cookie",
	"cf-access-jwt-assertion",
	"cf-access-client-secret",
	"x-api-key",
]);

const URL_QUERY = /(\bhttps?:\/\/[^\s?#"'`]+)\?[^\s"'`)]*/gi;
const POSTGRES_KEY = /(\bKey \([^\n=]{0,200}\)=\()([^\n]*)/g;
const BEARER = /\b(Bearer[ \t]+)([\w.~+/-]{8,}=*)/gi;
const JWT = /eyJ[\w-]*(\.eyJ[\w-]*\.[\w-]*)?/g;
const TOKEN =
	/(?<![A-Za-z0-9])(?:(?:gh[pousr]|npm)_[A-Za-z0-9]{16,}|github_pat_\w{20,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}|whsec_[A-Za-z0-9]{16,}|fbt_[\w.-]{20,}|sk-[\w-]{20,}|xox[abeoprs]-[A-Za-z0-9-]{10,}|glpat-[\w-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16})/g;
const MAYBE_EMAIL = /[\w.+-]+(@[\w-]+(?:\.[\w-]+)+)?/g;
// The inner lookbehind leaves a product version such as Chrome/120.0.0.0.
const IPV4 =
	/(?<![\w.])(?<!(?<![\w./-])[A-Za-z][\w.-]*\/)(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?!\w|\.\d)/g;
const HEX_AND_COLONS = /[0-9A-Fa-f:]{2,}/g;
const DIGIT_GROUPS = /\d+(?:[ -]\d+)*/g;

function ipv6(run: string, offset: number, text: string): string {
	const from = run.startsWith(":") && !run.startsWith("::") ? 1 : 0;
	const to = run.endsWith(":") && !run.endsWith("::") ? -1 : run.length;
	const address = run.slice(from, to);
	const end = offset + from + address.length;
	if (/\w/.test(text.charAt(offset + from - 1)) || /\w/.test(text.charAt(end))) return run;
	const groups = address.split(":");
	const filled = groups.filter(Boolean);
	const halves = address.split("::").length;
	const whole = halves === 1 && groups.length === 8 && filled.length === 8;
	const short = halves === 2 && filled.length < 8 && !address.includes(":::") && /\d/.test(address);
	if (!(whole || short) || filled.some((group) => group.length > 4)) return run;
	return `${run.slice(0, from)}[ip]${run.slice(from + address.length)}`;
}

function luhn(digits: string): boolean {
	let sum = 0;
	for (let i = 0; i < digits.length; i++) {
		const digit = Number(digits[digits.length - 1 - i]) * (i % 2 ? 2 : 1);
		sum += digit > 9 ? digit - 9 : digit;
	}
	return sum % 10 === 0;
}

function cards(run: string, offset: number, text: string): string {
	if (run.length < 13) return run;
	const parts = run.split(/([ -])/);
	const stuckBefore = /[\w.]/.test(text.charAt(offset - 1));
	const after = offset + run.length;
	const stuckAfter = /^(?:\w|\.\d)/.test(text.slice(after, after + 2));
	let out = "";
	for (let i = 0; i < parts.length; i += 2) {
		let last = -1;
		// Cards start with 2 to 6. Millisecond timestamps start with 1.
		if (/^[2-6]/.test(parts[i]) && !(i === 0 && stuckBefore)) {
			let digits = "";
			for (let j = i; j < parts.length && digits.length + parts[j].length <= 19; j += 2) {
				digits += parts[j];
				const stuck = j === parts.length - 1 && stuckAfter;
				if (digits.length >= 13 && !stuck && luhn(digits)) last = j;
			}
		}
		out += last < 0 ? parts[i] : "[card]";
		if (last >= 0) i = last;
		out += parts[i + 1] ?? "";
	}
	return out;
}

// Longer text is read this far and no further.
export const LONGEST = 8192;
const UNFINISHED_BEARER = /\bBearer[ \t]+[\w.~+/=-]*$/i;

// The start of a long text, without anything at its end that may be half a value.
export function headOf(input: string): string {
	if (input.length <= LONGEST) return input;
	const head = input.slice(0, LONGEST);
	const bearer = head.search(UNFINISHED_BEARER);
	let end = bearer < 0 ? head.length : bearer;
	const key = head.lastIndexOf("Key (", end);
	if (key > head.lastIndexOf("\n", end)) end = key;
	while (
		end > 0 &&
		(/[\w.+@:-]/.test(head.charAt(end - 1)) ||
			(head.charAt(end - 1) === " " && /\d/.test(head.charAt(end - 2))))
	) {
		end--;
	}
	return head.slice(0, end);
}

export const scrubText = (text: string) =>
	text
		.replace(URL_QUERY, "$1")
		.replace(POSTGRES_KEY, (_, key: string, rest: string) => {
			const close = rest.lastIndexOf(")");
			return `${key}[value]${close < 0 ? "" : rest.slice(close)}`;
		})
		.replace(BEARER, (all, scheme: string, value: string) =>
			/\d/.test(value) || value.length >= 24 ? `${scheme}[token]` : all
		)
		.replace(JWT, (run, rest?: string) => (rest ? "[token]" : run))
		.replace(TOKEN, "[token]")
		.replace(MAYBE_EMAIL, (run, domain?: string) => (domain ? "[email]" : run))
		.replace(IPV4, "[ip]")
		.replace(HEX_AND_COLONS, ipv6)
		.replace(DIGIT_GROUPS, cards);
const dropQuery = (path: string) => path.split(/[?#]/, 1)[0];

export function scrub(event: ErrorEvent): ErrorEvent {
	const { route, path, error, headers } = event;
	return {
		...event,
		...(route !== undefined && { route: dropQuery(route) }),
		...(path !== undefined && { path: scrubText(dropQuery(path)) }),
		...(error && {
			error: {
				name: error.name,
				message: scrubText(error.message),
				...(error.stack !== undefined && { stack: scrubText(error.stack) }),
			},
		}),
		...(headers && {
			headers: Object.fromEntries(
				Object.entries(headers)
					.filter(([name]) => !SECRET_HEADERS.has(name.toLowerCase()))
					.map(([name, value]) => [name, scrubText(value)])
			),
		}),
	};
}
