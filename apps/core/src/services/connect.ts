import { z } from "zod";
import { clearServiceConfig } from "../rules-cache";
import { now, type ServiceCtx } from "./context";
import { ConflictError, type FieldIssue, ValidationError } from "./errors";
import { integrationStatements } from "./integrations";
import { EmailAddress, emailNewMember, memberStatements, newToken } from "./members";
import { CreateRule, ruleStatements } from "./rules";
import { CreateService, serviceStatements } from "./services";
import { teamStatements } from "./teams";

export const NEW_TEAM = "new";

const Form = z.strictObject({
	name: z
		.string()
		.trim()
		.min(1, "Enter a name for the app")
		.max(100, "Use 100 characters or fewer for the app name"),
	kind: z.enum(["hono", "js", "other"], "Choose what kind of app it is"),
	team: z.string().trim().min(1, "Choose a team, or choose A new team"),
	teamName: z.string().trim(),
	email: z.string(),
	environment: z
		.string()
		.trim()
		.min(1, "Enter an environment, such as production")
		.max(50, "Use 50 characters or fewer for the environment"),
	alertOn: z.enum(["first", "default"], "Choose when to alert"),
});

export type ConnectForm = Record<keyof z.input<typeof Form>, string>;

export class ConnectConflict extends ConflictError {
	constructor(
		readonly field: "name" | "teamName",
		message: string,
		readonly serviceId?: string
	) {
		super(message);
	}
}

function parseForm(form: ConnectForm) {
	const parsed = Form.safeParse(form);
	const issues: FieldIssue[] = parsed.success
		? []
		: parsed.error.issues.map(({ path, message }) => ({ field: String(path[0]), message }));
	if (form.team.trim() === NEW_TEAM) {
		const teamName = form.teamName.trim();
		if (!teamName) {
			issues.push({ field: "teamName", message: "Enter a name for the new team" });
		} else if (teamName.length > 100) {
			issues.push({ field: "teamName", message: "Use 100 characters or fewer for the team name" });
		}
		if (!EmailAddress.safeParse(form.email).success) {
			issues.push({ field: "email", message: "Enter an email address, such as name@example.com" });
		}
	}
	if (issues.length > 0) throw new ValidationError(issues);
	return Form.parse(form);
}

export async function connectApp(ctx: ServiceCtx, form: ConnectForm) {
	const input = parseForm(form);
	const at = now();
	const serviceId = crypto.randomUUID();
	const creating = input.team === NEW_TEAM;
	const teamId = creating ? crypto.randomUUID() : input.team;
	const statements: D1PreparedStatement[] = [];
	let member: { memberId: string; email: string; token: string } | undefined;

	if (creating) {
		const email = EmailAddress.parse(input.email);
		const { token, hash, expiresAt } = await newToken();
		const memberId = crypto.randomUUID();
		member = { memberId, email, token };
		statements.push(
			...teamStatements(ctx, teamId, input.teamName, at),
			...memberStatements(ctx, { memberId, teamId, email }, { hash, expiresAt })
		);
	} else {
		const team = await ctx.env.DB.prepare("SELECT 1 FROM teams WHERE org_id = ? AND id = ?")
			.bind(ctx.orgId, teamId)
			.first();
		if (!team) {
			throw new ValidationError([{ field: "team", message: "Choose a team from the list" }]);
		}
	}
	const service = CreateService.parse({
		name: input.name,
		teamId,
		alertEnvironments: [input.environment],
	});
	statements.push(...serviceStatements(ctx, serviceId, service, at));
	if (input.alertOn === "first") {
		const rule = CreateRule.parse({ serviceId, count: 1 });
		statements.push(...ruleStatements(ctx, crypto.randomUUID(), rule, at));
	}
	if (input.kind !== "hono") {
		const integration = { serviceId, environment: input.environment };
		statements.push(
			...integrationStatements(ctx, crypto.randomUUID(), integration, at, input.kind)
		);
	}

	try {
		await ctx.env.DB.batch(statements);
	} catch (err) {
		if (!String(err).includes("UNIQUE constraint failed")) throw err;
		const existing = await ctx.env.DB.prepare(
			"SELECT id FROM services WHERE org_id = ? AND name = ? COLLATE NOCASE"
		)
			.bind(ctx.orgId, input.name)
			.first<{ id: string }>();
		if (existing) {
			throw new ConnectConflict("name", "An app with this name is already connected", existing.id);
		}
		throw new ConnectConflict("teamName", "A team with this name already exists");
	}
	await clearServiceConfig(ctx.env, input.name, ctx.orgId);
	const team = { id: teamId, name: input.teamName };
	const email = member ? await emailNewMember(ctx, { ...member, team }) : null;
	return { serviceId, email };
}
