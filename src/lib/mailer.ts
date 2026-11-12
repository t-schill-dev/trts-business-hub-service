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

export const PORTAL_URL = 'https://portal.traumaresponsive-trainingsolutions.com';

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

/** Plain text and HTML of the welcome email (plan section 5, step 0). */
export function welcomeEmail(mail: WelcomeEmail) {
  const name = mail.displayName.trim();
  const greeting = name ? `Hi ${name},` : 'Hello,';
  const subject = 'Your project space is ready';
  const sections: [string, string][] = [
    [
      'How to sign in',
      `Go to ${PORTAL_URL}, enter this email address, and we'll send you a 6-digit code. There is no password to remember.`,
    ],
    [
      'What happens next',
      'When you sign in, you will see your first step. The portal shows one next step at a time, and says clearly when something happens outside the portal.',
    ],
    ['Who to contact', 'Saige Schill, Founder and Lead Designer. Send your questions through the portal.'],
    ['How quickly you hear back', 'Saige replies within 3 business days.'],
  ];
  const intro = `Your project space for ${mail.organizationName} is ready. The portal is the place for files, approvals and questions.`;
  const footer =
    'Trauma Responsive Training Solutions. You received this email because you were invited to a client project space.';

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
<p style="margin:8px 0 24px"><a href="${PORTAL_URL}" style="display:inline-block;background:#1f3345;color:#ffffff;padding:12px 20px;border-radius:6px;text-decoration:none">Go to the portal</a></p>
<p style="margin:0;font-size:13px;color:#52606d">${escapeHtml(footer)}</p>
</div></body></html>`;

  return { subject, text, html };
}

export class ResendMailer implements Mailer {
  constructor(
    private readonly apiKey: string,
    private readonly from: string,
  ) {}

  async sendWelcome(mail: WelcomeEmail) {
    const { subject, text, html } = welcomeEmail(mail);
    const res = await fetch('https://api.resend.com/emails', {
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
