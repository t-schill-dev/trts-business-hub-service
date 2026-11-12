import { describe, expect, it } from 'vitest';
import { welcomeEmail } from '../src/lib/mailer';

describe('welcome email', () => {
  const mail = { to: 'dana@harbor.example', displayName: 'Dana', organizationName: 'Harbor <Health>', idempotencyKey: 'k' };

  it('explains how to sign in, who to contact and how fast Saige replies', () => {
    const { subject, text } = welcomeEmail(mail);
    expect(subject).toBe('Your project space is ready');
    expect(text).toContain('Hi Dana,');
    expect(text).toContain('https://portal.traumaresponsive-trainingsolutions.com');
    expect(text).toContain('6-digit code');
    expect(text).toContain('Saige replies within 3 business days');
    expect(text).not.toMatch(/TRTS\b/);
  });

  it('escapes names in the HTML version', () => {
    const { html } = welcomeEmail(mail);
    expect(html).toContain('Harbor &lt;Health&gt;');
    expect(html).not.toContain('<Health>');
  });

  it('greets politely when there is no name', () => {
    expect(welcomeEmail({ ...mail, displayName: ' ' }).text.startsWith('Hello,')).toBe(true);
  });
});
