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
}
