# 0006: Gmail folders and rules, and asking for more access once

Date: 2026-12-12 · Status: accepted

## Context

The owner runs outreach from the same Gmail accounts he works in and wants those emails and their answers in a folder of their own. Gmail lets an app create rules only with a permission Switchboard did not ask for. Every new permission means reconnecting each account, so he chose what else to add at the same time.

## Decision

- **A folder has its own address.** `gmail_create_folder` makes a label and one rule: mail to `you+folder-name@…` gets the label and skips the inbox. `gmail_send` with `folder` puts that address in Reply-To and labels the sent email. One rule covers every recipient, including a colleague who answers instead. A rule per recipient would miss that colleague and run into Gmail's limit of 1,000 rules.
- **General rules too**: `gmail_create_rule`, `gmail_list_rules` and `gmail_delete_rule`. No tool offers Gmail's forwarding action, because a rule that forwards mail is how mailboxes are quietly robbed.
- **New permissions.** Google: Gmail settings, contacts, Meet. Slack: Lists, user groups, Do Not Disturb, presence, stars, emoji and workspace info. Forms needs none beyond Drive. Left out by choice: Google Tasks, YouTube, Analytics and Search Console. Left out because they reach past the owner's own work: Google Chat, Workspace administration, mail delegation and forwarding settings.
- **Old connections keep working.** Those permissions are `optional`: an account without them fails only in the calls that need them, with a message to reconnect, and the admin page shows **Reconnect to allow more**.

## Consequences

People who answer see the `+` address. An email sent by hand from Gmail does not carry it, so an answer to that one lands in the inbox, though its conversation still shows in the folder. The owner updates the Google app (three more APIs) and the Slack manifest once.
