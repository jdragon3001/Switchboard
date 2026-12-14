// The provider registry. Adding an app means adding its module here.
import { google } from './google/index.ts';
import { instagramProvider } from './instagram.ts';
import type { Provider } from './kit.ts';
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
