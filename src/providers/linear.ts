import { z } from 'zod';
import { truncate, untrusted } from '../text.ts';
import { type CallCtx, ImageResult, type Provider, ToolError, tool } from './kit.ts';

async function gql<T>(ctx: CallCtx, query: string, variables: Record<string, unknown> = {}): Promise<T> {
  let r: { data?: T; errors?: { message: string; extensions?: { type?: string; code?: string } }[] };
  try {
    r = await ctx.api(`https://api.linear.app/graphql`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
      // Personal API keys go in the header as they are, with no "Bearer".
      auth: (key) => ({ Authorization: key }),
    });
  } catch (e) {
    if (e instanceof ToolError && /AUTHENTICATION_ERROR|authentication/i.test(e.message))
      return ctx.markNeedsReauth();
    throw e;
  }
  if (r.errors?.length) {
    const first = r.errors[0];
    if (
      first?.extensions?.code === 'AUTHENTICATION_ERROR' ||
      /authentication/i.test(first?.extensions?.type ?? '')
    ) {
      return ctx.markNeedsReauth();
    }
    throw new ToolError(
      'upstream_error',
      `Linear: ${r.errors
        .map((e) => e.message)
        .join('; ')
        .slice(0, 300)}`,
    );
  }
  return r.data as T;
}

const MAX_IMAGE_BYTES = 2_000_000;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const UPLOAD_LINK = /https:\/\/uploads\.linear\.app\/[^\s)"'<>\]]+/g;

const ISSUE_FIELDS = `id identifier title url priorityLabel updatedAt
  state { name type } team { key name } assignee { name email }`;

interface IssueBrief {
  identifier: string;
  title: string;
  url: string;
  priorityLabel?: string;
  updatedAt: string;
  state?: { name: string; type: string };
  team?: { key: string };
  assignee?: { name: string } | null;
}

const brief = (i: IssueBrief) => ({
  id: i.identifier,
  title: i.title,
  state: i.state?.name,
  team: i.team?.key,
  assignee: i.assignee?.name,
  priority: i.priorityLabel,
  updated: i.updatedAt,
  url: i.url,
});

export const linearProvider: Provider = {
  id: 'linear',
  displayName: 'Linear',
  auth: {
    kind: 'api_key',
    helpUrl: 'https://linear.app/settings/account/security',
    keyPattern: /^lin_api_[A-Za-z0-9]{20,}$/,
  },
  async whoami(ctx) {
    const d = await gql<{ viewer: { id: string; name: string }; organization: { id: string; name: string } }>(
      ctx,
      'query { viewer { id name } organization { id name } }',
    );
    return {
      externalId: `${d.organization.id}:${d.viewer.id}`,
      displayName: `${d.organization.name} (${d.viewer.name})`,
    };
  },
  tools: [
    tool({
      name: 'linear_search_issues',
      description:
        'Finds Linear issues by text in the title or description, team key, state name and assignee ("me", a name or an email). All filters are optional and combine.',
      kind: 'read',
      allAccounts: true,
      input: z.object({
        query: z.string().optional(),
        team: z.string().optional().describe('Team key, e.g. ENG.'),
        state: z.string().optional().describe('State name, e.g. "In Progress".'),
        assignee: z.string().optional().describe('"me", a name or an email.'),
        include_done: z.boolean().default(false).describe('Include completed and canceled issues.'),
        max_results: z.number().int().min(1).max(50).default(20),
        cursor: z.string().optional(),
      }),
      async run(ctx, i) {
        const and: Record<string, unknown>[] = [];
        if (i.query) {
          and.push({
            or: [
              { title: { containsIgnoreCase: i.query } },
              { description: { containsIgnoreCase: i.query } },
            ],
          });
        }
        if (i.team) and.push({ team: { key: { eqIgnoreCase: i.team } } });
        if (i.state) and.push({ state: { name: { eqIgnoreCase: i.state } } });
        else if (!i.include_done) and.push({ state: { type: { nin: ['completed', 'canceled'] } } });
        if (i.assignee) {
          and.push({
            assignee:
              i.assignee.toLowerCase() === 'me'
                ? { isMe: { eq: true } }
                : i.assignee.includes('@')
                  ? { email: { eqIgnoreCase: i.assignee } }
                  : { name: { containsIgnoreCase: i.assignee } },
          });
        }
        const d = await gql<{
          issues: { nodes: IssueBrief[]; pageInfo: { hasNextPage: boolean; endCursor: string } };
        }>(
          ctx,
          `query($filter: IssueFilter, $first: Int, $after: String) {
            issues(filter: $filter, first: $first, after: $after, orderBy: updatedAt) {
              nodes { ${ISSUE_FIELDS} } pageInfo { hasNextPage endCursor } } }`,
          { filter: and.length ? { and } : undefined, first: i.max_results, after: i.cursor },
        );
        return {
          issues: d.issues.nodes.map(brief),
          next_cursor: d.issues.pageInfo.hasNextPage ? d.issues.pageInfo.endCursor : undefined,
        };
      },
    }),

    tool({
      name: 'linear_get_issue',
      description:
        'Reads one Linear issue with its description, comments, labels and links. Takes an identifier such as ENG-123.',
      kind: 'read',
      input: z.object({
        issue: z.string().min(1).describe('Identifier such as ENG-123, or the issue id.'),
        max_chars: z.number().int().min(500).max(100_000).default(20_000),
      }),
      async run(ctx, i) {
        const d = await gql<{
          issue:
            | (IssueBrief & {
                description?: string;
                createdAt: string;
                labels: { nodes: { name: string }[] };
                project?: { name: string } | null;
                parent?: { identifier: string } | null;
                comments: { nodes: { body: string; createdAt: string; user?: { name: string } | null }[] };
                attachments: { nodes: { title: string; url: string }[] };
              })
            | null;
        }>(
          ctx,
          `query($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} description createdAt
            labels { nodes { name } } project { name } parent { identifier }
            comments(first: 50) { nodes { body createdAt user { name } } }
            attachments(first: 20) { nodes { title url } } } }`,
          { id: i.issue },
        );
        if (!d.issue) throw new ToolError('invalid_input', `No Linear issue ${i.issue}`);
        const x = d.issue;
        const comments = x.comments.nodes
          .slice()
          .reverse()
          .map((c) => `${c.user?.name ?? 'someone'} (${c.createdAt}):\n${c.body}`)
          .join('\n\n');
        return {
          ...brief(x),
          created: x.createdAt,
          project: x.project?.name,
          parent: x.parent?.identifier,
          labels: x.labels.nodes.map((l) => l.name),
          links: x.attachments.nodes,
          uploads: [
            ...new Set(
              [x.description ?? '', comments, ...x.attachments.nodes.map((n) => n.url)]
                .join('\n')
                .match(UPLOAD_LINK),
            ),
          ],
          description: untrusted(truncate(x.description ?? '', i.max_chars)),
          comments: comments ? untrusted(truncate(comments, i.max_chars)) : undefined,
        };
      },
    }),
    tool({
      name: 'linear_get_image',
      description:
        'Shows you an image from a Linear issue: pass a link from the `uploads` list of linear_get_issue. PNG, JPEG, GIF or WebP, up to 2 MB.',
      kind: 'read',
      input: z.object({
        url: z.string().describe('An https://uploads.linear.app/... link.'),
      }),
      async run(ctx, i) {
        const u = URL.parse(i.url);
        // The key goes only to Linear's own file host.
        if (u?.protocol !== 'https:' || u.hostname !== 'uploads.linear.app')
          throw new ToolError('invalid_input', 'Only https://uploads.linear.app links can be fetched.');
        const res = await ctx
          .api<Response>(u.href, {
            as: 'response',
            auth: (key) => ({ Authorization: key }),
            reauthOn401: false,
          })
          .catch((e: unknown) => {
            if (e instanceof ToolError && /HTTP 40[13]/.test(e.message))
              throw new ToolError(
                'invalid_input',
                'Linear would not return that file with this account. Is the issue in another workspace?',
              );
            throw e;
          });
        const type = (res.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
        const tooBig = () =>
          new ToolError('not_supported', `The image is over 2 MB. Open it in Linear instead: ${u.href}`);
        if (!IMAGE_TYPES.has(type)) {
          await res.body?.cancel();
          throw new ToolError(
            'not_supported',
            `That file is ${type || 'not an image'}. Open it in Linear: ${u.href}`,
          );
        }
        if (Number(res.headers.get('content-length') ?? 0) > MAX_IMAGE_BYTES) {
          await res.body?.cancel();
          throw tooBig();
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.length > MAX_IMAGE_BYTES) throw tooBig();
        return new ImageResult(bytes, type, { url: u.href, type, bytes: bytes.length });
      },
    }),
  ],
};
