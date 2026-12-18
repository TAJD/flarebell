import type { ErrorEvent } from "@flarebell/shared";
import { z } from "zod";
import type { IncidentRow } from "../db/schema";
import type { ServiceCtx } from "./context";
import { NotFoundError } from "./errors";

export const IncidentId = z.strictObject({ incidentId: z.string() });

export async function getIncident(
	{ env, orgId }: ServiceCtx,
	{ incidentId }: z.output<typeof IncidentId>
) {
	const row = await env.DB.prepare("SELECT * FROM incidents WHERE org_id = ? AND id = ?")
		.bind(orgId, incidentId)
		.first<IncidentRow>();
	if (!row) throw new NotFoundError("Incident not found");
	const sample = row.sample_r2_key ? await env.SAMPLES.get(row.sample_r2_key) : null;
	return {
		id: row.id,
		serviceId: row.service_id,
		environment: row.environment,
		title: row.title,
		state: row.state,
		count: row.count,
		firstSeenAt: row.first_seen_at,
		lastSeenAt: row.last_seen_at,
		firstSeenVersion: row.first_seen_version,
		sample: sample ? await sample.json<ErrorEvent>() : null,
	};
}
