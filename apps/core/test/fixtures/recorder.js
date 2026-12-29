import { WorkerEntrypoint } from "cloudflare:workers";

const recorded = { ErrorEvents: [], Notifications: [], Email: [] };
const failing = new Set();

function recorder(name) {
	return class extends WorkerEntrypoint {
		async send(message) {
			if (failing.has(name)) throw new Error(`${name} is unavailable`);
			recorded[name].push(message);
			return { messageId: `${name}-${recorded[name].length}` };
		}
		async sendBatch(messages) {
			if (failing.has(name)) throw new Error(`${name} is unavailable`);
			for (const { body } of messages) recorded[name].push(body);
		}
		async metrics() {
			return { backlogCount: 0, backlogBytes: 0 };
		}
		async sent() {
			return recorded[name];
		}
		async fail(on) {
			if (on) failing.add(name);
			else failing.delete(name);
		}
		async reset() {
			recorded[name] = [];
			failing.delete(name);
		}
	};
}

export const ErrorEvents = recorder("ErrorEvents");
export const Notifications = recorder("Notifications");
export const Email = recorder("Email");

export default { fetch: () => new Response(null, { status: 404 }) };
