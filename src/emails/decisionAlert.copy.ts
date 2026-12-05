// Wording of the decision alert (owner only), sent when a client's approver decides a round.
// It names the client, the deliverable and the outcome, never the approver's comment: that is in the portal.
// Placeholders: {organization}, {title}, {round}, {brandName}.

export const DECISION_ALERT_COPY = {
  subjectApproved: '{organization} approved {title}',
  subjectChanges: '{organization} asked for changes to {title}',
  greeting: 'Hello,',
  introApproved: '{organization} approved "{title}" (round {round}). The next deliverable is open for you.',
  introChanges: '{organization} asked for changes to "{title}" (round {round}). It is back with you; their comments are in the portal.',
  button: 'Open the client',
  footer: '{brandName}. This alert goes to the owner each time a client approver decides. The comments are only in the portal.',
} as const;
