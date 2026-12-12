import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { DbError, reasonFrom, type Db } from '../src/lib/db';

const sql = (name: string) =>
  readFileSync(new URL(`../supabase/migrations/${name}`, import.meta.url), 'utf8');

export const MIGRATIONS = ['0001_foundation.sql', '0002_grants.sql', '0003_admin_console.sql', '0004_lock_public_helper.sql', '0005_onboarding_steps.sql', '0006_reactivate_person.sql', '0007_archive_clients.sql', '0008_step_comments.sql', '0009_overview_approver_fields.sql', '0010_documenso_events.sql', '0011_crm_contacts_pipeline.sql', '0012_crm_invite_lead.sql', '0013_crm_tasks.sql', '0014_crm_links_funnel.sql', '0015_crm_calcom.sql', '0016_team_messages.sql', '0017_crm_portal_link.sql', '0018_staff_team_page.sql', '0019_crm_intake_lead.sql', '0020_simple_lifecycle.sql', '0021_steps_use_app_clock.sql', '0022_calendar_links.sql', '0023_proposal_sent.sql', '0024_proposal_value.sql', '0025_team_channels.sql', '0026_team_reactions.sql', '0027_files.sql', '0028_files_caller_checks.sql', '0029_files_proposal_agreement.sql', '0030_files_by_project.sql', '0031_file_expiry.sql', '0032_client_active_close_project.sql', '0033_client_remove_files.sql', '0034_delete_client_start_project.sql', '0035_contacts_edit_dedupe_merge.sql', '0036_funnel_later.sql', '0037_main_contact_choice.sql', '0038_people_one_edit.sql', '0039_lock_people_edit.sql', '0040_contact_people_labels.sql', '0041_files_uploaded_by.sql', '0042_files_purpose.sql', '0042_admin_recovery_codes.sql', '0043_client_actions.sql', '0044_files_lists_restore_expiry.sql', '0045_actions_from_steps.sql', '0046_invoice_step_action_without_link.sql', '0047_invoice_file_on_action.sql', '0048_deliverables.sql', '0049_deliverable_rounds.sql', '0050_decisions_and_comments.sql', '0051_project_conversation.sql', '0052_invoices.sql', '0053_requirements.sql', '0054_weekly_updates.sql', '0055_notifications_and_reminders.sql', '0056_approvals_export.sql', '0057_today_owner_steps.sql', '0058_small_fixes.sql', '0059_automations.sql', '0060_client_inbox.sql', '0061_contacts_import.sql', '0062_pipeline_add_and_limits.sql', '0063_reports.sql', '0064_marketing_accounts.sql', '0065_todays_few.sql', '0066_team_notifications.sql', '0067_client_notifications.sql', '0068_client_notification_targets.sql', '0069_follow_up_timing.sql', '0070_rule_timing_choice.sql', '0071_rfp_stages_lost_window.sql', '0072_funnel_date_filter.sql', '0073_contacts_created_date.sql', '0074_automation_settings_where.sql', '0075_sign_in_wrong_codes.sql', '0076_step_comments_rls.sql'];

// Running every migration costs seconds, so do it once per test file and keep a
// snapshot of the result. Each test then starts from a copy of that snapshot.
let snapshot: Promise<File | Blob> | undefined;

async function migratedSnapshot() {
  const pg = new PGlite();
  for (const m of MIGRATIONS) await pg.exec(sql(m));
  const dump = await pg.dumpDataDir('none');
  await pg.close();
  return dump;
}

// Each test file builds one database per test, and none of them closes it. Closing the
// previous one here keeps a single database alive per file instead of one per test.
let previous: PGlite | undefined;

export async function freshDatabase() {
  snapshot ??= migratedSnapshot();
  await previous?.close().catch(() => undefined);
  previous = new PGlite({ loadDataDir: await snapshot });
  return previous;
}

/** The same functions production calls through Supabase REST, run on a real Postgres. */
export class PgDb implements Db {
  constructor(readonly pg: PGlite) {}
  async rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    if (!/^[a-z_]+$/.test(fn)) throw new Error('bad function name');
    try {
      const r = await this.pg.query<{ r: T }>(`select portal.${fn}($1::jsonb) as r`, [JSON.stringify(args)]);
      return r.rows[0]!.r;
    } catch (err) {
      const e = err as { message?: string; code?: string };
      const reason = reasonFrom(e.message ?? '', e.code);
      if (reason) throw new DbError(reason);
      throw err;
    }
  }
}
