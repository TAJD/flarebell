import { readReport } from "./browser-report";
import { flarebell } from "./flarebell";

// Reports taken in a minute, from one visitor and from everyone, so that a flood can't crowd out
// your server's own errors. Addresses are only held as salted hashes, in memory.
const PER_VISITOR = 10;
const IN_TOTAL = 60;
const salt = crypto.randomUUID();
const counts = new Map<string, number>();
let minute = 0;
let taken = 0;

async function allowed(address: string): Promise<boolean> {
	const now = Math.floor(Date.now() / 60_000);
	if (now !== minute) {
		counts.clear();
		taken = 0;
	}
	minute = now;
	if (taken >= IN_TOTAL) return false;
	const bytes = new TextEncoder().encode(salt + address);
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	const key = String.fromCharCode(...new Uint8Array(digest));
	const count = (counts.get(key) ?? 0) + 1;
	counts.set(key, count);
	return count <= PER_VISITOR;
}

export async function reportBrowserError(request: Request, address: string): Promise<Response> {
	try {
		const report = (await allowed(address)) ? await readReport(request) : undefined;
		// Counted here, with nothing to wait for in between, so only good reports use up the total.
		if (report && taken < IN_TOTAL) {
			taken += 1;
			const error = new Error(report.message);
			error.name = report.name;
			error.stack = report.stack;
			flarebell.report(error, { errorKind: "browser", path: report.path });
		}
	} catch {}
	return new Response(null, { status: 204 });
}
