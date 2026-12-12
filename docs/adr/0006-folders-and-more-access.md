# 0006: Gmail folders and rules, and asking for more access once

Date: 2026-12-12 · Status: accepted

## Context

The owner runs outreach from the same Gmail accounts he works in and wants those emails and their answers in a folder of their own. Gmail lets an app create rules only with a permission Switchboard did not ask for. Every new permission means reconnecting each account, so he chose what else to add at the same time.

## Decision

- **Sending into a folder makes the rule.** `gmail_send` with `folder` labels the sent email and, before sending, makes a rule: mail from its recipients gets the label and skips the inbox. Recipients see nothing unusual. A `+folder` reply address would need only one rule and catch colleagues who answer instead, but everyone who replies would see it, and the owner refused that.
- **General rules too**: `gmail_create_rule`, `gmail_list_rules` and `gmail_delete_rule`. No tool offers Gmail's forwarding action, because a rule that forwards mail is how mailboxes are quietly robbed.
- **New permissions.** Google: Gmail settings, contacts, Meet. Slack: Lists, user groups, Do Not Disturb, presence, stars, emoji and workspace info. Forms needs none beyond Drive. Left out by choice: Google Tasks, YouTube, Analytics and Search Console. Left out because they reach past the owner's own work: Google Chat, Workspace administration, mail delegation and forwarding settings.
- **Old connections keep working.** Those permissions are `optional`: an account without them fails only in the calls that need them, with a message to reconnect, and the admin page shows **Reconnect to allow more**.

## Consequences

Everything a recipient sends later goes to the folder, not only answers. An answer from someone else lands in the inbox, though its conversation also shows in the folder. Gmail allows 1,000 rules, so about that many separate outreach emails. The owner updates the Google app (three more APIs) and the Slack manifest once.
