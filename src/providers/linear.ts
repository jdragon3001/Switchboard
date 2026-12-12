import { z } from 'zod';
import { truncate, untrusted } from '../text.ts';
import { type CallCtx, ImageResult, inFull, type Provider, ToolError, tool } from './kit.ts';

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
    if (/^\s*mutation/.test(query) && /scope/i.test(first?.message ?? ''))
      throw new ToolError(
        'upstream_error',
        'This Linear key may only read. Ask the owner to make a key with Read and Write, and add it in Switchboard under the same name.',
      );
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

// ---------- writing ----------

const PRIORITIES = ['none', 'urgent', 'high', 'medium', 'low'] as const; // Linear numbers them in this order

const issueFields = {
  description: z.string().max(100_000).optional().describe('Markdown.'),
  state: z.string().optional().describe('State name, e.g. "In Progress".'),
  assignee: z.string().optional().describe('"me", a name, an email, or "none".'),
  priority: z.enum(PRIORITIES).optional(),
  labels: z.array(z.string()).optional().describe('Label names. Replaces the labels already there.'),
  project: z.string().optional().describe('Project name, or "none".'),
  parent: z.string().optional().describe('Parent issue, e.g. ENG-12, or "none".'),
  due_date: z
    .string()
    .regex(/^(\d{4}-\d{2}-\d{2}|none)$/)
    .optional()
    .describe('YYYY-MM-DD, or "none".'),
};
type IssueFields = { title?: string } & {
  [K in keyof typeof issueFields]?: z.infer<(typeof issueFields)[K]>;
};

interface Team {
  id: string;
  key: string;
  name: string;
  states: { nodes: { id: string; name: string }[] };
}
const TEAM = 'id key name states(first: 100) { nodes { id name } }';

/** The one item a name means, or an error that lists the choices. */
function only<T extends { name: string }>(found: T[], what: string, name: string): T {
  const exact = found.filter((x) => x.name.toLowerCase() === name.toLowerCase());
  const pick = exact.length ? exact : found;
  if (pick.length === 1) return pick[0] as T;
  throw new ToolError(
    'invalid_input',
    pick.length
      ? `Several ${what}s match "${name}": ${pick.map((x) => x.name).join(', ')}. Be more exact.`
      : `No ${what} is called "${name}".`,
  );
}

/** Turns names into the ids Linear wants, so a wrong name fails before the owner is asked. */
async function issueInput(ctx: CallCtx, team: Team, f: IssueFields) {
  const input: Record<string, unknown> = {};
  // What the names turned out to mean: "ana" may be Ana Lima, and the owner approves that.
  const meant: IssueFields = { ...f };
  if (f.title !== undefined) input.title = f.title;
  if (f.description !== undefined) input.description = f.description;
  if (f.priority) input.priority = PRIORITIES.indexOf(f.priority);
  if (f.due_date) input.dueDate = f.due_date === 'none' ? null : f.due_date;
  if (f.state) {
    const states = team.states.nodes;
    const s = states.find((x) => x.name.toLowerCase() === f.state?.toLowerCase());
    if (!s)
      throw new ToolError(
        'invalid_input',
        `Team ${team.key} has no state "${f.state}". It has: ${states.map((x) => x.name).join(', ')}.`,
      );
    input.stateId = s.id;
  }
  if (f.assignee === 'none') input.assigneeId = null;
  else if (f.assignee) {
    const filter =
      f.assignee.toLowerCase() === 'me'
        ? { isMe: { eq: true } }
        : f.assignee.includes('@')
          ? { email: { eqIgnoreCase: f.assignee } }
          : {
              active: { eq: true },
              or: [
                { name: { containsIgnoreCase: f.assignee } },
                { displayName: { containsIgnoreCase: f.assignee } },
              ],
            };
    const d = await gql<{ users: { nodes: { id: string; name: string }[] } }>(
      ctx,
      'query($f: UserFilter) { users(filter: $f, first: 10) { nodes { id name } } }',
      { f: filter },
    );
    const person = only(d.users.nodes, 'person', f.assignee);
    input.assigneeId = person.id;
    meant.assignee = person.name;
  }
  if (f.labels) {
    const ids: string[] = [];
    for (const name of f.labels) {
      const d = await gql<{
        issueLabels: { nodes: { id: string; name: string; team: { id: string } | null }[] };
      }>(
        ctx,
        'query($n: String!) { issueLabels(filter: { name: { eqIgnoreCase: $n } }, first: 50) { nodes { id name team { id } } } }',
        { n: name },
      );
      const usable = d.issueLabels.nodes.filter((l) => !l.team || l.team.id === team.id);
      const own = usable.find((l) => l.team) ?? usable[0];
      if (!own) throw new ToolError('invalid_input', `Team ${team.key} has no label "${name}".`);
      ids.push(own.id);
    }
    input.labelIds = ids;
  }
  if (f.project === 'none') input.projectId = null;
  else if (f.project) {
    const d = await gql<{ projects: { nodes: { id: string; name: string }[] } }>(
      ctx,
      'query($n: String!) { projects(filter: { name: { containsIgnoreCase: $n } }, first: 10) { nodes { id name } } }',
      { n: f.project },
    );
    const project = only(d.projects.nodes, 'project', f.project);
    input.projectId = project.id;
    meant.project = project.name;
  }
  if (f.parent === 'none') input.parentId = null;
  else if (f.parent) {
    const parent = await oneIssue(ctx, f.parent);
    input.parentId = parent.id;
    meant.parent = `${parent.identifier} ${parent.title}`;
  }
  return { input, meant };
}

type FullIssue = Omit<IssueBrief, 'team'> & { id: string; team: Team };
async function oneIssue(ctx: CallCtx, id: string): Promise<FullIssue> {
  const d = await gql<{ issue: FullIssue | null }>(
    ctx,
    `query($id: String!) { issue(id: $id) { id identifier title url priorityLabel updatedAt
      state { name type } assignee { name email } team { ${TEAM} } } }`,
    { id },
  );
  if (!d.issue) throw new ToolError('invalid_input', `No Linear issue ${id}`);
  return d.issue;
}

async function oneTeam(ctx: CallCtx, key: string): Promise<Team> {
  const d = await gql<{ teams: { nodes: Team[] } }>(ctx, `query { teams(first: 50) { nodes { ${TEAM} } } }`);
  const want = key.toLowerCase();
  const team = d.teams.nodes.find((t) => t.key.toLowerCase() === want || t.name.toLowerCase() === want);
  if (!team)
    throw new ToolError(
      'invalid_input',
      `No team "${key}". The teams are: ${d.teams.nodes.map((t) => `${t.key} (${t.name})`).join(', ')}.`,
    );
  return team;
}

const fieldLines = (f: IssueFields) =>
  Object.entries(f)
    .filter(([k, v]) => v !== undefined && k in { title: 1, ...issueFields } && k !== 'description')
    .map(([k, v]) => `${k.replace('_', ' ')}: ${Array.isArray(v) ? v.join(', ') || 'none' : v}`)
    .concat(f.description !== undefined ? ['', f.description] : [])
    .join('\n');

const actingAs = (ctx: CallCtx) => ctx.account.display_name ?? ctx.account.label;

const variables = z.record(z.string(), z.unknown()).default({});

export const linearProvider: Provider = {
  id: 'linear',
  displayName: 'Linear',
  auth: {
    kind: 'api_key',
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

    tool({
      name: 'linear_create_issue',
      description: 'Creates a Linear issue in a team. States, people, labels and projects go by name.',
      kind: 'write',
      input: z.object({
        team: z.string().min(1).describe('Team key or name, e.g. ENG.'),
        title: z.string().min(1).max(500),
        ...issueFields,
      }),
      async preview(ctx, i) {
        const team = await oneTeam(ctx, i.team);
        const { meant } = await issueInput(ctx, team, i);
        return {
          action: 'Create a Linear issue',
          summary: `"${i.title}" in ${team.name} (${team.key}), as ${actingAs(ctx)}`,
          details: `Team: ${team.name} (${team.key})\n${fieldLines(meant)}`,
        };
      },
      async run(ctx, i) {
        const team = await oneTeam(ctx, i.team);
        const input = { teamId: team.id, ...(await issueInput(ctx, team, i)).input };
        const d = await gql<{ issueCreate: { issue: IssueBrief } }>(
          ctx,
          `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { issue { ${ISSUE_FIELDS} } } }`,
          { input },
        );
        return { ...brief(d.issueCreate.issue), note: 'Created.' };
      },
    }),

    tool({
      name: 'linear_update_issue',
      description:
        'Changes a Linear issue: title, description, state, assignee, priority, labels, project, parent or due date. Only the fields you give change.',
      kind: 'write',
      input: z.object({
        issue: z.string().min(1).describe('Identifier such as ENG-123.'),
        title: z.string().min(1).max(500).optional(),
        ...issueFields,
      }),
      async preview(ctx, i) {
        const x = await oneIssue(ctx, i.issue);
        const { input, meant } = await issueInput(ctx, x.team, i);
        if (!Object.keys(input).length)
          throw new ToolError('invalid_input', 'give at least one field to change');
        return {
          action: 'Change a Linear issue',
          summary: `${x.identifier} "${x.title}", as ${actingAs(ctx)}`,
          details: `Issue: ${x.identifier} ${x.title}\nNow: ${x.state?.name ?? ''}, ${x.assignee?.name ?? 'nobody assigned'}, ${x.priorityLabel ?? ''}\n\nNew values:\n${fieldLines(meant)}`,
        };
      },
      async run(ctx, i) {
        const x = await oneIssue(ctx, i.issue);
        const { input } = await issueInput(ctx, x.team, i);
        const d = await gql<{ issueUpdate: { issue: IssueBrief } }>(
          ctx,
          `mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { issue { ${ISSUE_FIELDS} } } }`,
          { id: x.id, input },
        );
        return { ...brief(d.issueUpdate.issue), note: 'Changed.' };
      },
    }),

    tool({
      name: 'linear_comment',
      description: 'Comments on a Linear issue as the owner.',
      kind: 'write',
      input: z.object({
        issue: z.string().min(1).describe('Identifier such as ENG-123.'),
        body: z.string().min(1).max(50_000).describe('Markdown.'),
      }),
      async preview(ctx, i) {
        const x = await oneIssue(ctx, i.issue);
        return {
          action: 'Comment on a Linear issue',
          summary: `On ${x.identifier} "${x.title}", as ${actingAs(ctx)}`,
          details: `Issue: ${x.identifier} ${x.title}\n\n${i.body}`,
        };
      },
      async run(ctx, i) {
        const x = await oneIssue(ctx, i.issue);
        const d = await gql<{ commentCreate: { comment: { id: string; url: string } } }>(
          ctx,
          'mutation($input: CommentCreateInput!) { commentCreate(input: $input) { comment { id url } } }',
          { input: { issueId: x.id, body: i.body } },
        );
        return {
          issue: x.identifier,
          comment_id: d.commentCreate.comment.id,
          url: d.commentCreate.comment.url,
          note: 'Comment added.',
        };
      },
    }),

    tool({
      name: 'linear_read',
      description:
        "Runs any read-only GraphQL query on Linear's API, for what the other tools do not cover: projects, cycles, documents, initiatives, teams, labels.",
      kind: 'read',
      input: z.object({
        query: z.string().min(1),
        variables,
        max_chars: z.number().int().min(500).max(200_000).default(30_000),
      }),
      async run(ctx, i) {
        // Outside text in quotes and comments, so a search for the word "mutation" still works.
        const bare = i.query.replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|#.*/g, ' ');
        if (!/^\s*(query\b|\{)/.test(bare) || /\b(mutation|subscription)\b/.test(bare))
          throw new ToolError('invalid_input', 'Start with "query" or "{". Changes go through linear_write.');
        const d = await gql<unknown>(ctx, i.query, i.variables);
        return { response: untrusted(truncate(JSON.stringify(d), i.max_chars)) };
      },
    }),

    tool({
      name: 'linear_write',
      description:
        "Runs any GraphQL mutation on Linear's API, for what the other tools do not cover: issueDelete (to the trash for 30 days), commentDelete, projectCreate, documentCreate, issueRelationCreate, issueLabelCreate.",
      kind: 'write',
      input: z.object({ mutation: z.string().min(1).max(8000), variables }),
      async preview(ctx, i) {
        if (!/^\s*mutation\b/.test(i.mutation))
          throw new ToolError('invalid_input', 'Start with "mutation".');
        const name = /\{\s*(?:\w+\s*:\s*)?(\w+)/.exec(
          i.mutation.replace(/^\s*mutation[^({]*(\([^)]*\))?/, ''),
        )?.[1];
        // Linear's issue changes take the issue's id, which means nothing to the owner.
        const id = i.variables.id;
        const x =
          /^issue(Update|Delete|Archive|Unarchive)$/.test(name ?? '') && typeof id === 'string'
            ? await oneIssue(ctx, id)
            : undefined;
        return {
          action: `Change in Linear: ${name ?? 'mutation'}`,
          summary: `${x ? `${x.identifier} "${x.title}", as` : 'As'} ${actingAs(ctx)}`,
          details: `Linear:\n${i.mutation}\n\n${inFull(i.variables)}`,
        };
      },
      async run(ctx, i) {
        const d = await gql<unknown>(ctx, i.mutation, i.variables);
        return { response: untrusted(truncate(JSON.stringify(d), 10_000)) };
      },
    }),
  ],
};
