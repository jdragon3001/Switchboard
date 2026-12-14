# 0007: LinkedIn through the Mac

Date: 2026-12-13 · Status: accepted

## Context

The owner wants Claude to message people, invite them to connect with a note, post and comment on LinkedIn, the way it already works on Instagram.

## Decision

- **The same road as Instagram.** LinkedIn's self-serve API lets an app post for a person but not message or invite anyone, so everything goes through the website in a real Chrome on the Mac. One road for all of it means one sign-in and one set of limits.
- **The code the two share is shared.** `src/providers/mac.ts` holds the jobs, limits and Mac-off handling; `mac/agent/src/sessions.ts` holds the Chrome profiles and the check of who is signed in. Each site keeps only its own steps.
- **LinkedIn ops start with `li_`.** An older Mac app refuses them instead of running them on Instagram.
- **Careful limits.** 12 invitations and 20 messages a day, 8:00 to 20:00, and a 72-hour pause after a block. LinkedIn publishes no numbers; people report a ceiling near 100 invitations a week.
- **No InMail.** A message that would cost credits is refused.
- **Proof before success.** An invitation is reported sent only when it is in LinkedIn's own list of sent ones; a message when it shows in the chat. Anything uncertain is reported as uncertain and never retried.

## Rejected

- *The official API for posts and the browser for the rest:* two sign-ins per account, for the part that is used least.
- *LinkedIn's private web API:* faster, but unlike anything a person's browser does on its own, and so easier to detect.
- *A paid service such as Unipile:* hands the LinkedIn session to a third party.

## Consequences

LinkedIn forbids automation and enforces it: the account can be limited or banned. The owner accepts this per account by adding it. The steps depend on LinkedIn's English pages and will need care when it changes them.
