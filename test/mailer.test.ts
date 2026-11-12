import { describe, expect, it } from 'vitest';
import { welcomeEmail } from '../src/lib/mailer';
import { loadConfig } from '../src/config';
import { testEnv, testSite } from './helpers';

describe('welcome email', () => {
  const mail = { to: 'dana@harbor.example', displayName: 'Dana', organizationName: 'Harbor <Health>', idempotencyKey: 'k' };
  const brand = loadConfig(testEnv, testSite);

  it('uses the configured portal address, contact person and reply time', () => {
    const { subject, text, html } = welcomeEmail(mail, brand);
    expect(subject).toBe('Your project space is ready');
    expect(text).toContain('Hi Dana,');
    expect(text).toContain('Go to https://portal.example.test,');
    expect(html).toContain('href="https://portal.example.test"');
    expect(text).toContain('6-digit code');
    expect(text).toContain('Robin Vale, Founder.');
    expect(text).toContain('Robin replies within 2 business days.');
    expect(text).toContain('Example Studio. You received this email');
    expect(text).not.toMatch(/TRTS\b/);
  });

  it('says "1 business day", not "1 business days"', () => {
    expect(welcomeEmail(mail, { ...brand, replyBusinessDays: 1 }).text).toContain('within 1 business day.');
  });

  it('has no business-specific text of its own', () => {
    const { text, html } = welcomeEmail(mail, brand);
    for (const s of ['Saige', 'Trauma Responsive', 'traumaresponsive']) {
      expect(text).not.toContain(s);
      expect(html).not.toContain(s);
    }
  });

  it('escapes names in the HTML version', () => {
    const { html } = welcomeEmail(mail, brand);
    expect(html).toContain('Harbor &lt;Health&gt;');
    expect(html).not.toContain('<Health>');
  });

  it('greets politely when there is no name', () => {
    expect(welcomeEmail({ ...mail, displayName: ' ' }, brand).text.startsWith('Hello,')).toBe(true);
  });
});

describe('email text blocks', () => {
  it('every placeholder in the welcome wording has a value', async () => {
    const { WELCOME_COPY } = await import('../src/emails/welcome.copy');
    const { fill } = await import('../src/emails/fill');
    expect(() => fill('{ownerNmae}', {})).toThrow('no value for {ownerNmae}');
    // welcomeEmail fills every block; it would throw on an unknown placeholder.
    expect(JSON.stringify(WELCOME_COPY)).toContain('{portalUrl}');
    expect(() => welcomeEmail({ to: 'a@b.c', displayName: 'A', organizationName: 'O', idempotencyKey: 'k' }, loadConfig(testEnv, testSite))).not.toThrow();
  });
});
