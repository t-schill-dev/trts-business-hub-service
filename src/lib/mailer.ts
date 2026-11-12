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

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

/** Plain text and HTML of the welcome email (plan section 5, step 0). */
export function welcomeEmail(mail: WelcomeEmail, brand: MailBranding) {
  const { portalUrl } = brand;
  const firstName = brand.ownerName.split(/\s+/)[0];
  const days = `${brand.replyBusinessDays} business ${brand.replyBusinessDays === 1 ? 'day' : 'days'}`;
  const name = mail.displayName.trim();
  const greeting = name ? `Hi ${name},` : 'Hello,';
  const subject = 'Your project space is ready';
  const sections: [string, string][] = [
    [
      'How to sign in',
      `Go to ${portalUrl}, enter this email address, and we'll send you a 6-digit code. There is no password to remember.`,
    ],
    [
      'What happens next',
      'When you sign in, you will see your first step. The portal shows one next step at a time, and says clearly when something happens outside the portal.',
    ],
    ['Who to contact', `${brand.ownerName}, ${brand.ownerTitle}. Send your questions through the portal.`],
    ['How quickly you hear back', `${firstName} replies within ${days}.`],
  ];
  const intro = `Your project space for ${mail.organizationName} is ready. The portal is the place for files, approvals and questions.`;
  const footer = `${brand.brandName}. You received this email because you were invited to a client project space.`;

  const text = [
    greeting,
    '',
    intro,
    '',
    ...sections.flatMap(([h, b]) => [h, b, '']),
    footer,
  ].join('\n');

  const html = `<!doctype html><html lang="en"><body style="margin:0;padding:24px;background:#f6f3ee;font-family:Arial,Helvetica,sans-serif;color:#1f3345;line-height:1.5">
<div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:8px;padding:32px">
<p style="margin:0 0 16px">${escapeHtml(greeting)}</p>
<p style="margin:0 0 24px">${escapeHtml(intro)}</p>
${sections
  .map(
    ([h, b]) =>
      `<h2 style="font-size:16px;margin:0 0 4px">${escapeHtml(h)}</h2><p style="margin:0 0 20px">${escapeHtml(b)}</p>`,
  )
  .join('\n')}
<p style="margin:8px 0 24px"><a href="${escapeHtml(portalUrl)}" style="display:inline-block;background:#1f3345;color:#ffffff;padding:12px 20px;border-radius:6px;text-decoration:none">Go to the portal</a></p>
<p style="margin:0;font-size:13px;color:#52606d">${escapeHtml(footer)}</p>
</div></body></html>`;

  return { subject, text, html };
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
