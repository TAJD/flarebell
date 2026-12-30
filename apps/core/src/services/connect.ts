import { z } from "zod";
import type { IntegrationRow } from "../db/schema";
import { clearIntegrationStates } from "../ingest/state";
import { clearServiceConfig } from "../rules-cache";
import { audit, now, type ServiceCtx } from "./context";
import { ConflictError, type FieldIssue, ValidationError } from "./errors";
import { integrationDeleteStatements, integrationStatements } from "./integrations";
import { EmailAddress, emailNewMember, memberStatements, newToken } from "./members";
import { CreateRule, ruleStatements } from "./rules";
import { CreateService, getService, serviceStatements, serviceUpdateStatements } from "./services";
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

const MAX_ENVIRONMENTS = 20;

const ChangeForm = Form.omit({ environment: true, alertOn: true }).extend({
	/** Empty for an app with a key whose language was never asked. */
	kind: Form.shape.kind.or(z.literal("")),
	environments: z
		.string()
		.transform((typed) => [...new Set(typed.split(",").map((name) => name.trim()))].filter(Boolean))
		.pipe(
			z
				.array(z.string().max(50, "Use 50 characters or fewer for each environment"))
				.min(1, "Enter an environment, such as production")
				.max(MAX_ENVIRONMENTS, `Use ${MAX_ENVIRONMENTS} environments or fewer`)
		),
});

type Typed<T extends z.ZodObject> = Record<keyof z.input<T>, string>;
export type ConnectForm = Typed<typeof Form>;

export class ConnectConflict extends ConflictError {
	constructor(
		readonly field: "name" | "teamName" | "kind",
		message: string,
		readonly serviceId?: string
	) {
		super(message);
	}
}

interface TeamFields {
	team: string;
	teamName: string;
	email: string;
}

function parseForm<T extends z.ZodObject>(schema: T, typed: Typed<T>): z.output<T> {
	// Only the fields the form has: the page holds both forms' fields.
	const form = Object.fromEntries(
		Object.keys(schema.shape).map((field) => [field, typed[field as keyof Typed<T>]])
	) as Typed<T> & TeamFields;
	const parsed = schema.safeParse(form);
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
	return schema.parse(form);
}

/** The team the form names, with what makes it and its first person if it's new. */
async function teamOf(ctx: ServiceCtx, input: TeamFields, at: number) {
	if (input.team !== NEW_TEAM) {
		const team = await ctx.env.DB.prepare("SELECT 1 FROM teams WHERE org_id = ? AND id = ?")
			.bind(ctx.orgId, input.team)
			.first();
		if (!team) {
			throw new ValidationError([{ field: "team", message: "Choose a team from the list" }]);
		}
		return { teamId: input.team, statements: [], welcome: async () => null };
	}
	const teamId = crypto.randomUUID();
	const email = EmailAddress.parse(input.email);
	const { token, hash, expiresAt } = await newToken();
	const memberId = crypto.randomUUID();
	return {
		teamId,
		statements: [
			...teamStatements(ctx, teamId, input.teamName, at),
			...memberStatements(ctx, { memberId, teamId, email }, { hash, expiresAt }),
		],
		welcome: () =>
			emailNewMember(ctx, { memberId, email, token, team: { id: teamId, name: input.teamName } }),
	};
}

async function write(
	ctx: ServiceCtx,
	statements: D1PreparedStatement[],
	app: { serviceId: string; name: string }
) {
	try {
		await ctx.env.DB.batch(statements);
	} catch (err) {
		if (!String(err).includes("UNIQUE constraint failed")) throw err;
		if (String(err).includes("integrations.")) {
			throw new ConnectConflict(
				"kind",
				"Someone else changed this app just now. Check its settings, then save again."
			);
		}
		if (String(err).includes("teams.")) {
			throw new ConnectConflict(
				"teamName",
				"A team with this name already exists. Choose it from the list."
			);
		}
		const existing = await ctx.env.DB.prepare(
			"SELECT id FROM services WHERE org_id = ? AND id != ? AND name = ? COLLATE NOCASE"
		)
			.bind(ctx.orgId, app.serviceId, app.name)
			.first<{ id: string }>();
		throw new ConnectConflict("name", "An app with this name is already connected", existing?.id);
	}
}

export async function connectApp(ctx: ServiceCtx, form: ConnectForm) {
	const input = parseForm(Form, form);
	const at = now();
	const serviceId = crypto.randomUUID();
	const { teamId, statements, welcome } = await teamOf(ctx, input, at);
	const service = CreateService.parse({
		name: input.name,
		teamId,
		alertEnvironments: [input.environment],
	});
	const all = [...statements, ...serviceStatements(ctx, serviceId, service, at)];
	if (input.alertOn === "first") {
		const rule = CreateRule.parse({ serviceId, count: 1 });
		all.push(...ruleStatements(ctx, crypto.randomUUID(), rule, at));
	}
	if (input.kind !== "hono") {
		const integration = { serviceId, environment: input.environment };
		all.push(...integrationStatements(ctx, crypto.randomUUID(), integration, at, input.kind));
	}
	await write(ctx, all, { serviceId, name: input.name });
	await clearServiceConfig(ctx.env, input.name, ctx.orgId);
	return { serviceId, email: await welcome() };
}

export async function changeApp(
	ctx: ServiceCtx,
	serviceId: string,
	form: Typed<typeof ChangeForm>
) {
	const input = parseForm(ChangeForm, form);
	const at = now();
	const { DB } = ctx.env;
	const current = await getService(ctx, { serviceId });
	const { results: senders } = await DB.prepare(
		"SELECT id, environment, client FROM integrations WHERE org_id = ? AND service_id = ?"
	)
		.bind(ctx.orgId, serviceId)
		.all<Pick<IntegrationRow, "id" | "environment" | "client">>();
	if (!input.kind && !senders.some((sender) => sender.client === null)) {
		throw new ValidationError([{ field: "kind", message: "Choose what kind of app it is" }]);
	}
	const { teamId, statements, welcome } = await teamOf(ctx, input, at);
	const wanted = { name: input.name, teamId, alertEnvironments: input.environments };
	const changes = Object.fromEntries(
		Object.entries(wanted).filter(
			([key, value]) =>
				JSON.stringify(value) !== JSON.stringify(current[key as keyof typeof wanted])
		)
	) as Partial<typeof wanted>;
	const all: D1PreparedStatement[] = [...statements];
	if (Object.keys(changes).length) all.push(...serviceUpdateStatements(ctx, current, changes, at));

	const [environment] = input.environments;
	const kindChanged = (input.kind === "hono") === senders.length > 0;
	if (input.kind === "hono") {
		for (const { id, environment } of senders) {
			all.push(...integrationDeleteStatements(ctx, { serviceId, integrationId: id }, environment));
		}
	} else if (senders.length === 0) {
		const integration = { serviceId, environment };
		all.push(
			...integrationStatements(ctx, crypto.randomUUID(), integration, at, input.kind || null)
		);
	} else {
		for (const sender of senders) {
			// An app that reports as one environment follows it when that one is renamed.
			const renamed =
				senders.length === 1 &&
				current.alertEnvironments.includes(sender.environment) &&
				!input.environments.includes(sender.environment);
			const next = {
				client: input.kind || sender.client,
				environment: renamed ? environment : sender.environment,
			};
			if (next.client === sender.client && next.environment === sender.environment) continue;
			all.push(
				DB.prepare(
					"UPDATE integrations SET client = ?, environment = ?, updated_at = ? WHERE org_id = ? AND id = ?"
				).bind(next.client, next.environment, at, ctx.orgId, sender.id),
				audit(ctx, "integration.update", sender.id, next)
			);
		}
	}
	if (all.length) await write(ctx, all, { serviceId, name: input.name });
	for (const name of new Set([current.name, input.name])) {
		await clearServiceConfig(ctx.env, name, ctx.orgId);
	}
	await clearIntegrationStates(
		ctx.env,
		ctx.orgId,
		senders.map(({ id }) => id)
	);
	return { email: await welcome(), kindChanged };
}
