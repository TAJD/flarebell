import { ERROR_KINDS } from "@flarebell/shared";
import { z } from "zod";
import {
	acknowledgeAlert,
	addNote,
	MUTE_LENGTHS,
	muteAlert,
	resolveAlert,
	undoResolveAlert,
	unmuteAlert,
} from "../services/alert-actions";
import { ApiKeyId, CreateKey, createKey, listKeys, revokeKey } from "../services/api-keys";
import type { ServiceCtx } from "../services/context";
import { ForbiddenError, ValidationError } from "../services/errors";
import {
	handoffStatus,
	SendToAgent,
	SetProject,
	sendToAgent,
	setProject,
	startHandoffs,
	stopHandoffs,
} from "../services/handoffs";
import { ALERT_TABS, getAlert, getIncident, IncidentId, listAlerts } from "../services/incidents";
import {
	AddKey,
	addKey,
	CreateIntegration,
	createIntegration,
	deleteIntegration,
	getIntegration,
	IntegrationId,
	KeyId,
	listIntegrations,
	removeKey,
	UpdateIntegration,
	updateIntegration,
} from "../services/integrations";
import {
	AddMember,
	addMember,
	getMember,
	listMembers,
	MemberId,
	removeMember,
	UpdateMember,
	updateMember,
} from "../services/members";
import {
	CreateRule,
	createRule,
	deleteRule,
	getRule,
	listRules,
	RuleId,
	UpdateRule,
	updateRule,
} from "../services/rules";
import {
	CreateService,
	createService,
	deleteService,
	getService,
	listServices,
	ServiceId,
	UpdateService,
	updateService,
} from "../services/services";
import { readStatus } from "../services/status";
import {
	CreateTeam,
	createTeam,
	deleteTeam,
	getTeam,
	listTeams,
	TeamId,
	UpdateTeam,
	updateTeam,
} from "../services/teams";
import {
	AddWebhook,
	addWebhook,
	listWebhooks,
	removeWebhook,
	testWebhook,
	WebhookId,
} from "../services/webhooks";
import { DEMO_OPERATIONS, isDemo } from "./demo";

type Method = "GET" | "POST" | "PATCH" | "DELETE";

/** Where the API offers an operation, under /api/v1. */
export interface ApiRoute {
	method: "GET" | "POST";
	path: string;
	summary: string;
}

declare const RESULT: unique symbol;

export interface Operation<S extends z.ZodObject = z.ZodObject, R = unknown> {
	readonly name: string;
	readonly input: S;
	/** Whether a key can be given it. Otherwise it is for people only. */
	readonly forKeys?: boolean;
	readonly method?: Method;
	readonly path?: string;
	readonly api?: ApiRoute;
	readonly [RESULT]?: R;
}

type Run = (ctx: ServiceCtx, input: unknown) => Promise<unknown>;

// Not on the operation, so that runOperation is the only way to run one.
const runs = new WeakMap<Operation, Run>();

function operation<S extends z.ZodObject, R>(
	name: string,
	input: S,
	run: (ctx: ServiceCtx, input: z.output<S>) => Promise<R>,
	how: { forKeys?: boolean; method?: Method; path?: string; api?: ApiRoute } = {}
): Operation<S, R> {
	const declared: Operation<S, R> = { name, input, ...how };
	runs.set(declared, run as Run);
	return declared;
}

export const mayRun = ({ env, access }: ServiceCtx, { name, forKeys }: Operation) =>
	(!isDemo(env) || DEMO_OPERATIONS.includes(name)) &&
	(access === "full" || (!!forKeys && access.actions.includes(name)));

export async function runOperation<S extends z.ZodObject, R>(
	operation: Operation<S, R>,
	ctx: ServiceCtx,
	input: z.input<S>
): Promise<R> {
	if (!mayRun(ctx, operation)) throw new ForbiddenError("Not allowed");
	const parsed = operation.input.safeParse(input);
	if (!parsed.success) throw ValidationError.fromZod(parsed.error);
	return (runs.get(operation) as Run)(ctx, parsed.data) as Promise<R>;
}

const None = z.strictObject({});
const AlertId = z.strictObject({ alertId: z.string() });
const AlertList = z.strictObject({
	serviceId: z.string().nullable(),
	tab: z.literal(ALERT_TABS.map((tab) => tab.id)),
	errorKind: z.enum(ERROR_KINDS).nullable(),
});
export const NOTE_MAX = 2000;
const Note = AlertId.extend({
	text: z
		.string()
		.overwrite((text) => text.replaceAll("\r\n", "\n"))
		.trim()
		.min(1, "Write the note first.")
		.max(NOTE_MAX, `A note can be at most ${NOTE_MAX.toLocaleString("en-US")} characters.`),
});
const Mute = AlertId.extend({ for: z.literal(MUTE_LENGTHS.map((length) => length.id)) });

const STATUS_TABS = {
	open: "review",
	acknowledged: "acked",
	resolved: "resolved",
	muted: "muted",
} as const;
export const ApiListQuery = z.strictObject({
	status: z.enum(["open", "acknowledged", "resolved", "muted"]).default("open"),
	app: z.string().optional().describe("An app's `id`, to list its alerts only"),
});
export const listInput = ({ status, app }: z.output<typeof ApiListQuery>) => ({
	serviceId: app ?? null,
	tab: STATUS_TABS[status],
	errorKind: null,
});

const onAlert = (path: string, summary: string): { forKeys: true; api: ApiRoute } => ({
	forKeys: true,
	api: { method: "POST", path: `/alerts/:alertId${path}`, summary },
});

export const alertOperations = {
	list: operation(
		"alert.list",
		AlertList,
		(ctx, { serviceId, tab, errorKind }) => listAlerts(ctx, serviceId, tab, errorKind),
		{ forKeys: true, api: { method: "GET", path: "/alerts", summary: "List alerts" } }
	),
	read: operation("alert.read", AlertId, (ctx, { alertId }) => getAlert(ctx, alertId), {
		forKeys: true,
		api: { method: "GET", path: "/alerts/:alertId", summary: "Read an alert" },
	}),
	ack: operation(
		"alert.ack",
		AlertId,
		(ctx, { alertId }) => acknowledgeAlert(ctx, alertId),
		onAlert("/acknowledge", "Acknowledge an alert")
	),
	resolve: operation(
		"alert.resolve",
		AlertId,
		(ctx, { alertId }) => resolveAlert(ctx, alertId),
		onAlert("/resolve", "Mark an alert as resolved")
	),
	undoResolve: operation(
		"alert.undo_resolve",
		AlertId,
		(ctx, { alertId }) => undoResolveAlert(ctx, alertId),
		onAlert("/undo-resolve", "Undo a resolve")
	),
	note: operation(
		"alert.note",
		Note,
		(ctx, { alertId, text }) => addNote(ctx, alertId, text),
		onAlert("/notes", "Add a note")
	),
	mute: operation(
		"alert.mute",
		Mute,
		(ctx, input) => {
			const length = MUTE_LENGTHS.find(({ id }) => id === input.for);
			return muteAlert(ctx, input.alertId, length?.seconds ?? null);
		},
		onAlert("/mute", "Mute an alert")
	),
	unmute: operation(
		"alert.unmute",
		AlertId,
		(ctx, { alertId }) => unmuteAlert(ctx, alertId),
		onAlert("/unmute", "Unmute an alert")
	),
};

export const teamOperations = {
	list: operation("team.list", None, listTeams, { method: "GET", path: "/teams" }),
	create: operation("team.create", CreateTeam, createTeam, { method: "POST", path: "/teams" }),
	read: operation("team.read", TeamId, getTeam, { method: "GET", path: "/teams/:teamId" }),
	update: operation("team.update", UpdateTeam, updateTeam, {
		method: "PATCH",
		path: "/teams/:teamId",
	}),
	delete: operation("team.delete", TeamId, deleteTeam, {
		method: "DELETE",
		path: "/teams/:teamId",
	}),
};

export const memberOperations = {
	list: operation("member.list", TeamId, listMembers, {
		method: "GET",
		path: "/teams/:teamId/members",
	}),
	add: operation("member.add", AddMember, addMember, {
		method: "POST",
		path: "/teams/:teamId/members",
	}),
	read: operation("member.read", MemberId, getMember, {
		method: "GET",
		path: "/teams/:teamId/members/:memberId",
	}),
	update: operation("member.update", UpdateMember, updateMember, {
		method: "PATCH",
		path: "/teams/:teamId/members/:memberId",
	}),
	remove: operation("member.remove", MemberId, removeMember, {
		method: "DELETE",
		path: "/teams/:teamId/members/:memberId",
	}),
};

export const webhookOperations = {
	list: operation("webhook.list", TeamId, listWebhooks, {
		method: "GET",
		path: "/teams/:teamId/webhooks",
	}),
	add: operation("webhook.add", AddWebhook, addWebhook, {
		method: "POST",
		path: "/teams/:teamId/webhooks",
	}),
	remove: operation("webhook.remove", WebhookId, removeWebhook, {
		method: "DELETE",
		path: "/teams/:teamId/webhooks/:webhookId",
	}),
	test: operation("webhook.test", WebhookId, testWebhook, {
		method: "POST",
		path: "/teams/:teamId/webhooks/:webhookId/test",
	}),
};

export const apiKeyOperations = {
	list: operation("api_key.list", None, listKeys),
	create: operation("api_key.create", CreateKey, createKey),
	revoke: operation("api_key.revoke", ApiKeyId, revokeKey),
};

export const handoffOperations = {
	send: operation("alert.send_to_agent", SendToAgent, sendToAgent),
	setProject: operation("handoff.set_project", SetProject, setProject),
	status: operation("handoff.status", None, handoffStatus),
	stop: operation("handoff.stop", None, stopHandoffs),
	start: operation("handoff.start", None, startHandoffs),
};

export const statusOperations = { read: operation("status.read", None, readStatus) };

export const operations: readonly Operation[] = [
	...Object.values(teamOperations),
	...Object.values(memberOperations),
	...Object.values(webhookOperations),
	...Object.values(apiKeyOperations),
	...Object.values(handoffOperations),
	...Object.values(statusOperations),

	operation("service.list", None, listServices, { method: "GET", path: "/services" }),
	operation("service.create", CreateService, createService, { method: "POST", path: "/services" }),
	operation("service.read", ServiceId, getService, { method: "GET", path: "/services/:serviceId" }),
	operation("service.update", UpdateService, updateService, {
		method: "PATCH",
		path: "/services/:serviceId",
	}),
	operation("service.delete", ServiceId, deleteService, {
		method: "DELETE",
		path: "/services/:serviceId",
	}),

	operation("rule.list", ServiceId, listRules, {
		method: "GET",
		path: "/services/:serviceId/rules",
	}),
	operation("rule.create", CreateRule, createRule, {
		method: "POST",
		path: "/services/:serviceId/rules",
	}),
	operation("rule.read", RuleId, getRule, {
		method: "GET",
		path: "/services/:serviceId/rules/:ruleId",
	}),
	operation("rule.update", UpdateRule, updateRule, {
		method: "PATCH",
		path: "/services/:serviceId/rules/:ruleId",
	}),
	operation("rule.delete", RuleId, deleteRule, {
		method: "DELETE",
		path: "/services/:serviceId/rules/:ruleId",
	}),

	operation("integration.list", ServiceId, listIntegrations, {
		method: "GET",
		path: "/services/:serviceId/integrations",
	}),
	operation("integration.create", CreateIntegration, createIntegration, {
		method: "POST",
		path: "/services/:serviceId/integrations",
	}),
	operation("integration.read", IntegrationId, getIntegration, {
		method: "GET",
		path: "/services/:serviceId/integrations/:integrationId",
	}),
	operation("integration.update", UpdateIntegration, updateIntegration, {
		method: "PATCH",
		path: "/services/:serviceId/integrations/:integrationId",
	}),
	operation("integration.delete", IntegrationId, deleteIntegration, {
		method: "DELETE",
		path: "/services/:serviceId/integrations/:integrationId",
	}),
	operation("key.add", AddKey, addKey, {
		method: "POST",
		path: "/services/:serviceId/integrations/:integrationId/keys",
	}),
	operation("key.remove", KeyId, removeKey, {
		method: "DELETE",
		path: "/services/:serviceId/integrations/:integrationId/keys/:keyId",
	}),

	operation("incident.read", IncidentId, getIncident, {
		method: "GET",
		path: "/incidents/:incidentId",
	}),

	...Object.values(alertOperations),
];
