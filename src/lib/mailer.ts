import { fill, type Values } from '../emails/fill';
import { renderHtml, renderText, type EmailContent } from '../emails/layout';
import { WELCOME_COPY } from '../emails/welcome.copy';

// Welcome emails through Resend's API. The sign-in codes themselves are still
// sent by Supabase (through Resend SMTP); this is only for invitations.

export interface WelcomeEmail {
  to: string;
  displayName: string;
  organizationName: string;
  /** Same key = Resend sends it once, even if the request is retried. */
  idempotencyKey: string;
}

export interface Mailer {
  sendWelcome(mail: WelcomeEmail): Promise<void>;
}

/** The parts of the email that come from config (src/config.ts). */
export interface MailBranding {
  portalUrl: string;
  brandName: string;
  ownerName: string;
  ownerTitle: string;
  replyBusinessDays: number;
}

/** Resend's API endpoint. A vendor constant, the same in every environment. */
const RESEND_EMAILS_ENDPOINT = 'https://api.resend.com/emails';

/** Subject, plain text and HTML of the welcome email. Wording: src/emails/welcome.copy.ts. */
export function welcomeEmail(mail: WelcomeEmail, brand: MailBranding) {
  const days = brand.replyBusinessDays;
  const values: Values = {
    displayName: mail.displayName.trim(),
    organizationName: mail.organizationName,
    portalUrl: brand.portalUrl,
    ownerName: brand.ownerName,
    ownerFirstName: brand.ownerName.split(/\s+/)[0] ?? brand.ownerName,
    ownerTitle: brand.ownerTitle,
    replyTime: `${days} business ${days === 1 ? 'day' : 'days'}`,
    brandName: brand.brandName,
  };
  const c = WELCOME_COPY;
  const content: EmailContent = {
    greeting: fill(values.displayName ? c.greeting : c.greetingWithoutName, values),
    intro: fill(c.intro, values),
    sections: c.sections.map((x) => ({ heading: fill(x.heading, values), body: fill(x.body, values) })),
    button: { label: fill(c.button, values), url: brand.portalUrl },
    footer: fill(c.footer, values),
  };
  return { subject: fill(c.subject, values), text: renderText(content), html: renderHtml(content) };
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
      body: JSON.stringify({ from: this.from, to: [mail.to], subject, text, html }),
    });
    // Status only; never the address or the key.
    if (!res.ok) throw new Error(`welcome email failed: ${res.status}`);
  }
}
