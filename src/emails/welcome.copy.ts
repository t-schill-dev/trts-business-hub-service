// Wording of the welcome email (plan section 5, step 0). Edit the text here;
// no code changes needed. Placeholders in {braces} are filled when the email
// is sent:
//   {displayName}       the invited person's name
//   {organizationName}  the client
//   {ownerName} {ownerTitle} {contactEmail} {brandName}   from config/site.json
// The portal address is not written in the text: the button links to it
// (PORTAL_URL from wrangler.jsonc), and the plain-text version prints it
// beside the button label.

export const WELCOME_COPY = {
  subject: 'Your project space is ready',
  greeting: 'Hi {displayName},',
  greetingWithoutName: 'Hello,',
  intro: 'Your project space for {organizationName} is ready. The portal is the place for files, approvals and questions.',
  sections: [
    {
      heading: 'How to sign in',
      body: "Use this email address to sign in. Select Go to the portal below, enter this address, and we'll send you a 6-digit code. There is no password to remember.",
    },
    {
      heading: 'What happens next',
      body: 'When you sign in, you will see where your project stands and what we need from you. The work is set out as a short list of steps, and the portal shows you one step at a time, so you always know what to do next. When a step happens outside the portal, such as signing the agreement or paying an invoice, the portal says so and gives you the link. Once a step is done, the next one appears.',
    },
    {
      heading: 'Who to contact',
      body: '{ownerName}, {ownerTitle}. Send your questions through the portal, or email {contactEmail}.',
      email: '{contactEmail}',
    },
  ],
  button: 'Go to the portal',
  footer: '{brandName}. You received this email because you were invited to a client project space.',
} as const;
