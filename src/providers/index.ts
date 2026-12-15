// The provider registry. Adding an app means adding its module here.

import type { Env } from '../config.ts';
import type { Account } from '../db.ts';
import { google } from './google/index.ts';
import { instagramProvider } from './instagram.ts';
import { CallCtx, type Provider } from './kit.ts';
import { linearProvider } from './linear.ts';
import { linkedinProvider } from './linkedin.ts';
import { notionProvider } from './notion.ts';
import { slackProvider } from './slack.ts';

export const PROVIDERS: Provider[] = [
  google,
  slackProvider,
  notionProvider,
  linearProvider,
  instagramProvider,
  linkedinProvider,
];

export const providerById = (id: string) => PROVIDERS.find((p) => p.id === id);

/** An account's extra facts (such as the addresses it sends as), or none when they can't be read within 4 seconds:
 * they are a help, never a reason for a page or a list to fail. */
export async function accountFacts(env: Env, a: Account): Promise<Record<string, unknown>> {
  const p = providerById(a.provider);
  if (!p?.accountFacts || a.status !== 'active') return {};
  const late = new Promise<Record<string, unknown>>((r) => setTimeout(() => r({}), 4000));
  return Promise.race([p.accountFacts(new CallCtx(env, p, a)).catch(() => ({})), late]);
}
