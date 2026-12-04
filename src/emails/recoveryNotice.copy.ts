// Wording of the notice sent to an admin when a recovery code was used. It
// never shows a code. Placeholder: {brandName}.

export const RECOVERY_NOTICE_COPY = {
  subject: 'A recovery code was used to sign in',
  greeting: 'Hello,',
  intro:
    'A recovery code was just used on your admin account. Your old authenticators were removed, and you were signed out everywhere. Next time you sign in you will set up a new authenticator.',
  warning: 'If this was not you, tell us right away: someone has your emailed codes and a recovery code.',
  footer: '{brandName}. This notice goes to the admin address on every use of a recovery code.',
} as const;
