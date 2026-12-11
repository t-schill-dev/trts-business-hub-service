import type { Deps } from '../app';

interface PendingAlert {
  adminId: string;
  email: string;
  count: number;
  mentioned: boolean;
}

/**
 * Email each staff member whose team messages have sat unread for 10+ minutes.
 * Runs every few minutes from the Worker's schedule. The database marks what
 * it hands out as alerted, so no message triggers a second email. Returns how
 * many emails were sent; with no mailer (no RESEND_API_KEY) it sends none and
 * does not mark anything.
 */
export async function runTeamAlerts(deps: Deps): Promise<number> {
  if (!deps.mailer) return 0;
  const now = deps.now();
  const pending = await deps.db.rpc<PendingAlert[]>('team_pending_alerts', { now: now.toISOString() });
  let sent = 0;
  for (const a of pending) {
    try {
      await deps.mailer.sendTeamAlert({
        to: a.email,
        count: a.count,
        mentioned: a.mentioned,
        idempotencyKey: `team-alert-${a.adminId}-${now.toISOString().slice(0, 16)}`,
      });
      sent += 1;
    } catch {
      // Status only, never the address.
      console.error('team alert failed');
    }
  }
  return sent;
}
