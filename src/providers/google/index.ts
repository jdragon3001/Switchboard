import { type Provider, ToolError } from '../kit.ts';
import { apiTools } from './api.ts';
import { calendarTools } from './calendar.ts';
import { contactTools } from './contacts.ts';
import { driveTools, openDriveFile } from './drive.ts';
import { folderTools } from './folders.ts';
import { gmailTools, openAttachment, sendAsList } from './gmail.ts';

/** Gmail rules, contacts and Meet, which arrived later (docs/adr/0006). */
const LATER_SCOPES = [
  'https://www.googleapis.com/auth/gmail.settings.basic',
  'https://www.googleapis.com/auth/contacts',
  'https://www.googleapis.com/auth/contacts.other.readonly',
  'https://www.googleapis.com/auth/directory.readonly',
  'https://www.googleapis.com/auth/meetings.space.created',
  'https://www.googleapis.com/auth/meetings.space.readonly',
];

/** Full access, so google_write can do anything the owner can. The mode decides whether it may. */
export const GOOGLE_API_SCOPES = [
  'https://mail.google.com/',
  'https://www.googleapis.com/auth/drive',
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/documents',
  'https://www.googleapis.com/auth/spreadsheets',
  'https://www.googleapis.com/auth/presentations',
  ...LATER_SCOPES,
];

export const google: Provider = {
  id: 'google',
  displayName: 'Google',
  about:
    'gmail_* for mail (gmail_send with `folder` keeps a project and its answers out of the inbox; `from` picks one of the send-as addresses list_accounts shows), drive_* for files, calendar_* for events, contacts_find for people. For anything else, such as Docs, Sheets, Slides, Forms and Meet: google_discover, then google_read or google_write.',
  auth: {
    kind: 'oauth2',
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scopes: ['openid', 'email', 'profile', ...GOOGLE_API_SCOPES],
    optional: LATER_SCOPES,
    // offline + consent: Google returns a refresh token every time, even when reconnecting an account.
    extraParams: { access_type: 'offline', prompt: 'consent', include_granted_scopes: 'false' },
    pkce: true,
    clientId: (env) => env.config.GOOGLE_CLIENT_ID,
    clientSecret: (env) => env.config.GOOGLE_CLIENT_SECRET,
    parseToken(json, previous) {
      if (json.error === 'invalid_grant') throw new ToolError('needs_reauth', 'Google refused the token');
      if (typeof json.access_token !== 'string')
        throw new ToolError('upstream_error', 'Google sent no access token');
      return {
        access_token: json.access_token,
        refresh_token: typeof json.refresh_token === 'string' ? json.refresh_token : previous?.refresh_token,
        expires_at: Date.now() + Number(json.expires_in ?? 3600) * 1000,
      };
    },
  },
  async whoami(ctx) {
    const me = await ctx.api<{ sub: string; email?: string; name?: string }>(
      'https://openidconnect.googleapis.com/v1/userinfo',
    );
    return { externalId: me.sub, displayName: me.email ?? me.name ?? me.sub };
  },
  async accountFacts(ctx) {
    const list = await sendAsList(ctx);
    if (list.length < 2) return {};
    return {
      send_as: list.map((a) => a.sendAsEmail),
      default_from: list.find((a) => a.isDefault)?.sendAsEmail,
    };
  },
  file(ctx, id) {
    const at = id.indexOf('/');
    const rest = id.slice(at + 1);
    return id.startsWith('gmail/') ? openAttachment(ctx, rest) : openDriveFile(ctx, rest);
  },
  tools: [...gmailTools, ...folderTools, ...driveTools, ...calendarTools, ...contactTools, ...apiTools],
};
