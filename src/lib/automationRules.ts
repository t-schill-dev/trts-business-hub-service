// The decision part of Automations, kept pure so it can be tested without the cron or the database.
// Given a rule and an event (with the facts about the contact), it says whether the rule fires and when.
// The database applies the same safety checks again when the work is claimed (portal.automation_due).

export const TRIGGERS = ['lead_stage', 'call_booked', 'proposal_sent', 'step_done', 'deliverable_approved', 'project_closed', 'invoice_sent', 'invoice_paid', 'call_cancelled', 'call_missed', 'deal_quiet'] as const;
export const ACTIONS = ['send_email', 'create_task', 'notify_owner'] as const;
export const STAGES = ['to_contact', 'contacted', 'meeting_scheduled', 'in_conversation', 'proposal_sent', 'won', 'nurture', 'lost'] as const;
export type Trigger = (typeof TRIGGERS)[number];
export type Action = (typeof ACTIONS)[number];

export interface RuleFacts {
  id: string;
  trigger: Trigger;
  triggerStage: string | null;
  waitDays: number;
  condLifecycle: 'lead' | 'client' | null;
  condStage: string | null;
  condSource: string | null;
  condTag: string | null;
  action: Action;
  /** The row of the follow-up timing list this rule follows, if any. */
  timingKey?: string | null;
}

export interface EventFacts {
  seq: number;
  kind: Trigger;
  organizationId: string;
  detail: { stage?: string; startsAt?: string; dealId?: string; lastActivityAt?: string };
  occurredAt: string;
  contact: {
    lifecycle: 'lead' | 'client';
    stage: string | null;
    source: string | null;
    tags: string[];
    /** Set by the database when this contact must not get an email (do not contact, not opted in, no address). */
    blockedReason: string | null;
    /** This contact's own follow-up numbers by timing key. A null value means no follow-up of that kind. */
    timing?: Record<string, number | null>;
  };
}

export type Decision =
  | { fire: true; fireAt: string }
  | { fire: false; reason: 'other_trigger' | 'other_stage' | 'condition'; log: false }
  | { fire: false; reason: string; log: true };

const DAY_MS = 86_400_000;
const norm = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();

/**
 * Does this rule fire for this event, and at what time? The time is the event time plus the wait; for a booked
 * call the wait counts from the call itself. A "skip" with log true is one the owner should see in the run log
 * (a safety stop); the rest are plain "this rule is not about this event" and are not logged.
 */
export function evaluateRule(rule: RuleFacts, event: EventFacts): Decision {
  if (rule.trigger !== event.kind) return { fire: false, reason: 'other_trigger', log: false };
  if (rule.trigger === 'lead_stage' && rule.triggerStage !== event.detail.stage) return { fire: false, reason: 'other_stage', log: false };
  const c = event.contact;
  if (rule.condLifecycle && rule.condLifecycle !== c.lifecycle) return { fire: false, reason: 'condition', log: false };
  if (rule.condStage && rule.condStage !== c.stage) return { fire: false, reason: 'condition', log: false };
  if (rule.condSource && norm(rule.condSource) !== norm(c.source)) return { fire: false, reason: 'condition', log: false };
  if (rule.condTag && !c.tags.some((t) => norm(t) === norm(rule.condTag))) return { fire: false, reason: 'condition', log: false };
  // The safety stops apply to emails only; a task or a notice to the owner never reaches the contact.
  if (rule.action === 'send_email' && c.blockedReason) return { fire: false, reason: c.blockedReason, log: true };
  // A rule that follows the timing list uses this contact's own number when there is one (null: no follow-up).
  // A quiet-deal rule has no wait: its number is the quiet period, which the database already used to record the event.
  let days = rule.waitDays;
  if (rule.timingKey && rule.trigger !== 'deal_quiet' && c.timing && Object.hasOwn(c.timing, rule.timingKey)) {
    const own = c.timing[rule.timingKey];
    if (own === null || own === undefined) return { fire: false, reason: 'no_follow_up', log: true };
    days = own;
  }
  const base = rule.trigger === 'call_booked' && event.detail.startsAt ? Date.parse(event.detail.startsAt) : Date.parse(event.occurredAt);
  if (Number.isNaN(base)) return { fire: false, reason: 'condition', log: false };
  return { fire: true, fireAt: new Date(base + days * DAY_MS).toISOString() };
}

/** Which rules fire for which events, and which safety stops to write in the run log. */
export function planRuns(rules: readonly RuleFacts[], events: readonly EventFacts[]) {
  const items: { ruleId: string; eventSeq: number; fireAt: string }[] = [];
  const skipped: { ruleId: string; eventSeq: number; reason: string }[] = [];
  for (const e of events)
    for (const r of rules) {
      const d = evaluateRule(r, e);
      if (d.fire) items.push({ ruleId: r.id, eventSeq: e.seq, fireAt: d.fireAt });
      else if (d.log) skipped.push({ ruleId: r.id, eventSeq: e.seq, reason: d.reason });
    }
  return { items, skipped };
}

/** Fill {firstName}, {organization} and {ownerName}. Anything else in braces is left as written. */
export function fillTemplate(text: string, v: { firstName: string; organization: string; ownerName: string }): string {
  return text.replace(/\{(firstName|organization|ownerName)\}/g, (_, k: keyof typeof v) => v[k]);
}

export const firstNameOf = (name: string | null | undefined) => {
  const first = (name ?? '').trim().split(/\s+/)[0] ?? '';
  return first || 'there';
};
