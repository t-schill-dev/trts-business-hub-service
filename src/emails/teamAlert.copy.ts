// Wording of the unread team messages alert (staff only). It never shows what a
// message says. Placeholders: {count}, {brandName}.

export const TEAM_ALERT_COPY = {
  subject: 'You have unread team messages',
  subjectMentioned: 'You were mentioned in a team message',
  greeting: 'Hello,',
  introOne: 'You have 1 team message that has been unread for a while.',
  introMany: 'You have {count} team messages that have been unread for a while.',
  introMentioned: 'Someone mentioned you in a team message that has been unread for a while.',
  button: 'Open messages',
  footer: '{brandName}. This alert goes to staff only, once per unread message.',
} as const;
