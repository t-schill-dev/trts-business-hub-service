import type { Deps } from '../app';
import { planRuns, type EventFacts, type RuleFacts } from './automationRules';

// Automations run from the Worker's 5-minute schedule, like reminders. Without a mailer (RESEND_API_KEY not
// set) nothing is pulled, claimed or marked, so nothing is lost and nothing is sent.
// 1. pull the new events and the rules that are on; 2. the pure function decides; 3. the database queues the
// work (once, by unique key) and moves its cursor; 4. the database hands out what is due (weekdays 9:00 to
// 17:00 US Eastern only), does the tasks and owner notices itself, and returns the emails; 5. send, report back.

interface DueEmail {
  id: string;
  toEmail: string;
  toName: string | null;
  organizationName: string;
  subject: string;
  body: string;
}

export async function runAutomations(deps: Deps): Promise<number> {
  if (!deps.mailer) return 0;
  const now = deps.now().toISOString();
  // Quiet Qualified and Proposal deals are noticed here, before the new events are read.
  await deps.db.rpc('automation_detect_quiet', { now });
  const pulled = await deps.db.rpc<{ upToSeq: number; events: EventFacts[]; rules: RuleFacts[] }>('automation_pull', { now });
  if (pulled.upToSeq > 0) {
    const plan = planRuns(pulled.rules, pulled.events);
    try {
      await deps.db.rpc('automation_enqueue', { ...plan, upToSeq: pulled.upToSeq, now });
    } catch (err) {
      // Counts only, never contents: helps find which input the database refuses.
      console.error(
        `automation_enqueue input: rules ${pulled.rules.length}, events ${pulled.events.length}, items ${plan.items.length}, skipped ${plan.skipped.length}, upToSeq ${pulled.upToSeq}`,
      );
      throw err;
    }
  }
  const due = await deps.db.rpc<DueEmail[]>('automation_due', { now });
  let sent = 0;
  for (const m of due) {
    let ok = false;
    try {
      await deps.mailer.sendAutomation({
        to: m.toEmail,
        toName: m.toName,
        organizationName: m.organizationName,
        subject: m.subject,
        body: m.body,
        idempotencyKey: `automation-${m.id}`,
      });
      ok = true;
      sent += 1;
    } catch {
      // Status only, never the address.
      console.error('automation email failed');
    }
    await deps.db.rpc('automation_result', { queueId: m.id, sent: ok, now });
  }
  return sent;
}
