// Wording of the event emails and reminders. One email per event, from the portal's own address.
// Nothing here ever shows a comment, a requirement or a note: those are only in the portal.
// Placeholders: {title}, {since}, {due}, {brandName}.

export const NOTICE_COPY = {
  clientGreeting: 'Hello,',
  clientButton: 'Open the portal',
  clientFooter: '{brandName}. You get one email for each update. What was written is only in the portal.',
  ownerGreeting: 'Hello,',
  ownerButton: 'Open the client',
  ownerFooter: '{brandName}. This goes to the owner once for each event. What was written is only in the portal.',
  clientIntro: '{title}. You can see it in the portal.',
  ownerIntro: '{title}. The details are in the portal.',
  reminderSubject: 'A gentle reminder: {title}',
  reminderGreeting: 'Hello,',
  reminderIntro: '"{title}" has been waiting for you since {since}. It is due on {due}.',
  reminderButton: 'Open the portal',
  reminderFooter: '{brandName}. This is the only reminder for this item. You can turn reminders off any time under Your account.',
} as const;
