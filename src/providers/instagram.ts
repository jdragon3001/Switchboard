// Instagram, run by a real browser on the owner's Mac (mac.ts).
import { z } from 'zod';
import { type Provider, ToolError, tool } from './kit.ts';
import { INSTAGRAM_LIMITS } from './limits.ts';
import { askBeforeQueuing, describe, type Media, mediaItem, mediaLines, override, runJob } from './mac.ts';

const handle = z
  .string()
  .trim()
  .transform((u) => u.replace(/^@/, '').toLowerCase())
  .pipe(
    z.string().regex(/^[a-z0-9._]{1,30}$/, 'an Instagram username: letters, numbers, dots and underscores'),
  );

const POST_LINK = /^https:\/\/(?:www\.)?instagram\.com\/(?:[\w.]+\/)?(p|reel|reels)\/([\w-]+)/;
/** Any form of a post link, rewritten to the short one: instagram.com/<user>/reel/X → instagram.com/reel/X. */
const postUrl = z
  .url()
  .refine((u) => POST_LINK.test(u), 'a link to an Instagram post or Reel')
  .transform((u) => {
    const [, kind, id] = POST_LINK.exec(u) ?? [];
    return `https://www.instagram.com/${kind === 'p' ? 'p' : 'reel'}/${id}/`;
  });

const onlyVideo = (m: Media) =>
  m.kind === 'video' ? undefined : `A reel needs a video; ${m.name} is a picture.`;
const onlyPicture = (m: Media) =>
  m.kind === 'image'
    ? undefined
    : `A story needs a picture: Instagram's website takes no video stories. ${m.name} is a video.`;

const publishInput = (max: number) =>
  z.object({
    media: z.array(mediaItem).min(1).max(max),
    caption: z.string().max(2200).optional(),
    override_limits: override,
  });

export const instagramProvider: Provider = {
  id: 'instagram',
  displayName: 'Instagram',
  about:
    "DMs, posts, Reels, stories, comments and likes, done in a real browser on the owner's Mac, so each takes a minute and has daily limits.",
  auth: {
    kind: 'browser',
    username: handle,
    example: 'binaryheart',
    show: (u) => `@${u}`,
    limits: INSTAGRAM_LIMITS,
  },
  async whoami(ctx) {
    return {
      externalId: ctx.account.external_id ?? ctx.account.id,
      displayName: ctx.account.display_name ?? '',
    };
  },
  tools: [
    tool({
      name: 'instagram_read_inbox',
      description:
        'Lists the latest Direct message threads of one Instagram account: display name, username, a preview, and whether unread. Messages from strangers wait in the folder "requests", and ones Instagram suspects are spam in "hidden_requests". Opens no conversation, so nobody is shown "Seen". A request must be accepted (instagram_accept_request) before it can be answered. A group chat has no username.',
      kind: 'read',
      input: z.object({
        folder: z.enum(['inbox', 'requests', 'hidden_requests']).default('inbox'),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      run: (ctx, i) => runJob(ctx, 'read_inbox', i),
    }),
    tool({
      name: 'instagram_read_thread',
      description:
        'Reads the latest messages in the Direct thread with one person, with the pictures and videos in it: view_file shows one by its `file` id for a day. This opens the chat, so the person sees "Seen" (except for a request not accepted yet). When a preview is enough, use instagram_read_inbox, which shows nobody anything.',
      kind: 'read',
      input: z.object({ username: handle, limit: z.number().int().min(1).max(100).default(30) }),
      run: (ctx, i) => runJob(ctx, 'read_thread', i),
    }),
    tool({
      name: 'instagram_send_dm',
      description:
        'Sends a Direct message, with one picture or video, or only that. Instagram refuses pictures until the person has accepted the chat; the result then says only the text went out. Sends are spaced out to protect the account, so one may be queued for later.',
      kind: 'write',
      input: z.object({
        username: handle,
        text: z.string().min(1).max(2000).optional(),
        media: mediaItem.optional().describe('A picture (PNG or JPEG) or a video to send.'),
        override_limits: override,
      }),
      preview: async (ctx, i) =>
        describe(
          ctx,
          'send_dm',
          'Send an Instagram DM',
          `To @${i.username}`,
          [
            `To: @${i.username}`,
            ...(i.media ? await mediaLines(ctx, [i.media]) : []),
            '',
            i.text ?? '(no text)',
            '',
          ],
          i.override_limits,
        ),
      run: (ctx, { override_limits, media, ...i }) => {
        if (!i.text && !media) throw new ToolError('invalid_input', 'give text, media or both');
        return runJob(ctx, 'send_dm', i, { override: override_limits, media: media && [media] });
      },
    }),
    tool({
      name: 'instagram_like_post',
      description: 'Likes one post or Reel by its link.',
      kind: 'write',
      input: z.object({ url: postUrl, override_limits: override }),
      preview: (ctx, i) =>
        describe(ctx, 'like_post', 'Like an Instagram post', i.url, [`Post: ${i.url}`], i.override_limits),
      run: (ctx, { override_limits, ...i }) => runJob(ctx, 'like_post', i, { override: override_limits }),
    }),
    tool({
      name: 'instagram_comment',
      description: 'Comments on one post or Reel by its link.',
      kind: 'write',
      input: z.object({ url: postUrl, text: z.string().min(1).max(2200), override_limits: override }),
      preview: (ctx, i) =>
        describe(
          ctx,
          'comment',
          'Comment on an Instagram post',
          i.url,
          [`Post: ${i.url}`, '', i.text, ''],
          i.override_limits,
        ),
      run: (ctx, { override_limits, ...i }) => runJob(ctx, 'comment', i, { override: override_limits }),
    }),
    tool({
      name: 'instagram_post',
      description:
        'Publishes a feed post: one picture or video, or a carousel of up to 10, with an optional caption. Media come from a public https link or a file in any connected app.',
      kind: 'write',
      input: publishInput(10),
      preview: async (ctx, i) =>
        describe(
          ctx,
          'post',
          i.media.length > 1
            ? `Publish a carousel post (${i.media.length} items)`
            : 'Publish an Instagram post',
          i.caption ? `Caption: ${i.caption.slice(0, 80)}` : 'No caption',
          [...(await mediaLines(ctx, i.media)), '', i.caption ?? '(no caption)', ''],
          i.override_limits,
        ),
      run: (ctx, { override_limits, media, ...i }) =>
        runJob(ctx, 'post', i, { override: override_limits, media }),
    }),
    tool({
      name: 'instagram_post_reel',
      description: 'Publishes a Reel from one video, with an optional caption.',
      kind: 'write',
      input: publishInput(1),
      preview: async (ctx, i) =>
        describe(
          ctx,
          'reel',
          'Publish an Instagram Reel',
          i.caption ? `Caption: ${i.caption.slice(0, 80)}` : 'No caption',
          [...(await mediaLines(ctx, i.media, onlyVideo)), '', i.caption ?? '(no caption)', ''],
          i.override_limits,
        ),
      run: (ctx, { override_limits, media, ...i }) =>
        runJob(ctx, 'reel', i, { override: override_limits, media }),
    }),
    tool({
      name: 'instagram_post_story',
      description: "Publishes a story from one picture (JPEG). Instagram's website takes no video stories.",
      kind: 'write',
      input: z.object({ media: z.array(mediaItem).length(1), override_limits: override }),
      preview: async (ctx, i) =>
        describe(
          ctx,
          'story',
          'Publish an Instagram story',
          'One story',
          await mediaLines(ctx, i.media, onlyPicture),
          i.override_limits,
        ),
      run: (ctx, { override_limits, media }) =>
        runJob(ctx, 'story', {}, { override: override_limits, media }),
    }),
    tool({
      name: 'instagram_repost',
      description: "Reposts someone's post or Reel to this account, where Instagram's website offers it.",
      kind: 'write',
      input: z.object({ url: postUrl, override_limits: override }),
      preview: (ctx, i) =>
        describe(ctx, 'repost', 'Repost on Instagram', i.url, [`Post: ${i.url}`], i.override_limits),
      run: (ctx, { override_limits, ...i }) => runJob(ctx, 'repost', i, { override: override_limits }),
    }),
    tool({
      name: 'instagram_edit_caption',
      description: "Replaces the whole caption of one of this account's own posts or Reels.",
      kind: 'write',
      input: z.object({ url: postUrl, caption: z.string().max(2200) }),
      preview: (ctx, i) =>
        describe(
          ctx,
          'edit_caption',
          'Edit an Instagram caption',
          i.url,
          [`Post: ${i.url}`, 'New caption:', '', i.caption || '(empty)'],
          false,
        ),
      run: (ctx, i) => runJob(ctx, 'edit_caption', i),
    }),
    tool({
      name: 'instagram_delete_post',
      description: "Deletes one of this account's own posts or Reels.",
      kind: 'write',
      input: z.object({ url: postUrl }),
      preview: (ctx, i) =>
        describe(ctx, 'delete_post', 'Delete an Instagram post', i.url, [`Post: ${i.url}`], false),
      run: (ctx, i) => runJob(ctx, 'delete_post', i),
    }),
    tool({
      name: 'instagram_delete_story',
      description: "Deletes this account's latest story, or all of its current stories.",
      kind: 'write',
      input: z.object({ which: z.enum(['latest', 'all']).default('latest') }),
      preview: (ctx, i) =>
        describe(
          ctx,
          'delete_story',
          i.which === 'all' ? 'Delete ALL current Instagram stories' : 'Delete the latest Instagram story',
          i.which === 'all' ? 'Every current story' : 'Latest story',
          [],
          false,
        ),
      run: (ctx, i) => runJob(ctx, 'delete_story', i),
    }),
    tool({
      name: 'instagram_delete_comment',
      description:
        "Deletes this account's own comment on a post, found by its exact text. Instagram's website cannot edit a comment: to change one, delete it and comment again.",
      kind: 'write',
      input: z.object({ url: postUrl, text: z.string().min(1).describe('The exact text of the comment.') }),
      preview: (ctx, i) =>
        describe(
          ctx,
          'delete_comment',
          'Delete an Instagram comment',
          i.url,
          [`Post: ${i.url}`, 'Comment:', '', i.text],
          false,
        ),
      run: (ctx, i) => runJob(ctx, 'delete_comment', i),
    }),
    tool({
      name: 'instagram_unlike_post',
      description: "Removes this account's like from a post or Reel.",
      kind: 'write',
      input: z.object({ url: postUrl }),
      preview: (ctx, i) =>
        describe(ctx, 'unlike_post', 'Unlike an Instagram post', i.url, [`Post: ${i.url}`], false),
      run: (ctx, i) => runJob(ctx, 'unlike_post', i),
    }),
    tool({
      name: 'instagram_undo_repost',
      description: "Removes this account's repost of a post or Reel.",
      kind: 'write',
      input: z.object({ url: postUrl }),
      preview: (ctx, i) =>
        describe(ctx, 'undo_repost', 'Undo an Instagram repost', i.url, [`Post: ${i.url}`], false),
      run: (ctx, i) => runJob(ctx, 'undo_repost', i),
    }),
    tool({
      name: 'instagram_unsend_dm',
      description:
        "Unsends this account's own Direct message to one person, found by its exact text. They may already have seen it.",
      kind: 'write',
      input: z.object({
        username: handle,
        text: z.string().min(1).describe('The exact text of the message.'),
      }),
      preview: (ctx, i) =>
        describe(
          ctx,
          'unsend_dm',
          'Unsend an Instagram DM',
          `To @${i.username}`,
          [`To: @${i.username}`, 'Message:', '', i.text],
          false,
        ),
      run: (ctx, i) => runJob(ctx, 'unsend_dm', i),
    }),
    tool({
      name: 'instagram_accept_request',
      description:
        'Accepts one waiting message request, so the chat moves to the inbox and can be answered. The person can then see when their messages are read, see activity status, and call. Instagram has no undo for this.',
      kind: 'write',
      input: z.object({ username: handle }),
      preview: (ctx, i) =>
        describe(
          ctx,
          'accept_request',
          'Accept an Instagram message request',
          `From @${i.username}`,
          [`From: @${i.username}`, 'They will be able to see when you read their messages, and call you.'],
          false,
        ),
      run: (ctx, i) => runJob(ctx, 'accept_request', i),
    }),
    tool({
      name: 'instagram_delete_request',
      description:
        'Deletes one waiting message request without accepting it. Cannot be undone. The person is not blocked and can write again.',
      kind: 'write',
      input: z.object({ username: handle }),
      preview: (ctx, i) =>
        describe(
          ctx,
          'delete_request',
          'Delete an Instagram message request',
          `From @${i.username}`,
          [`From: @${i.username}`, 'The request is deleted for good. They are not blocked.'],
          false,
        ),
      run: (ctx, i) => runJob(ctx, 'delete_request', i),
    }),
  ].map(askBeforeQueuing),
};
