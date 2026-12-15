// LinkedIn, run by a real browser on the owner's Mac (mac.ts). LinkedIn's own API lets a personal app post and comment
// but not message or invite anyone, so everything goes through the website (docs/adr/0007-linkedin-through-the-mac.md).
// Ops start with li_, so a Mac app built before LinkedIn refuses them instead of running them on Instagram.
import { z } from 'zod';
import { type Provider, ToolError, tool } from './kit.ts';
import { LINKEDIN_LIMITS } from './limits.ts';
import { askBeforeQueuing, describe, type Media, mediaItem, mediaLines, override, runJob } from './mac.ts';

const PROFILE_LINK = /^(?:https?:\/\/)?(?:[a-z]{2,3}\.)?linkedin\.com\/in\/([^/?#]+).*$/i;
/** The last part of a profile link. LinkedIn also names people by an id starting with ACo, whose case matters. */
const person = z
  .string()
  .trim()
  .transform((u, ctx) => {
    const raw = u.replace(PROFILE_LINK, '$1').replace(/^@/, '');
    try {
      const name = decodeURIComponent(raw);
      return /^ACo[\w-]{20,}$/.test(name) ? name : name.toLowerCase();
    } catch {
      ctx.addIssue({ code: 'custom', message: 'a LinkedIn profile link or username' });
      return z.NEVER;
    }
  })
  .pipe(
    z
      .string()
      .regex(/^[\p{L}\p{M}\p{N}_-]{3,100}$/u, 'a LinkedIn profile link, or the part after /in/ in it'),
  );
const who = person.describe(
  'A profile link, or the part after /in/ in it. linkedin_find_people and the inbox give it as `username`.',
);

const POST_LINK =
  /^https:\/\/(?:[a-z]{2,3}\.)?linkedin\.com\/(?:feed\/update\/urn:li:|posts\/[^/?#]*?[-_])(activity|share|ugcPost)[:-](\d{10,25})(?!\d)/;
/** Any form of a post link, rewritten to the one form that always opens the post alone. */
const postUrl = z
  .string()
  .trim()
  .transform((u) => u.replace(/%3A/gi, ':'))
  .refine((u) => POST_LINK.test(u), 'a link to a LinkedIn post, from "Copy link to post"')
  .transform((u) => {
    const [, kind, id] = POST_LINK.exec(u) ?? [];
    return `https://www.linkedin.com/feed/update/urn:li:${kind}:${id}/`;
  });

const oneVideo = (m: Media, all: Media[]) =>
  m.kind === 'video' && all.length > 1
    ? 'A LinkedIn post takes either pictures or one video, not both.'
    : undefined;

export const linkedinProvider: Provider = {
  id: 'linkedin',
  displayName: 'LinkedIn',
  about:
    "messages, invitations to connect (with a note), posts, comments and likes, done in a real browser on the owner's Mac, so each takes a minute and has daily limits. linkedin_find_people first when you have only a name.",
  auth: {
    kind: 'browser',
    // The Mac checks who is signed in by the name in the profile link, which an ACo id never matches.
    username: person.refine((u) => !u.startsWith('ACo'), 'the end of your own profile link'),
    example: 'jane-doe-12345 (the end of your profile link)',
    show: (u) => `in/${u}`,
    limits: LINKEDIN_LIMITS,
  },
  async whoami(ctx) {
    return {
      externalId: ctx.account.external_id ?? ctx.account.id,
      displayName: ctx.account.display_name ?? '',
    };
  },
  tools: [
    tool({
      name: 'linkedin_find_people',
      description:
        "Searches LinkedIn for people by name, company, school or job title. Gives each one's name, username, how close they are (1st = connected), headline and place. Several people share most names: check with the owner before writing to one.",
      kind: 'read',
      input: z.object({
        query: z.string().trim().min(2).max(200),
        limit: z.number().int().min(1).max(10).default(10),
      }),
      run: (ctx, i) => runJob(ctx, 'li_find_people', i),
    }),
    tool({
      name: 'linkedin_read_inbox',
      description:
        'Lists the latest LinkedIn conversations: name, username, a preview, when, and whether unread. Opens none, so nothing is marked read. A group chat has no username.',
      kind: 'read',
      input: z.object({ limit: z.number().int().min(1).max(40).default(20) }),
      run: (ctx, i) => runJob(ctx, 'li_read_inbox', i),
    }),
    tool({
      name: 'linkedin_read_thread',
      description:
        'Reads the latest messages with one person. This opens the chat, so it is marked read and the person may see that. When a preview is enough, use linkedin_read_inbox.',
      kind: 'read',
      input: z.object({ username: who, limit: z.number().int().min(1).max(50).default(30) }),
      run: (ctx, i) => runJob(ctx, 'li_read_thread', i),
    }),
    tool({
      name: 'linkedin_send_dm',
      description:
        'Sends a LinkedIn message, with one picture or video, or only that. Works with connections and people already in the inbox; it never spends paid InMail. For anyone else, use linkedin_connect with a note. Sends are spaced out to protect the account, so one may be queued for later.',
      kind: 'write',
      input: z.object({
        username: who,
        text: z.string().trim().min(1).max(8000).optional(),
        media: mediaItem.optional().describe('A picture or a video to send.'),
        override_limits: override,
      }),
      preview: async (ctx, i) =>
        describe(
          ctx,
          'li_send_dm',
          'Send a LinkedIn message',
          `To in/${i.username}`,
          [
            `To: https://www.linkedin.com/in/${i.username}/`,
            ...(i.media ? await mediaLines(ctx, [i.media]) : []),
            '',
            i.text ?? '(no text)',
            '',
          ],
          i.override_limits,
        ),
      run: (ctx, { override_limits, media, ...i }) => {
        if (!i.text && !media) throw new ToolError('invalid_input', 'give text, media or both');
        return runJob(ctx, 'li_send_dm', i, { override: override_limits, media: media && [media] });
      },
    }),
    tool({
      name: 'linkedin_connect',
      description:
        'Invites one person to connect, with or without a note. A free account has only a few notes a month, of up to 200 characters each (300 with Premium); when none are left nothing is sent, and the owner can choose to go without one.',
      kind: 'write',
      input: z.object({
        username: who,
        note: z.string().trim().min(1).max(300).optional().describe('The personal note they read.'),
        override_limits: override,
      }),
      preview: (ctx, i) =>
        describe(
          ctx,
          'li_connect',
          i.note ? 'Invite someone to connect, with a note' : 'Invite someone to connect',
          `To in/${i.username}`,
          [`To: https://www.linkedin.com/in/${i.username}/`, '', i.note ?? '(no note)', ''],
          i.override_limits,
        ),
      run: (ctx, { override_limits, ...i }) => runJob(ctx, 'li_connect', i, { override: override_limits }),
    }),
    tool({
      name: 'linkedin_withdraw_invite',
      description:
        'Takes back an invitation to connect that has not been answered. LinkedIn then stops this account from inviting the same person again for up to three weeks.',
      kind: 'write',
      input: z.object({ username: who }),
      preview: (ctx, i) =>
        describe(
          ctx,
          'li_withdraw_invite',
          'Withdraw a LinkedIn invitation',
          `To in/${i.username}`,
          [
            `To: https://www.linkedin.com/in/${i.username}/`,
            'They cannot be invited again for up to 3 weeks.',
          ],
          false,
        ),
      run: (ctx, i) => runJob(ctx, 'li_withdraw_invite', i),
    }),
    tool({
      name: 'linkedin_read_invites',
      description:
        'Lists invitations to connect that wait for an answer, newest first, with any note: the ones sent to this account, or with direction "sent" the ones it sent, with when. Check "sent" before calling an unsure invitation a failure.',
      kind: 'read',
      input: z.object({
        direction: z.enum(['received', 'sent']).default('received'),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      run: (ctx, i) => runJob(ctx, 'li_read_invites', i),
    }),
    tool({
      name: 'linkedin_accept_invite',
      description: "Accepts one person's waiting invitation to connect.",
      kind: 'write',
      input: z.object({ username: who, override_limits: override }),
      preview: (ctx, i) =>
        describe(
          ctx,
          'li_accept_invite',
          'Accept a LinkedIn invitation',
          `From in/${i.username}`,
          [`From: https://www.linkedin.com/in/${i.username}/`],
          i.override_limits,
        ),
      run: (ctx, { override_limits, ...i }) =>
        runJob(ctx, 'li_accept_invite', i, { override: override_limits }),
    }),
    tool({
      name: 'linkedin_post',
      description:
        "Publishes a post on the account's own profile, seen by anyone: text, up to 9 pictures, or one video. Media come from a public https link or a file in any connected app.",
      kind: 'write',
      input: z.object({
        text: z.string().trim().min(1).max(3000).optional(),
        media: z.array(mediaItem).min(1).max(9).optional(),
        override_limits: override,
      }),
      preview: async (ctx, i) =>
        describe(
          ctx,
          'li_post',
          'Publish a LinkedIn post',
          i.text ? i.text.slice(0, 80) : 'No text',
          [
            'Seen by: anyone',
            ...(i.media ? await mediaLines(ctx, i.media, oneVideo) : []),
            '',
            i.text ?? '(no text)',
            '',
          ],
          i.override_limits,
        ),
      run: (ctx, { override_limits, media, ...i }) => {
        if (!i.text && !media) throw new ToolError('invalid_input', 'give text, media or both');
        return runJob(ctx, 'li_post', i, { override: override_limits, media });
      },
    }),
    tool({
      name: 'linkedin_delete_post',
      description: "Deletes one of this account's own posts.",
      kind: 'write',
      input: z.object({ url: postUrl }),
      preview: (ctx, i) =>
        describe(ctx, 'li_delete_post', 'Delete a LinkedIn post', i.url, [`Post: ${i.url}`], false),
      run: (ctx, i) => runJob(ctx, 'li_delete_post', i),
    }),
    tool({
      name: 'linkedin_comment',
      description: 'Comments on one LinkedIn post by its link.',
      kind: 'write',
      input: z.object({
        url: postUrl,
        text: z.string().trim().min(1).max(1250),
        override_limits: override,
      }),
      preview: (ctx, i) =>
        describe(
          ctx,
          'li_comment',
          'Comment on a LinkedIn post',
          i.url,
          [`Post: ${i.url}`, '', i.text, ''],
          i.override_limits,
        ),
      run: (ctx, { override_limits, ...i }) => runJob(ctx, 'li_comment', i, { override: override_limits }),
    }),
    tool({
      name: 'linkedin_delete_comment',
      description: "Deletes this account's own comment on a post, found by its exact text.",
      kind: 'write',
      input: z.object({ url: postUrl, text: z.string().min(1).describe('The exact text of the comment.') }),
      preview: (ctx, i) =>
        describe(
          ctx,
          'li_delete_comment',
          'Delete a LinkedIn comment',
          i.url,
          [`Post: ${i.url}`, 'Comment:', '', i.text],
          false,
        ),
      run: (ctx, i) => runJob(ctx, 'li_delete_comment', i),
    }),
    tool({
      name: 'linkedin_like_post',
      description: 'Likes one LinkedIn post by its link.',
      kind: 'write',
      input: z.object({ url: postUrl, override_limits: override }),
      preview: (ctx, i) =>
        describe(ctx, 'li_like_post', 'Like a LinkedIn post', i.url, [`Post: ${i.url}`], i.override_limits),
      run: (ctx, { override_limits, ...i }) => runJob(ctx, 'li_like_post', i, { override: override_limits }),
    }),
    tool({
      name: 'linkedin_unlike_post',
      description: "Removes this account's like or other reaction from a post.",
      kind: 'write',
      input: z.object({ url: postUrl }),
      preview: (ctx, i) =>
        describe(ctx, 'li_unlike_post', 'Unlike a LinkedIn post', i.url, [`Post: ${i.url}`], false),
      run: (ctx, i) => runJob(ctx, 'li_unlike_post', i),
    }),
    tool({
      name: 'linkedin_repost',
      description:
        "Reposts someone's post to this account's own followers, as it is or with a text above it.",
      kind: 'write',
      input: z.object({
        url: postUrl,
        text: z.string().trim().min(1).max(3000).optional(),
        override_limits: override,
      }),
      preview: (ctx, i) =>
        describe(
          ctx,
          'li_repost',
          'Repost on LinkedIn',
          i.url,
          [`Post: ${i.url}`, '', i.text ?? '(no text)', ''],
          i.override_limits,
        ),
      run: (ctx, { override_limits, ...i }) => runJob(ctx, 'li_repost', i, { override: override_limits }),
    }),
  ].map(askBeforeQueuing),
};
