# Connecting your apps

<!-- Generated from src/guides.ts by `npm run docs`. Edit that file, not this one. -->

Each app has a guide below. The same guides appear in Switchboard's admin page, under **Setup guide** on each app, with your own address filled in. Here, replace `<host>` with your Switchboard address, such as `switchboard.yourname.workers.dev`.

## Google

Connects Gmail, Drive, Calendar, Docs, Sheets, Slides, Forms, Meet and Contacts. You create one Google app once, about 15 minutes. After that, each Google account signs in through it in a few clicks.

### One-time setup: create your Google app

1. Sign in to [Google Cloud console](https://console.cloud.google.com) with any Google account. It needn't be one you will connect.
2. Click the project menu at the top of the page, then **New project**. Name it `switchboard`, click **Create**, and check that it is selected at the top before going on.
3. Open the [API Library](https://console.cloud.google.com/apis/library). Search for each of these and click **Enable**: **Gmail API**, **Google Drive API**, **Google Calendar API**, **Google Docs API**, **Google Sheets API**, **Google Slides API**, **Google Forms API**, **Google Meet API** and **People API** (your contacts).
4. Open [Google Auth Platform](https://console.cloud.google.com/auth/overview) and click **Get started**. Enter the app name `Switchboard` and your email as the support email. Choose **External** as the audience, enter your email as the contact, agree to the policy and click **Create**.
5. Open the **Branding** tab. Set the app home page to `https://<host>`, the privacy policy to `https://<host>/privacy` and the terms of service to `https://<host>/terms`. Under **Authorized domains**, add `<host without its first part>`. Click **Save**. Google won't publish the app without these.
6. Open the **Audience** tab. Click **Publish app**, then **Confirm**, so the status reads **In production**. In Testing mode, Google signs your accounts out every 7 days.
7. Open the **Data access** tab and click **Add or remove scopes**. Under **Manually add scopes**, paste the list below, click **Add to table**, then **Update**, then **Save**. Ignore the note about verification: an app for your own accounts doesn't need it.

   ```
   openid
   https://www.googleapis.com/auth/userinfo.email
   https://www.googleapis.com/auth/userinfo.profile
   https://mail.google.com/
   https://www.googleapis.com/auth/drive
   https://www.googleapis.com/auth/calendar
   https://www.googleapis.com/auth/documents
   https://www.googleapis.com/auth/spreadsheets
   https://www.googleapis.com/auth/presentations
   https://www.googleapis.com/auth/gmail.settings.basic
   https://www.googleapis.com/auth/contacts
   https://www.googleapis.com/auth/contacts.other.readonly
   https://www.googleapis.com/auth/directory.readonly
   https://www.googleapis.com/auth/meetings.space.created
   https://www.googleapis.com/auth/meetings.space.readonly
   ```

8. Open the **Clients** tab and click **Create client**. Choose **Web application** and name it `Switchboard`. Under **Authorized redirect URIs**, add `https://<host>/callback/google`. If you also run Switchboard on your own computer, add `http://localhost:8787/callback/google` too. Click **Create**.
9. Copy the **Client ID** and **Client secret** straight away. Google shows the secret only once; if you lose it, add a new secret to the same client.
10. Add them to Switchboard. On Cloudflare, run `npx wrangler secret put GOOGLE_CLIENT_ID` and `npx wrangler secret put GOOGLE_CLIENT_SECRET`, pasting each value when asked. When running on your own computer, put them in `.env` instead and restart. Then reload the admin page: the Google card now has a **Connect Google** button.

### Connect each Google account

1. On Switchboard's Accounts page, type a name for the account in the Google card, such as `Work` or `Personal`. Claude uses this name to pick the account. Click **Connect Google**.
2. Choose the Google account to connect.
3. Google warns **Google hasn't verified this app**. That is expected: the app is your own. Click **Advanced**, then **Go to Switchboard (unsafe)**.
4. On the permissions screen, tick **Select all**, then click **Continue**. Google lets you grant each permission separately, and a missing one makes some tools fail.
5. You are back on Switchboard with the account marked **Active**. Click **Test** to check it.

- An unverified Google app can be used by up to 100 Google accounts in total, which is plenty for one person.
- Claude can read and change everything the account can: send mail, edit files, events, Docs, Sheets and Slides, and share or delete files. Whether a change runs at once, waits for your approval, or is refused depends on the mode in **Settings**.
- Does an account show **Reconnect to allow more**? Switchboard has learned something new since you connected it. Enable any API from step 3 you have not enabled yet, then click the button once. Until then everything else keeps working.

### If something goes wrong

- **Error 400: redirect_uri_mismatch**: The redirect URI in your Google client must be exactly `https://<host>/callback/google`, with no slash at the end.
- **Access blocked** or **admin_policy_enforced** on a work account: The organization's Google Workspace admin blocks unverified apps. They can allow it at [admin.google.com](https://admin.google.com): **Security** → **Access and data control** → **API controls** → **Manage third-party app access**, then add the app by its client ID and mark it **Trusted**.
- The account is signed out after a week: The app is still in Testing. Open the **Audience** tab and click **Publish app**, then click **Reconnect** on the account.
- A tool says Google denied access: A permission was left unticked. Click **Reconnect** and tick **Select all**.

## Slack

Connects any number of Slack workspaces. You create one Slack app once, from a ready-made manifest. After that, each workspace installs it in a few clicks.

### One-time setup: create your Slack app

1. Open [api.slack.com/apps](https://api.slack.com/apps), click **Create New App**, then **From a manifest**.
2. Pick any workspace you belong to and click **Next**. That workspace only owns the app; you can connect other workspaces later.
3. Choose **YAML**, replace everything in the box with the manifest below, and click **Next**, then **Create**.

   ```
   display_information:
     name: Switchboard
     description: Your Slack for Claude, through your own Switchboard server.
   oauth_config:
     redirect_urls:
       - https://<host>/callback/slack
     scopes:
       user:
         - search:read
         - channels:history
         - channels:read
         - groups:history
         - groups:read
         - im:history
         - im:read
         - mpim:history
         - mpim:read
         - users:read
         - users:read.email
         - chat:write
         - im:write
         - mpim:write
         - channels:write
         - groups:write
         - files:read
         - files:write
         - reactions:read
         - reactions:write
         - pins:read
         - pins:write
         - bookmarks:read
         - bookmarks:write
         - reminders:read
         - reminders:write
         - canvases:read
         - canvases:write
         - users.profile:read
         - users.profile:write
         - lists:read
         - lists:write
         - usergroups:read
         - usergroups:write
         - dnd:read
         - dnd:write
         - users:write
         - stars:read
         - stars:write
         - emoji:read
         - team:read
   settings:
     org_deploy_enabled: false
     socket_mode_enabled: false
     token_rotation_enabled: true
   ```

4. In the left menu, open **Manage Distribution**. Under **Share Your App with Other Workspaces**, tick every box, then click **Activate Public Distribution**. Without this, only the workspace that owns the app can connect. Nothing is listed in the Slack Marketplace.
5. Open **Basic Information**. Under **App Credentials**, copy the **Client ID**, then click **Show** and copy the **Client Secret**.
6. Add them to Switchboard. On Cloudflare, run `npx wrangler secret put SLACK_CLIENT_ID` and `npx wrangler secret put SLACK_CLIENT_SECRET`, pasting each value when asked. When running on your own computer, put them in `.env` instead and restart. Then reload the admin page: the Slack card now has a **Connect Slack** button.

### Connect each Slack workspace

1. Before you start, sign in to the workspace at [slack.com](https://slack.com/signin) in this browser. Slack only offers workspaces you are signed in to.
2. On Switchboard's Accounts page, type a name in the Slack card, such as the workspace's name. Click **Connect Slack**.
3. Under **Where do you want to use Switchboard?**, pick the workspace. Slack notes **App not approved by Slack**; that is expected, because the app is your own.
4. Click **Allow**. You are back on Switchboard with the workspace marked **Active**.

- Switchboard signs in as you, so Claude can read what you can read, including your DMs, and what it sends appears as sent by you. Whether a message goes out at once, waits for your approval, or is refused depends on the mode in **Settings**.
- Connected Slack before Claude could send messages? Open your app at [api.slack.com/apps](https://api.slack.com/apps), then **App Manifest**, replace everything with the manifest above and click **Save Changes**. Then click **Reconnect** on each workspace here. Until then, reading keeps working and sending is refused.
- Slack connects only through an `https` address, so connect Slack on your deployed Switchboard, not on `localhost`.

### If something goes wrong

- **redirect_uri did not match any configured URIs**: The manifest's redirect URL must be exactly `https://<host>/callback/slack`. Fix it under **OAuth & Permissions** → **Redirect URLs**.
- The workspace you want is not in the list: Sign in to that workspace at slack.com in the same browser, then click **Connect Slack** again.
- Slack asks you to **request** the app: That workspace lets only admins approve apps. Send the request; once an admin approves it, connect again.
- Only one workspace can connect: Public distribution is off. Open **Manage Distribution** and click **Activate Public Distribution**.

## Notion

Connects a Notion workspace with a personal access token: a key that reaches everything you can see in that workspace, including pages added later. There is nothing to share page by page. Repeat for each workspace.

### Connect each Notion workspace

1. In Notion, switch to the workspace you want, using the workspace menu at the bottom left. A token belongs to one workspace.
2. Open [Personal access tokens](https://www.notion.so/developers/tokens) and click **New token**.
3. Name it `Switchboard` and tick **Notion API**. If Notion asks which workspace, pick the one you want.
4. Set **Expiration** to **1 year**, then click **Create token**.
5. Copy the token straight away. Notion shows it only once.
6. On Switchboard's Accounts page, type a name in the Notion card, such as the workspace's name, paste the token, and click **Add Notion**.

- The token sees what you see: every page you can open in that workspace, and nothing you can't. Claude can read those pages, and create, edit, comment on and trash them, following the mode in **Settings**. Keep the token as private as a password.
- The token expires on the date you chose. Switchboard then marks the account **Needs reconnect**: make a new token, remove the account from its **•••** menu (hover the account to see it), and add it again.
- Want Claude to see only some pages? Use a connection instead: at [developer connections](https://app.notion.com/developers/connections), click **New connection**, tick **Read content** (and the insert, update and comment boxes if Claude may change things), pick the pages under **Content access**, and paste its **API token** here.

### If something goes wrong

- There is no **New token** button, or **Notion API** cannot be ticked: Your workspace lets only its owners make tokens with Notion API access. Ask an owner, or use a workspace you own.
- Switchboard says Notion didn't accept the token: It was copied incompletely, has expired, or was revoked. Make a new token and add it again.
- Searches find nothing: You pasted a connection's API token, which sees only pages given to it. Use a personal access token instead.

## Linear

Connects a Linear workspace with a personal API key. A key works in one workspace only, so repeat for each workspace.

### Connect each Linear workspace

1. In Linear, switch to the workspace you want, using the workspace menu at the top left.
2. Open **Settings** → **Account** → **Security & access** ([link](https://linear.app/settings/account/security)), and find **Personal API keys**.
3. Create a new key named `Switchboard`. Give it the **Read** and **Write** permissions (only **Read** if Claude must never change anything), and give it access to all teams, or only the teams Claude may see.
4. Copy the key straight away: Linear shows it only once. It starts with `lin_api_`.
5. On Switchboard's Accounts page, type a name in the Linear card, such as the workspace's name, paste the key, and click **Add Linear**.

- Claude can search and read issues, create and change them, comment, and reach projects, cycles and documents. Changes follow the mode in **Settings**.
- Connected Linear with a read-only key? Make a new key with **Read** and **Write**, then add it here under the same name. It replaces the old one.

### If something goes wrong

- You can't create an API key: A workspace admin has turned off member keys under **Settings** → **Administration** → **API**. Ask an admin to allow them.
- Switchboard says Linear rejected the key: The key was made in another workspace, or was revoked. Create a new one in the right workspace.

## Instagram

Instagram has no official way to read or send a personal account's messages, so Switchboard signs in the way you do: in a real Chrome window on your Mac, one saved window per account. The Switchboard menu-bar app runs it. This breaks Instagram's rules for automation, so an account can be limited or banned; Switchboard paces every action to lower that risk.

### Set up the Mac once

1. Install Google Chrome, if it is not installed.
2. Build and open the Switchboard menu-bar app. The steps are in `mac/README.md`.
3. On Switchboard's admin page, open **Settings**, click **Pair a Mac**, and copy the key it shows. It is shown once.
4. In the menu-bar app, paste `https://<host>` and the key, then click **Connect**.

### Add each Instagram account

1. On Switchboard's Accounts page, in the Instagram card, type a name such as `Binary Heart main` and the account's username, then click **Add**.
2. In the menu-bar app, click **Sign in** next to the account. A Chrome window opens on Instagram: sign in as that account, including any code Instagram asks for, then close the window.
3. The account turns **Active**. Claude can now use it.

- Claude can read the inbox and threads, send messages, like, comment, post photos, videos and carousels, post Reels and stories, and repost where the website offers it. Pictures and videos can come from a link or from a connected Google Drive. Every action follows the mode you set in **Settings**.
- Each account has recommended limits in **Settings**: how many of each action a day, a random gap between them, active hours, and a pause after Instagram shows a block. Actions are spaced out on their own. Going over a cap needs your say-so, at the risk of Instagram limiting the account.
- The Mac must be awake with the menu-bar app running. When it is off or asleep, nothing is queued by itself: Claude tells you, and asks whether to queue the action for when the Mac is back.

### If something goes wrong

- The account shows **Needs sign-in**: Instagram signed the browser out. Click **Sign in** in the menu-bar app and sign in again.
- Claude says the Mac could not do it because Instagram showed a check: Instagram asked to confirm it is you. Open the account in the menu-bar app, finish the check, and wait a day before sending more.

## LinkedIn

LinkedIn's official API cannot message or invite anyone, so Switchboard signs in the way you do: in a real Chrome window on your Mac, one saved window per account. The Switchboard menu-bar app runs it. LinkedIn's rules forbid automation, and it enforces them more strictly than Instagram, so an account can be limited or banned; Switchboard paces every action to lower that risk.

### Set up the Mac once

1. If the Mac already runs Instagram here, skip to the next part.
2. Install Google Chrome, if it is not installed.
3. Build and open the Switchboard menu-bar app. The steps are in `mac/README.md`.
4. On Switchboard's admin page, open **Settings**, click **Pair a Mac**, and copy the key it shows. It is shown once.
5. In the menu-bar app, paste `https://<host>` and the key, then click **Connect**.

### Add each LinkedIn account

1. Open your own LinkedIn profile and copy the end of its address: in `linkedin.com/in/jane-doe-12345` it is `jane-doe-12345`.
2. On Switchboard's Accounts page, in the LinkedIn card, type a name such as `Main`, paste that part, then click **Add**.
3. In the menu-bar app, click **Sign in** next to the account. A Chrome window opens on LinkedIn: sign in as that account, including any code LinkedIn asks for. The window closes by itself.
4. The account turns **Active**. Claude can now use it.

- Claude can find people, read the inbox and chats, send messages, invite people to connect with or without a note, list the invitations sent and received, withdraw and accept invitations, post text, pictures or a video, comment, like and repost. Every action follows the mode you set in **Settings**.
- A free LinkedIn account can add a note to only a few invitations a month. Claude tells you when none are left.
- Claude never spends InMail credits: a message goes only to a connection or someone already in your inbox.
- Set LinkedIn to English in that window: Switchboard finds the buttons by their English names.
- Each account has recommended limits in **Settings**: how many of each action a day, a random gap between them, active hours, and a pause after LinkedIn shows a block. Going over a cap needs your say-so.
- The Mac must be awake with the menu-bar app running.

### If something goes wrong

- The account shows **Needs sign-in**: LinkedIn signed the browser out, or someone else is signed in there. Click **Sign in** in the menu-bar app and sign in again.
- Claude says LinkedIn showed a block: LinkedIn asked to confirm it is you, or the weekly invitation limit is reached. Click **Sign in** in the menu-bar app and finish any check, then leave the account alone for a few days.

## Add Switchboard to Claude

1. In claude.ai, open **Customize** → **Connectors**, click **Add**, then **Add custom connector**.
2. Name it `Switchboard`, with the URL `https://<host>/mcp`, and click **Add**.
3. Click **Connect**. Switchboard's sign-in page opens: enter your admin password, then click **Allow**.
4. In a new chat, ask: "List my Switchboard accounts."

The connector also appears in Claude Desktop and the mobile apps. Claude Code signs in through the same page. Each tool starts as **Needs approval**, so Claude asks in the chat before using it. On the connector's page in claude.ai, set the tools that only read to **Always allow**, and leave the ones that change things.
