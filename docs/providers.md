# Setting up each app

You create your own Google and Slack apps, once each. Every Gmail account and every Slack workspace then uses the same app. Notion and Linear use one key per workspace. Replace `<host>` with your `PUBLIC_URL` host, such as `switchboard.yourname.workers.dev`.

## Google (Gmail, Drive, Calendar)

Sign in to [console.cloud.google.com](https://console.cloud.google.com) with any Google account.

1. Create a project named `switchboard`.
2. Enable the **Gmail API**, **Google Drive API** and **Google Calendar API**.
3. Open **Google Auth Platform** and click **Get started**: app name `Switchboard`, your support email, audience **External**, your contact email.
4. **Branding**: home page `https://<host>`, privacy policy `https://<host>/privacy`, terms `https://<host>/terms`, authorised domain `<host>` without its first label (for `switchboard.yourname.workers.dev`, enter `yourname.workers.dev`). Google won't let you publish without these.
5. **Audience**: click **Publish app**, then **Confirm**, so the status reads **In production**. In Testing mode, Google signs you out every 7 days.
6. **Data access**: add `openid`, `userinfo.email`, `userinfo.profile`, `gmail.readonly`, `gmail.compose`, `drive.readonly` and `calendar.readonly`. Ignore the prompt to submit for verification.
7. **Clients** → **Create client** → **Web application**, with redirect URIs `https://<host>/callback/google` and `http://localhost:8787/callback/google`. Copy the ID and secret into `.env` at once, because Google shows the secret only once.

When you connect an account, Google warns **"Google hasn't verified this app"**. Click **Advanced**, then **Go to Switchboard (unsafe)**. On the next screen, tick **Select all**, because Google lets you grant permissions one at a time. An unverified app can be used by 100 accounts in total, which doesn't matter for one owner.

For a **Google Workspace** account, the organization's admin can block unverified apps. If connecting fails, open admin.google.com → **Security** → **Access and data control** → **API controls** → **Manage third-party app access** and mark Switchboard as **Trusted**.

## Slack

1. At [api.slack.com/apps](https://api.slack.com/apps), choose **Create New App** → **From a manifest**, pick any workspace, and paste `docs/providers/slack-manifest.yaml` with `<host>` filled in.
2. **Manage Distribution**: tick every box under "Share Your App with Other Workspaces" and click **Activate Public Distribution**. Without it, the app installs only in the workspace that owns it. Nothing is published to the Slack Marketplace.
3. **Basic Information** → **App Credentials**: copy the Client ID and Client Secret into `.env`.
4. In Switchboard's admin page, click **Connect Slack** once per workspace, and choose the workspace at the top right of Slack's screen.

Slack only redirects to `https` addresses, so Slack connects through the deployed server, not `localhost`. The manifest turns on token rotation, so user tokens expire every 12 hours and Switchboard refreshes them. Switchboard uses user tokens, so Claude sees what you see, including DMs. It can't post: Slack has no draft API, so `slack_prepare_message` returns text for you to paste.

## Notion (one key per workspace)

1. At [notion.so/profile/integrations](https://www.notion.so/profile/integrations), create an **Internal** integration for the workspace, with only **Read content** ticked.
2. On each top-level page you want Claude to see, open **•••** → **Connections** and add the integration. Child pages are included.
3. In Switchboard's admin page, choose **Add Notion key**, give it a label and paste the secret (it starts with `ntn_`).

## Linear (one key per workspace)

1. In Linear, open **Settings** → **Account** → **Security & access** → **Personal API keys**, and create a key, read-only if offered.
2. In Switchboard's admin page, choose **Add Linear key**, give it a label and paste the key (it starts with `lin_api_`).
3. Repeat in each workspace: keys belong to one workspace.

## Add the connector to Claude

1. In claude.ai, open **Customize** → **Connectors** → **Add custom connector**. Name it `Switchboard`, with the URL `https://<host>/mcp`.
2. Claude opens Switchboard's sign-in page. Enter the admin password from `.env`, then click **Allow**.
3. In a new chat, turn the connector on and ask: "List my Switchboard accounts."

The connector appears in Claude Desktop and mobile automatically. Claude Code signs in through the same page.
