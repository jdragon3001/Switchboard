# 0005: Files in every app, and approvals in the chat

Date: 2026-12-12 · Status: accepted

## Context

Claude saw mostly text: a Slack picture, an email attachment or an Instagram photo was a name at best, and few tools could send one. Approvals lived only on the admin page and in the Mac app, so the owner had to leave the chat to say yes.

## Decision

- **One file id for every app.** Every tool that shows content lists its files as `<app>:<account>:<rest>`. `view_file` opens any of them, and every tool that sends takes a list of files: an id, a public link, plain text, or an upload. Switchboard copies the bytes from app to app; they do not pass through Claude.
- **How Claude sees a file.** Pictures come back as images, PDFs up to 5 MB as attached documents, and Word, Excel, PowerPoint and text files as text, read by a small reader in `src/office.ts` instead of a new dependency. Every file also comes with a download link.
- **Links instead of storage.** Download links are signed and last an hour; nothing is stored for them. `upload_link` gives a signed, one-use address for a file on the owner's computer. An upload is encrypted, at most 20 MB, and deleted after a day.
- **Only public addresses.** A link given as a file must be https and may not name a private or local address, checked again after each redirect.
- **Claude asks in the chat.** The new mode "Ask in the chat" relies on Claude's own tool permission prompt, the only question every Claude app can show. Each write tool is marked as needing the owner, and takes a required `approval` input, so a chat that loaded its tools in another mode cannot skip the question: its change waits in Switchboard instead.

## Consequences

"Ask in the chat" is only as strict as Claude's own settings: "Always allow" in claude.ai turns the question off, and Switchboard cannot see that. The default stays "Ask in Switchboard", which Claude cannot get around.

`linear_get_image` is gone; `view_file` does its job. `instagram_post` takes a file id instead of a Drive account and file. Instagram chats give pictures, and videos when the page offers them as a plain file.
