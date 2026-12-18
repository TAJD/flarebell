import { z } from "zod";
import type { ServiceCtx } from "../services/context";
import { getIncident, IncidentId } from "../services/incidents";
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

export interface Operation {
	method: "GET" | "POST" | "PATCH" | "DELETE";
	path: string;
	input: z.ZodObject;
	run(ctx: ServiceCtx, input: unknown): Promise<unknown>;
}

function operation<S extends z.ZodObject>(
	method: Operation["method"],
	path: string,
	input: S,
	run: (ctx: ServiceCtx, input: z.output<S>) => Promise<unknown>
): Operation {
	return { method, path, input, run: run as Operation["run"] };
}

const None = z.strictObject({});

export const operations = [
	operation("GET", "/teams", None, listTeams),
	operation("POST", "/teams", CreateTeam, createTeam),
	operation("GET", "/teams/:teamId", TeamId, getTeam),
	operation("PATCH", "/teams/:teamId", UpdateTeam, updateTeam),
	operation("DELETE", "/teams/:teamId", TeamId, deleteTeam),

	operation("GET", "/teams/:teamId/members", TeamId, listMembers),
	operation("POST", "/teams/:teamId/members", AddMember, addMember),
	operation("GET", "/teams/:teamId/members/:memberId", MemberId, getMember),
	operation("PATCH", "/teams/:teamId/members/:memberId", UpdateMember, updateMember),
	operation("DELETE", "/teams/:teamId/members/:memberId", MemberId, removeMember),

	operation("GET", "/services", None, listServices),
	operation("POST", "/services", CreateService, createService),
	operation("GET", "/services/:serviceId", ServiceId, getService),
	operation("PATCH", "/services/:serviceId", UpdateService, updateService),
	operation("DELETE", "/services/:serviceId", ServiceId, deleteService),

	operation("GET", "/services/:serviceId/rules", ServiceId, listRules),
	operation("POST", "/services/:serviceId/rules", CreateRule, createRule),
	operation("GET", "/services/:serviceId/rules/:ruleId", RuleId, getRule),
	operation("PATCH", "/services/:serviceId/rules/:ruleId", UpdateRule, updateRule),
	operation("DELETE", "/services/:serviceId/rules/:ruleId", RuleId, deleteRule),

	operation("GET", "/services/:serviceId/integrations", ServiceId, listIntegrations),
	operation("POST", "/services/:serviceId/integrations", CreateIntegration, createIntegration),
	operation(
		"GET",
		"/services/:serviceId/integrations/:integrationId",
		IntegrationId,
		getIntegration
	),
	operation(
		"PATCH",
		"/services/:serviceId/integrations/:integrationId",
		UpdateIntegration,
		updateIntegration
	),
	operation(
		"DELETE",
		"/services/:serviceId/integrations/:integrationId",
		IntegrationId,
		deleteIntegration
	),
	operation("POST", "/services/:serviceId/integrations/:integrationId/keys", AddKey, addKey),
	operation(
		"DELETE",
		"/services/:serviceId/integrations/:integrationId/keys/:keyId",
		KeyId,
		removeKey
	),

	operation("GET", "/incidents/:incidentId", IncidentId, getIncident),
];
