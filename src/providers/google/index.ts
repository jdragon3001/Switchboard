import { type Provider, ToolError } from '../kit.ts';
import { apiTools } from './api.ts';
import { calendarTools } from './calendar.ts';
import { driveTools } from './drive.ts';
import { gmailTools } from './gmail.ts';

/** Full access, so google_write can do anything the owner can. The mode decides whether it may. */
export const GOOGLE_API_SCOPES = [
  'https://mail.google.com/',
  'https://www.googleapis.com/auth/drive',
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/documents',
  'https://www.googleapis.com/auth/spreadsheets',
  'https://www.googleapis.com/auth/presentations',
];

export const google: Provider = {
  id: 'google',
  displayName: 'Google',
  auth: {
    kind: 'oauth2',
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scopes: ['openid', 'email', 'profile', ...GOOGLE_API_SCOPES],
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
  tools: [...gmailTools, ...driveTools, ...calendarTools, ...apiTools],
};
