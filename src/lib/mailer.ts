import { fill, type Values } from '../emails/fill';
import { renderHtml, renderText, type EmailContent } from '../emails/layout';
import { WELCOME_COPY } from '../emails/welcome.copy';
import { TEAM_ALERT_COPY } from '../emails/teamAlert.copy';
import { DECISION_ALERT_COPY } from '../emails/decisionAlert.copy';
import { LEAD_ALERT_COPY } from '../emails/leadAlert.copy';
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

export interface Mailer {
  sendRecoveryNotice(mail: RecoveryNoticeEmail): Promise<void>;
  sendWelcome(mail: WelcomeEmail): Promise<void>;
  sendTeamAlert(mail: TeamAlertEmail): Promise<void>;
  sendLeadAlert(mail: LeadAlertEmail): Promise<void>;
  sendDecisionAlert(mail: DecisionAlertEmail): Promise<void>;
}

/** The parts of the email that come from config (src/config.ts). */
export interface MailBranding {
  portalUrl: string;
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

/** Subject, plain text and HTML of the unread-messages alert for staff. Wording: src/emails/teamAlert.copy.ts. */
export function teamAlertEmail(mail: TeamAlertEmail, brand: MailBranding) {
  const values: Values = { count: String(mail.count), brandName: brand.brandName };
  const c = TEAM_ALERT_COPY;
  const content: EmailContent = {
    greeting: c.greeting,
    intro: fill(mail.mentioned ? c.introMentioned : mail.count === 1 ? c.introOne : c.introMany, values),
    sections: [],
    button: { label: c.button, url: `${brand.portalUrl.replace(/\/$/, '')}/admin/messages` },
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
    button: { label: c.button, url: `${brand.portalUrl.replace(/\/$/, '')}/admin/contacts/${encodeURIComponent(mail.organizationId)}` },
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
    button: { label: c.button, url: `${brand.portalUrl.replace(/\/$/, '')}/admin/contacts/${encodeURIComponent(mail.organizationId)}` },
    footer: fill(c.footer, values),
  };
  return { subject: fill(approved ? c.subjectApproved : c.subjectChanges, values), text: renderText(content), html: renderHtml(content) };
}

/** Subject, plain text and HTML of the recovery-code notice. Wording: src/emails/recoveryNotice.copy.ts. */
export function recoveryNoticeEmail(brand: MailBranding) {
  const c = RECOVERY_NOTICE_COPY;
  const content: EmailContent = {
    greeting: c.greeting,
    intro: `${c.intro} ${c.warning}`,
    sections: [],
    button: { label: 'Open the portal', url: brand.portalUrl },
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
