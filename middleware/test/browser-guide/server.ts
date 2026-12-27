import { readReport } from "./browser-report";
import { flarebell } from "./flarebell";

// Reports one visitor may send in a minute. Addresses are only held as salted hashes, in memory.
const PER_MINUTE = 10;
const salt = crypto.randomUUID();
const counts = new Map<string, number>();
let minute = 0;

async function allowed(address: string): Promise<boolean> {
	const now = Math.floor(Date.now() / 60_000);
	if (now !== minute) counts.clear();
	minute = now;
	const bytes = new TextEncoder().encode(salt + address);
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	const key = String.fromCharCode(...new Uint8Array(digest));
	const count = (counts.get(key) ?? 0) + 1;
	counts.set(key, count);
	return count <= PER_MINUTE;
}

export async function reportBrowserError(request: Request, address: string): Promise<Response> {
	try {
		const report = (await allowed(address)) ? await readReport(request) : undefined;
		if (report) {
			const error = new Error(report.message);
			error.name = report.name;
			error.stack = report.stack;
			flarebell.report(error, { errorKind: "browser", path: report.path });
		}
	} catch {}
	return new Response(null, { status: 204 });
}
