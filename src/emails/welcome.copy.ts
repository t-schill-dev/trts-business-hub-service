// Wording of the welcome email (plan section 5, step 0). Edit the text here;
// no code changes needed. Placeholders in {braces} are filled when the email
// is sent:
//   {displayName}       the invited person's name
//   {organizationName}  the client
//   {portalUrl}         PORTAL_URL from wrangler.jsonc
//   {ownerName} {ownerFirstName} {ownerTitle}   from config/site.json
//   {replyTime}         "3 business days", from config/site.json
//   {brandName}         from config/site.json

export const WELCOME_COPY = {
  subject: 'Your project space is ready',
  greeting: 'Hi {displayName},',
  greetingWithoutName: 'Hello,',
  intro: 'Your project space for {organizationName} is ready. The portal is the place for files, approvals and questions.',
  sections: [
    {
      heading: 'How to sign in',
      body: "Go to {portalUrl}, enter this email address, and we'll send you a 6-digit code. There is no password to remember.",
    },
    {
      heading: 'What happens next',
      body: 'When you sign in, you will see your first step. The portal shows one next step at a time, and says clearly when something happens outside the portal.',
    },
    {
      heading: 'Who to contact',
      body: '{ownerName}, {ownerTitle}. Send your questions through the portal.',
    },
    {
      heading: 'How quickly you hear back',
      body: '{ownerFirstName} replies within {replyTime}.',
    },
  ],
  button: 'Go to the portal',
  footer: '{brandName}. You received this email because you were invited to a client project space.',
} as const;
