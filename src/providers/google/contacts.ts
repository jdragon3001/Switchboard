import { z } from 'zod';
import { type CallCtx, ToolError, tool } from '../kit.ts';

const API = 'https://people.googleapis.com/v1';
const FIELDS = 'names,emailAddresses,phoneNumbers';

interface Person {
  resourceName: string;
  names?: { displayName?: string }[];
  emailAddresses?: { value?: string }[];
  phoneNumbers?: { value?: string }[];
  organizations?: { name?: string; title?: string }[];
}

const search = async (ctx: CallCtx, path: string, query: string) =>
  (
    (
      await ctx.api<{ results?: { person?: Person }[] }>(
        `${API}/${path}?${new URLSearchParams({ query, readMask: path === 'people:searchContacts' ? `${FIELDS},organizations` : FIELDS, pageSize: '10' })}`,
      )
    ).results ?? []
  ).flatMap((r) => (r.person ? [r.person] : []));

/** People at the same company. Only a work account has a directory, so a refusal means nobody. */
async function directory(ctx: CallCtx, query: string): Promise<Person[]> {
  const q = new URLSearchParams({
    query,
    readMask: `${FIELDS},organizations`,
    pageSize: '10',
    sources: 'DIRECTORY_SOURCE_TYPE_DOMAIN_PROFILE',
  });
  try {
    return (await ctx.api<{ people?: Person[] }>(`${API}/people:searchDirectoryPeople?${q}`)).people ?? [];
  } catch (e) {
    if (e instanceof ToolError && e.code !== 'needs_reauth') return [];
    throw e;
  }
}

export const contactTools = [
  tool({
    name: 'contacts_find',
    description:
      'Finds people by name, email or phone number in Google Contacts, among people the owner has emailed, and in the company directory. To save or change a contact, use google_write with service "people".',
    kind: 'read',
    allAccounts: true,
    input: z.object({ query: z.string().min(1) }),
    async run(ctx, { query }) {
      ctx.needs(['https://www.googleapis.com/auth/contacts']);
      const own = ['people:searchContacts', 'otherContacts:search'];
      // Google asks for an empty search first, which brings its index up to date.
      await Promise.all(own.map((p) => search(ctx, p, '')));
      const [saved = [], emailed = [], company = []] = await Promise.all([
        ...own.map((p) => search(ctx, p, query)),
        directory(ctx, query),
      ]);
      const shown = (list: Person[], from: string) =>
        list.map((p) => ({
          id: p.resourceName,
          name: p.names?.[0]?.displayName,
          emails: p.emailAddresses?.map((e) => e.value),
          phones: p.phoneNumbers?.map((e) => e.value),
          work:
            [p.organizations?.[0]?.title, p.organizations?.[0]?.name].filter(Boolean).join(', ') || undefined,
          from,
        }));
      return {
        people: [
          ...shown(saved, 'contacts'),
          ...shown(emailed, 'emailed before'),
          ...shown(company, 'company'),
        ],
      };
    },
  }),
];
