import m0001 from "../migrations/0001_init.sql?raw";
import m0002 from "../migrations/0002_notification_summaries.sql?raw";
import m0003 from "../migrations/0003_member_confirmation.sql?raw";
import m0004 from "../migrations/0004_integrations.sql?raw";
import m0005 from "../migrations/0005_audit_log_target.sql?raw";
import m0006 from "../migrations/0006_app_status.sql?raw";
import m0007 from "../migrations/0007_notification_missed.sql?raw";
import m0008 from "../migrations/0008_incident_count_since_open.sql?raw";
import m0009 from "../migrations/0009_auto_resolve.sql?raw";
import m0010 from "../migrations/0010_app_fingerprint.sql?raw";
import m0011 from "../migrations/0011_alert_list.sql?raw";
import m0012 from "../migrations/0012_service_privacy.sql?raw";
import m0013 from "../migrations/0013_incident_error_kind.sql?raw";
import m0014 from "../migrations/0014_rule_error_kind.sql?raw";
import m0015 from "../migrations/0015_incident_mute.sql?raw";
import m0016 from "../migrations/0016_incident_history.sql?raw";
import m0017 from "../migrations/0017_webhooks.sql?raw";
import m0018 from "../migrations/0018_versions.sql?raw";
import m0019 from "../migrations/0019_api_keys.sql?raw";
import m0020 from "../migrations/0020_share_messages.sql?raw";
import m0021 from "../migrations/0021_handoffs.sql?raw";
import m0022 from "../migrations/0022_failing_since.sql?raw";
import m0023 from "../migrations/0023_integration_client.sql?raw";
import m0024 from "../migrations/0024_service_name_nocase.sql?raw";
import m0025 from "../migrations/0025_first_alert.sql?raw";

export const MIGRATIONS = [
	m0001,
	m0002,
	m0003,
	m0004,
	m0005,
	m0006,
	m0007,
	m0008,
	m0009,
	m0010,
	m0011,
	m0012,
	m0013,
	m0014,
	m0015,
	m0016,
	m0017,
	m0018,
	m0019,
	m0020,
	m0021,
	m0022,
	m0023,
	m0024,
	m0025,
];
