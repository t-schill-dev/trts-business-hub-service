import { fill, type Values } from '../emails/fill';
import { escapeHtml, EMAIL_THEME, renderHtml, renderText, type EmailContent } from '../emails/layout';
import { fillTemplate, firstNameOf } from './automationRules';
import { WELCOME_COPY } from '../emails/welcome.copy';
import { TEAM_ALERT_COPY } from '../emails/teamAlert.copy';
import { DECISION_ALERT_COPY } from '../emails/decisionAlert.copy';
import { LEAD_ALERT_COPY } from '../emails/leadAlert.copy';
import { NOTICE_COPY } from '../emails/notice.copy';
import { RECOVERY_NOTICE_COPY } from '../emails/recoveryNotice.copy';

// Welcome emails through Resend's API. The sign-in codes themselves are still
// sent by Supabase (through Resend SMTP); this is only for invitations.

export interface WelcomeEmail {
  to: string;
  displayName: string;
  organizationName: string;
  /** Same key = Resend sends it once, even if the request is retried. */
  idempotencyKey: string;
}

export interface TeamAlertEmail {
  to: string;
  /** Unread messages. The email never shows what they say. */
  count: number;
  mentioned: boolean;
  /** Same key = Resend sends it once, even if the request is retried. */
  idempotencyKey: string;
}

export interface LeadAlertEmail {
  to: string;
  /** true: a new lead; false: a message added to a known contact. */
  created: boolean;
  name: string;
  organization: string | null;
  /** Where it came from, in words ("the website form", "the price estimator", a tracked link). */
  source: string;
  organizationId: string;
  /** Same key = Resend sends it once, even if the request is retried. */
  idempotencyKey: string;
}

export interface DecisionAlertEmail {
  to: string;
  outcome: 'approved' | 'changes_requested';
  organization: string;
  title: string;
  round: number;
  organizationId: string;
  /** Same key = Resend sends it once, even if the request is retried. */
  idempotencyKey: string;
}

export interface RecoveryNoticeEmail {
  to: string;
  /** Same key = Resend sends it once, even if the request is retried. */
  idempotencyKey: string;
}

/** An event email (bell event) or a reminder. Never carries comment text: the title is plain words. */
export interface NoticeEmail {
  to: string;
  toName: string | null;
  kind: 'client_event' | 'owner_event' | 'reminder';
  title: string;
  /** A path inside the portal ("/project"). */
  link: string;
  /** Reminders only: calendar dates (YYYY-MM-DD). */
  sinceOn?: string;
  dueOn?: string;
  /** The row id: same key = Resend sends it once, even if the request is retried. */
  idempotencyKey: string;
}

/** An email from an automation rule: the owner's template, filled in. One per rule per contact. */
export interface AutomationEmail {
  to: string;
  toName: string | null;
  organizationName: string;
  /** The template, with {firstName}, {organization} and {ownerName} still in it. */
  subject: string;
  body: string;
  /** The queue row id: same key = Resend sends it once, even if the request is retried. */
  idempotencyKey: string;
}

export interface Mailer {
  sendAutomation(mail: AutomationEmail): Promise<void>;
  sendNotice(mail: NoticeEmail): Promise<void>;
  sendRecoveryNotice(mail: RecoveryNoticeEmail): Promise<void>;
  sendWelcome(mail: WelcomeEmail): Promise<void>;
  sendTeamAlert(mail: TeamAlertEmail): Promise<void>;
  sendLeadAlert(mail: LeadAlertEmail): Promise<void>;
  sendDecisionAlert(mail: DecisionAlertEmail): Promise<void>;
}

/** The parts of the email that come from config (src/config.ts). */
export interface MailBranding {
  /** Where clients sign in (portal.). */
  portalUrl: string;
  /** Where staff sign in (hub.). Staff emails link here; when absent they use portalUrl. */
  hubUrl?: string;
  brandName: string;
  ownerName: string;
  ownerTitle: string;
  /** Shown under Who to contact, and where replies to the email go. */
  contactEmail: string;
}

/** Resend's API endpoint. A vendor constant, the same in every environment. */
const RESEND_EMAILS_ENDPOINT = 'https://api.resend.com/emails';

/** Subject, plain text and HTML of the welcome email. Wording: src/emails/welcome.copy.ts. */
export function welcomeEmail(mail: WelcomeEmail, brand: MailBranding) {
  const values: Values = {
    displayName: mail.displayName.trim(),
    organizationName: mail.organizationName,
    ownerName: brand.ownerName,
    ownerTitle: brand.ownerTitle,
    contactEmail: brand.contactEmail,
    brandName: brand.brandName,
  };
  const c = WELCOME_COPY;
  const content: EmailContent = {
    greeting: fill(values.displayName ? c.greeting : c.greetingWithoutName, values),
    intro: fill(c.intro, values),
    sections: c.sections.map((x) => ({
      heading: fill(x.heading, values),
      body: fill(x.body, values),
      ...('email' in x ? { email: fill(x.email, values) } : {}),
    })),
    button: { label: fill(c.button, values), url: brand.portalUrl },
    footer: fill(c.footer, values),
  };
  return { subject: fill(c.subject, values), text: renderText(content), html: renderHtml(content) };
}

/** The address staff emails link to (no trailing slash). */
const staffBase = (brand: MailBranding) => (brand.hubUrl ?? brand.portalUrl).replace(/\/$/, '');

/** Subject, plain text and HTML of the unread-messages alert for staff. Wording: src/emails/teamAlert.copy.ts. */
export function teamAlertEmail(mail: TeamAlertEmail, brand: MailBranding) {
  const values: Values = { count: String(mail.count), brandName: brand.brandName };
  const c = TEAM_ALERT_COPY;
  const content: EmailContent = {
    greeting: c.greeting,
    intro: fill(mail.mentioned ? c.introMentioned : mail.count === 1 ? c.introOne : c.introMany, values),
    sections: [],
    button: { label: c.button, url: `${staffBase(brand)}/admin/messages` },
    footer: fill(c.footer, values),
  };
  return { subject: mail.mentioned ? c.subjectMentioned : c.subject, text: renderText(content), html: renderHtml(content) };
}

/** Subject, plain text and HTML of the new website message alert. Wording: src/emails/leadAlert.copy.ts. */
export function leadAlertEmail(mail: LeadAlertEmail, brand: MailBranding) {
  const values: Values = {
    name: mail.name.trim(),
    organization: mail.organization?.trim() ? ` (${mail.organization.trim()})` : '',
    source: mail.source,
    brandName: brand.brandName,
  };
  const c = LEAD_ALERT_COPY;
  const content: EmailContent = {
    greeting: c.greeting,
    intro: fill(mail.created ? c.introNew : c.introKnown, values),
    sections: [],
    button: { label: c.button, url: `${staffBase(brand)}/admin/contacts/${encodeURIComponent(mail.organizationId)}` },
    footer: fill(c.footer, values),
  };
  return { subject: fill(mail.created ? c.subjectNew : c.subjectKnown, values), text: renderText(content), html: renderHtml(content) };
}

/** Subject, plain text and HTML of the decision alert. Wording: src/emails/decisionAlert.copy.ts. */
export function decisionAlertEmail(mail: DecisionAlertEmail, brand: MailBranding) {
  const values: Values = { organization: mail.organization, title: mail.title, round: String(mail.round), brandName: brand.brandName };
  const c = DECISION_ALERT_COPY;
  const approved = mail.outcome === 'approved';
  const content: EmailContent = {
    greeting: c.greeting,
    intro: fill(approved ? c.introApproved : c.introChanges, values),
    sections: [],
    button: { label: c.button, url: `${staffBase(brand)}/admin/contacts/${encodeURIComponent(mail.organizationId)}` },
    footer: fill(c.footer, values),
  };
  return { subject: fill(approved ? c.subjectApproved : c.subjectChanges, values), text: renderText(content), html: renderHtml(content) };
}

/** "December 8, 2026" from a calendar date, without any time zone shift. */
const longDate = (ymd: string) =>
  new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(`${ymd.slice(0, 10)}T00:00:00Z`));

/** Subject, plain text and HTML of an event email or reminder. Wording: src/emails/notice.copy.ts. */
export function noticeEmail(mail: NoticeEmail, brand: MailBranding) {
  const c = NOTICE_COPY;
  const values: Values = {
    title: mail.title,
    brandName: brand.brandName,
    since: mail.sinceOn ? longDate(mail.sinceOn) : '',
    due: mail.dueOn ? longDate(mail.dueOn) : '',
  };
  const reminder = mail.kind === 'reminder';
  const owner = mail.kind === 'owner_event';
  // The owner's event emails go to staff (hub.); clients and reminders keep the client address.
  const url = `${owner ? staffBase(brand) : brand.portalUrl.replace(/\/$/, '')}${mail.link}`;
  const content: EmailContent = {
    greeting: reminder ? c.reminderGreeting : owner ? c.ownerGreeting : c.clientGreeting,
    intro: fill(reminder ? c.reminderIntro : owner ? c.ownerIntro : c.clientIntro, values),
    sections: [],
    button: { label: reminder ? c.reminderButton : owner ? c.ownerButton : c.clientButton, url },
    footer: fill(reminder ? c.reminderFooter : owner ? c.ownerFooter : c.clientFooter, values),
  };
  return { subject: reminder ? fill(c.reminderSubject, values) : mail.title, text: renderText(content), html: renderHtml(content) };
}

/** The line every automation email ends with. Not editable in a template. */
export const AUTOMATION_OPT_OUT = 'If you would prefer not to get emails like this, reply and tell me. I will stop right away.';

/** Subject, plain text and HTML of an automation email. Every value is escaped; the opt-out line is always added. */
export function automationEmail(mail: AutomationEmail, brand: MailBranding) {
  const v = { firstName: firstNameOf(mail.toName), organization: mail.organizationName, ownerName: brand.ownerName };
  const subject = fillTemplate(mail.subject, v).replace(/[\r\n]+/g, ' ').trim();
  const body = fillTemplate(mail.body, v);
  const text = `${body}\n\n--\n${AUTOMATION_OPT_OUT}\n`;
  const t = EMAIL_THEME;
  const paras = body.split(/\n{2,}/).map((x) => `<p style="margin:0 0 16px">${escapeHtml(x).replace(/\n/g, '<br>')}</p>`).join('\n');
  const html = `<!doctype html><html lang="en"><body style="margin:0;padding:24px;background:${t.page};font-family:${t.font};color:${t.text};line-height:1.5">
<div style="max-width:560px;margin:0 auto;background:${t.card};border-radius:8px;padding:32px">
${paras}
<p style="margin:24px 0 0;font-size:13px;color:${t.muted}">${escapeHtml(AUTOMATION_OPT_OUT)}</p>
</div></body></html>`;
  return { subject, text, html };
}

/** Subject, plain text and HTML of the recovery-code notice. Wording: src/emails/recoveryNotice.copy.ts. */
export function recoveryNoticeEmail(brand: MailBranding) {
  const c = RECOVERY_NOTICE_COPY;
  const content: EmailContent = {
    greeting: c.greeting,
    intro: `${c.intro} ${c.warning}`,
    sections: [],
    button: { label: 'Open the hub', url: staffBase(brand) },
    footer: fill(c.footer, { brandName: brand.brandName }),
  };
  return { subject: c.subject, text: renderText(content), html: renderHtml(content) };
}

export class ResendMailer implements Mailer {
  constructor(
    private readonly apiKey: string,
    private readonly from: string,
    private readonly brand: MailBranding,
  ) {}

  async sendWelcome(mail: WelcomeEmail) {
    const { subject, text, html } = welcomeEmail(mail, this.brand);
    const res = await fetch(RESEND_EMAILS_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': mail.idempotencyKey,
      },
      body: JSON.stringify({ from: this.from, to: [mail.to], reply_to: this.brand.contactEmail, subject, text, html }),
    });
    // Status only; never the address or the key.
    if (!res.ok) throw new Error(`welcome email failed: ${res.status}`);
  }

  async sendTeamAlert(mail: TeamAlertEmail) {
    const { subject, text, html } = teamAlertEmail(mail, this.brand);
    const res = await fetch(RESEND_EMAILS_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': mail.idempotencyKey,
      },
      body: JSON.stringify({ from: this.from, to: [mail.to], subject, text, html }),
    });
    if (!res.ok) throw new Error(`team alert email failed: ${res.status}`);
  }

  async sendLeadAlert(mail: LeadAlertEmail) {
    const { subject, text, html } = leadAlertEmail(mail, this.brand);
    const res = await fetch(RESEND_EMAILS_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': mail.idempotencyKey,
      },
      body: JSON.stringify({ from: this.from, to: [mail.to], subject, text, html }),
    });
    if (!res.ok) throw new Error(`lead alert email failed: ${res.status}`);
  }

  async sendDecisionAlert(mail: DecisionAlertEmail) {
    const { subject, text, html } = decisionAlertEmail(mail, this.brand);
    const res = await fetch(RESEND_EMAILS_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': mail.idempotencyKey,
      },
      body: JSON.stringify({ from: this.from, to: [mail.to], subject, text, html }),
    });
    if (!res.ok) throw new Error(`decision alert email failed: ${res.status}`);
  }

  async sendNotice(mail: NoticeEmail) {
    const { subject, text, html } = noticeEmail(mail, this.brand);
    const res = await fetch(RESEND_EMAILS_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': mail.idempotencyKey,
      },
      body: JSON.stringify({ from: this.from, to: [mail.to], reply_to: this.brand.contactEmail, subject, text, html }),
    });
    if (!res.ok) throw new Error(`notice email failed: ${res.status}`);
  }

  async sendAutomation(mail: AutomationEmail) {
    const { subject, text, html } = automationEmail(mail, this.brand);
    const res = await fetch(RESEND_EMAILS_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': mail.idempotencyKey,
      },
      body: JSON.stringify({ from: this.from, to: [mail.to], reply_to: this.brand.contactEmail, subject, text, html }),
    });
    if (!res.ok) throw new Error(`automation email failed: ${res.status}`);
  }

  async sendRecoveryNotice(mail: RecoveryNoticeEmail) {
    const { subject, text, html } = recoveryNoticeEmail(this.brand);
    const res = await fetch(RESEND_EMAILS_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': mail.idempotencyKey,
      },
      body: JSON.stringify({ from: this.from, to: [mail.to], subject, text, html }),
    });
    if (!res.ok) throw new Error(`recovery notice failed: ${res.status}`);
  }
}
