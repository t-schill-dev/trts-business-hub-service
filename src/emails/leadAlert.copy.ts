// Wording of the new website message alert (owner only). It names who wrote
// and where from, never what they wrote: the message stays in the portal.
// Placeholders: {name}, {organization}, {source}, {brandName}.

export const LEAD_ALERT_COPY = {
  subjectNew: 'New lead from your website: {name}',
  subjectKnown: 'New website message from {name}',
  greeting: 'Hello,',
  introNew: '{name}{organization} sent a message through {source}. They are now a lead in To contact.',
  introKnown: '{name}{organization} sent another message through {source}. It is on their record.',
  button: 'Open the contact',
  footer: '{brandName}. This alert goes to the owner for each website message. The message itself is only in the portal.',
} as const;
