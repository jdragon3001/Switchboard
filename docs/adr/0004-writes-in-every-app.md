# 0004: Writes in Slack, Notion and Linear

Date: 2026-12-11 · Status: accepted

## Context

0003 put every change behind a mode, but only Google and Instagram had tools that change anything. Slack could only prepare text to paste, and Notion and Linear could only read. The owner wants every connected app to do everything he can do in it.

## Decision

- **Same two layers as Google.** Each app gets a few curated tools for the common changes (send, edit and delete a Slack message; create, change and trash a Notion page; create, change and comment on a Linear issue), whose previews name the channel, page or issue in plain words. A `*_read` and `*_write` pair reaches the rest of the app's API.
- **The generic pair cannot cross over.** `slack_read` accepts only methods whose names mean reading, `notion_read` only sends GET, and `linear_read` refuses any text holding a mutation. Everything else is a write and follows the mode.
- **Names are checked before the owner is asked.** Previews look up channels, properties, states, labels and people, so a wrong name fails at once instead of after approval.
- **Nothing is hidden from the owner.** A preview shows the whole request, with what names turned out to mean, and a request too long to check is refused instead of cut.
- **Slack writes always POST.** `CallCtx.api` tries a failed GET again, which could send a message twice.
- `slack_prepare_message` is gone: `slack_send_message` in ask mode shows the same text and then sends it.

## Consequences

Slack needs more permissions, so the owner updates the app's manifest once and reconnects each workspace; until then reads keep working and writes say to reconnect. A Linear key made with only Read must be replaced by one with Write. Notion personal access tokens already allow editing.
