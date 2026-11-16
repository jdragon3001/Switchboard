import { z } from 'zod';
import { truncate, untrusted } from '../../text.ts';
import { tool } from '../kit.ts';

const API = 'https://www.googleapis.com/calendar/v3';

const time = z.iso
  .datetime({ offset: true })
  .describe('RFC 3339 time with an offset, e.g. 2025-11-17T09:00:00-05:00.');

interface Event {
  id: string;
  summary?: string;
  status?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  location?: string;
  description?: string;
  htmlLink?: string;
  hangoutLink?: string;
  organizer?: { email?: string; displayName?: string };
  attendees?: { email?: string; displayName?: string; responseStatus?: string; self?: boolean }[];
}

export const calendarTools = [
  tool({
    name: 'calendar_list_calendars',
    description: 'Lists the calendars on a Google account, with their ids, names and your access level.',
    kind: 'read',
    input: z.object({}),
    async run(ctx) {
      const r = await ctx.api<{
        items?: { id: string; summary: string; primary?: boolean; accessRole: string; timeZone?: string }[];
      }>(`${API}/users/me/calendarList?maxResults=250`);
      return {
        calendars: (r.items ?? []).map((c) => ({
          id: c.id,
          name: c.summary,
          primary: c.primary ?? false,
          access: c.accessRole,
          time_zone: c.timeZone,
        })),
      };
    },
  }),

  tool({
    name: 'calendar_list_events',
    description:
      'Lists events between two times on one calendar (the primary one by default), with attendees and meeting links.',
    kind: 'read',
    allAccounts: true,
    input: z.object({
      time_min: time,
      time_max: time,
      calendar_id: z.string().default('primary'),
      query: z.string().optional().describe('Only events matching this text.'),
      max_results: z.number().int().min(1).max(250).default(50),
      cursor: z.string().optional(),
    }),
    async run(ctx, i) {
      const p = new URLSearchParams({
        timeMin: i.time_min,
        timeMax: i.time_max,
        singleEvents: 'true',
        orderBy: 'startTime',
        maxResults: String(i.max_results),
      });
      if (i.query) p.set('q', i.query);
      if (i.cursor) p.set('pageToken', i.cursor);
      const r = await ctx.api<{ items?: Event[]; nextPageToken?: string; timeZone?: string }>(
        `${API}/calendars/${encodeURIComponent(i.calendar_id)}/events?${p}`,
      );
      return {
        time_zone: r.timeZone,
        events: (r.items ?? []).map((e) => ({
          id: e.id,
          title: e.summary,
          start: e.start?.dateTime ?? e.start?.date,
          end: e.end?.dateTime ?? e.end?.date,
          all_day: !e.start?.dateTime,
          status: e.status,
          location: e.location,
          meet: e.hangoutLink,
          link: e.htmlLink,
          organizer: e.organizer?.email,
          attendees: e.attendees?.slice(0, 50).map((a) => ({
            email: a.email,
            name: a.displayName,
            response: a.responseStatus,
          })),
          description: e.description ? untrusted(truncate(e.description, 2000)) : undefined,
        })),
        next_cursor: r.nextPageToken,
      };
    },
  }),

  tool({
    name: 'calendar_free_busy',
    description:
      'Shows the busy times between two times on one or more calendars (the primary one by default).',
    kind: 'read',
    allAccounts: true,
    input: z.object({
      time_min: time,
      time_max: time,
      calendar_ids: z.array(z.string()).min(1).max(20).default(['primary']),
    }),
    async run(ctx, i) {
      const r = await ctx.api<{
        calendars?: Record<
          string,
          { busy?: { start: string; end: string }[]; errors?: { reason: string }[] }
        >;
      }>(`${API}/freeBusy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          timeMin: i.time_min,
          timeMax: i.time_max,
          items: i.calendar_ids.map((id) => ({ id })),
        }),
      });
      return {
        calendars: Object.entries(r.calendars ?? {}).map(([id, c]) => ({
          calendar_id: id,
          busy: c.busy ?? [],
          error: c.errors?.[0]?.reason,
        })),
      };
    },
  }),
];
