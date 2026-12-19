import { createNotifier, describeError } from "../notifier/email";
import { log } from "../notifier/index";
import { renderTest } from "../notifier/render";
import { getApp } from "./apps";
import { audit, now, type ServiceCtx } from "./context";
import { ConflictError, NotFoundError } from "./errors";

const TEST_GAP_SEC = 60;

export class TestTooSoon extends ConflictError {}
export class NoConfirmedMembers extends ConflictError {}

export async function sendTestAlert(ctx: ServiceCtx, serviceId: string): Promise<void> {
	const app = await getApp(ctx, serviceId);
	if (!app) throw new NotFoundError("App not found");
	const recipients = app.members.filter((m) => m.confirmed).map((m) => m.email);
	if (recipients.length === 0) throw new NoConfirmedMembers("No one on the team has confirmed yet");
	const at = now();
	if (app.lastTest && at - app.lastTest.sentAt < TEST_GAP_SEC) {
		throw new TestTooSoon("A test was sent less than a minute ago");
	}

	const url = new URL(`/admin/apps/${encodeURIComponent(serviceId)}`, ctx.env.PUBLIC_URL).href;
	const content = renderTest(app.name, url);
	const notifier = createNotifier(ctx.env);
	const entries = [];
	for (const recipient of recipients) {
		const entry = {
			orgId: ctx.orgId,
			incidentId: null,
			messageId: `test:${serviceId}:${at}`,
			transition: "test",
			recipient,
		};
		try {
			await notifier.send({ to: recipient, ...content });
			entries.push({ ...entry, status: "sent" as const });
		} catch (err) {
			entries.push({ ...entry, status: "failed" as const, error: describeError(err) });
		}
	}
	const failed = entries.filter((e) => e.status === "failed").length;
	await ctx.env.DB.batch([
		...entries.map((entry) => log(ctx.env.DB, entry)),
		audit(ctx, "service.test", serviceId, { sent: entries.length - failed, failed }),
	]);
}
