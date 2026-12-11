// Shared look of every portal email: one plain-text and one HTML version of
// the same blocks. Wording lives in the *.copy.ts files, not here.

/** Brand colours, matching the web app. */
export const EMAIL_THEME = {
  page: '#f6f3ee',
  card: '#ffffff',
  text: '#1f3345',
  muted: '#52606d',
  button: '#1f3345',
  buttonText: '#ffffff',
  font: 'Arial,Helvetica,sans-serif',
} as const;

export interface EmailContent {
  greeting: string;
  intro: string;
  /** `email`, when set, is shown as a mailto link wherever it appears in the body. */
  sections: readonly { heading: string; body: string; email?: string }[];
  button: { label: string; url: string };
  footer: string;
}

export const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

/** Escaped body text, with the section's email address (if any) as a mailto link. */
function bodyHtml(s: EmailContent['sections'][number]): string {
  if (!s.email) return escapeHtml(s.body);
  const link = `<a href="mailto:${escapeHtml(s.email)}" style="color:${EMAIL_THEME.text}">${escapeHtml(s.email)}</a>`;
  return s.body.split(s.email).map(escapeHtml).join(link);
}

export function renderText(c: EmailContent): string {
  return [
    c.greeting,
    '',
    c.intro,
    '',
    ...c.sections.flatMap((s) => [s.heading, s.body, '']),
    `${c.button.label}: ${c.button.url}`,
    '',
    c.footer,
  ].join('\n');
}

/** Every value is escaped here, once. */
export function renderHtml(c: EmailContent): string {
  const t = EMAIL_THEME;
  const e = escapeHtml;
  const sections = c.sections
    .map(
      (s) =>
        `<h2 style="font-size:16px;margin:0 0 4px">${e(s.heading)}</h2><p style="margin:0 0 20px">${bodyHtml(s)}</p>`,
    )
    .join('\n');
  return `<!doctype html><html lang="en"><body style="margin:0;padding:24px;background:${t.page};font-family:${t.font};color:${t.text};line-height:1.5">
<div style="max-width:560px;margin:0 auto;background:${t.card};border-radius:8px;padding:32px">
<p style="margin:0 0 16px">${e(c.greeting)}</p>
<p style="margin:0 0 24px">${e(c.intro)}</p>
${sections}
<p style="margin:8px 0 24px"><a href="${e(c.button.url)}" style="display:inline-block;background:${t.button};color:${t.buttonText};padding:12px 20px;border-radius:6px;text-decoration:none">${e(c.button.label)}</a></p>
<p style="margin:0;font-size:13px;color:${t.muted}">${e(c.footer)}</p>
</div></body></html>`;
}
