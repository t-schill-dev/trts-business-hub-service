import type { Deps } from '../app';

// Event emails and reminders (Phase 7). Both run from the Worker's 5-minute schedule.
// The database decides what is due and claims it first; the Worker only sends and reports back.
// The row id is the Resend idempotency key, so a retry never sends the same email twice.

interface DueNotification {
  id: string;
  event: string;
  title: string;
  link: string;
  toEmail: string;
  toName: string | null;
  forOwner: boolean;
}

interface DueReminder {
  id: string;
  kind: string;
  toEmail: string;
  toName: string | null;
  title: string;
  dueOn: string;
  sinceOn: string;
  link: string;
}

/** Send the event emails that are waiting. Returns how many were sent. With no mailer nothing is claimed. */
export async function runNotificationEmails(deps: Deps): Promise<number> {
  if (!deps.mailer) return 0;
  const now = deps.now().toISOString();
  const due = await deps.db.rpc<DueNotification[]>('notification_emails_due', { now });
  let sent = 0;
  for (const n of due) {
    let ok = false;
    try {
      await deps.mailer.sendNotice({
        to: n.toEmail,
        toName: n.toName,
        kind: n.forOwner ? 'owner_event' : 'client_event',
        title: n.title,
        link: n.link,
        idempotencyKey: `notification-${n.id}`,
      });
      ok = true;
      sent += 1;
    } catch {
      // Status only, never the address.
      console.error('notification email failed');
    }
    await deps.db.rpc('notification_email_result', { notificationId: n.id, sent: ok, now });
  }
  return sent;
}

/**
 * Send the reminders that are due right now. The database answers only inside 9:00 to 17:00 US Eastern on
 * weekdays, and each reminder at most once (unique key). A failed send is tried again up to 3 times.
 */
export async function runReminders(deps: Deps): Promise<number> {
  if (!deps.mailer) return 0;
  const now = deps.now().toISOString();
  const due = await deps.db.rpc<DueReminder[]>('due_reminders', { now });
  let sent = 0;
  for (const r of due) {
    let ok = false;
    try {
      await deps.mailer.sendNotice({
        to: r.toEmail,
        toName: r.toName,
        kind: 'reminder',
        title: r.title,
        link: r.link,
        sinceOn: r.sinceOn,
        dueOn: r.dueOn,
        idempotencyKey: `reminder-${r.id}`,
      });
      ok = true;
      sent += 1;
    } catch {
      console.error('reminder email failed');
    }
    await deps.db.rpc('reminder_result', { reminderId: r.id, sent: ok, now });
  }
  return sent;
}
