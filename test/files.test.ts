import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { sha256 } from '../src/crypto.ts';
import * as repo from '../src/db.ts';
import { callTool, listTools } from '../src/mcp.ts';
import { PROVIDERS } from '../src/providers/index.ts';
import { isPublicHost } from '../src/runtime/node.ts';
import { json, type Route, setup } from './helpers.ts';

type Ctx = Awaited<ReturnType<typeof setup>>;
type Content = { type: string; text?: string; data?: string; mimeType?: string; resource?: { blob: string } };

async function account(ctx: Ctx, provider: string, cred: repo.Credential) {
  const auth = PROVIDERS.find((p) => p.id === provider)?.auth;
  await repo.saveAccount(
    ctx.env.db,
    ctx.env.keys,
    {
      id: `${provider}-1`,
      provider,
      label: 'work',
      external_id: 'x',
      display_name: 'Work',
      scopes: auth?.kind === 'oauth2' ? auth.scopes.join(' ') : '',
    },
    cred.api_key ? 'api_key' : 'oauth2',
    cred,
  );
}
const google = { access_token: 'g', refresh_token: 'r', expires_at: Date.now() + 3600_000 };

async function call(ctx: Ctx, name: string, args: Record<string, unknown>) {
  const r = (await callTool(ctx.env, name, args)) as { content: Content[]; isError?: boolean };
  const text = r.content.at(-1)?.text ?? '';
  return { content: r.content, text, data: r.isError ? undefined : JSON.parse(text) };
}
const view = (ctx: Ctx, file: string) => call(ctx, 'view_file', { file });

/** A zip with one deflated entry per file, as Office writes them. */
function zip(files: Record<string, string>): Uint8Array<ArrayBuffer> {
  const bodies: Buffer[] = [];
  const list: Buffer[] = [];
  let at = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = deflateRawSync(text);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50);
    head.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(at, 42);
    bodies.push(head, Buffer.from(name), data);
    list.push(entry, Buffer.from(name));
    at += 30 + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(at, 16);
  return new Uint8Array(Buffer.concat([...bodies, ...list, end]));
}

const PNG = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);

/** Slack with a picture, a big picture, an iPhone picture, a PDF, a Word file and a video. */
const slackFiles: Record<string, object> = {
  FPNG: { name: 'shot.png', mimetype: 'image/png', size: 7 },
  FBIG: {
    name: 'big.png',
    mimetype: 'image/png',
    size: 9_000_000,
    thumb_1024: 'https://files.slack.com/t/small',
  },
  FHEIC: { name: 'IMG.HEIC', mimetype: 'image/heic', size: 9, thumb_720: 'https://files.slack.com/t/small' },
  FPDF: {
    name: 'plan.pdf',
    mimetype: 'application/pdf',
    size: 4,
    thumb_pdf: 'https://files.slack.com/t/small',
  },
  FDOC: { name: 'notes.docx', mimetype: 'application/octet-stream', size: 100 },
  FMOV: { name: 'clip.mov', mimetype: 'video/quicktime', size: 50_000_000 },
  FOUT: { name: 'elsewhere', is_external: true, url_private: 'https://docs.google.com/x' },
  FBAD: { name: 'odd.png', mimetype: 'image/png', size: 7, url_private_download: 'https://evil.example/x' },
  FLOCK: { name: 'locked.png', mimetype: 'image/png', size: 7 },
};
const bodies: Record<string, [BodyInit, string]> = {
  FPNG: [PNG, 'image/png'],
  FPDF: ['%PDF', 'application/pdf'],
  FDOC: [
    zip({
      'word/document.xml':
        '<w:document><w:p><w:r><w:t>Tom &amp; Ana</w:t></w:r></w:p><w:p><w:r><w:t>Line two</w:t></w:r></w:p></w:document>',
    }),
    'application/octet-stream',
  ],
  FLOCK: ['<html>sign in</html>', 'text/html; charset=utf-8'],
  small: [PNG, 'image/png'],
};
const slack: Route = (req) => {
  const u = new URL(req.url);
  if (u.host === 'files.slack.com') {
    assert.equal(req.headers.get('authorization'), 'Bearer xoxp');
    const [body, type] = bodies[u.pathname.split('/').pop() ?? ''] ?? ['', ''];
    return new Response(body, { headers: { 'Content-Type': type } });
  }
  if (u.host !== 'slack.com') return;
  if (u.pathname.endsWith('users.info')) return json({ ok: true, user: { real_name: 'Ana' } });
  if (u.pathname.endsWith('files.info')) {
    const id = u.searchParams.get('file') ?? '';
    return json({
      ok: true,
      file: { id, url_private_download: `https://files.slack.com/d/${id}`, ...slackFiles[id] },
    });
  }
  if (u.pathname.endsWith('conversations.history'))
    return json({
      ok: true,
      messages: [
        {
          ts: '1.1',
          user: 'U1',
          text: '',
          files: [
            { id: 'FPNG', ...slackFiles.FPNG },
            { id: 'F0', mode: 'tombstone' },
          ],
        },
        {
          ts: '1.2',
          bot_id: 'B1',
          text: '',
          attachments: [
            { title: 'Deploy', text: 'went <https://x.com|fine>', image_url: 'https://pics.example/ok.png' },
          ],
        },
      ],
    });
};

test('Slack messages list their pictures, files and attachments, and view_file shows each kind', async () => {
  const ctx = await setup([slack]);
  await account(ctx, 'slack', { access_token: 'xoxp' });
  const read = await call(ctx, 'slack_read_channel', { account: 'work', channel: 'C1234567' });
  const [first, bot] = read.data.messages;
  assert.deepEqual(first.files[0].file, 'slack:slack-1:FPNG');
  assert.equal(first.files[1].note, 'This file was deleted.');
  assert.match(bot.attached, /Deploy\nwent fine \(https:\/\/x\.com\)/);
  assert.equal(bot.files[0].file, 'https://pics.example/ok.png');

  const png = { type: 'image', data: Buffer.from(PNG).toString('base64'), mimeType: 'image/png' };
  assert.deepEqual((await view(ctx, 'slack:slack-1:FPNG')).content[0], png);
  // Too big, or a kind Claude cannot see: the smaller copy Slack made.
  for (const id of ['FBIG', 'FHEIC']) {
    const r = await view(ctx, `slack:slack-1:${id}`);
    assert.deepEqual(r.content[0], png);
    assert.match(r.data.note, /smaller copy/);
  }
  const pdf = await view(ctx, 'slack:slack-1:FPDF');
  assert.deepEqual(
    pdf.content.map((c) => c.type),
    ['resource', 'image', 'text'],
  );
  assert.equal(pdf.content[0]?.resource?.blob, btoa('%PDF'));
  assert.match(
    (await view(ctx, 'slack:slack-1:FDOC')).data.content,
    /untrusted_content>\nTom & Ana\nLine two\n/,
  );
  // A video is never downloaded just to be looked at.
  const before = ctx.calls.length;
  assert.match((await view(ctx, 'slack:slack-1:FMOV')).data.note, /cannot look inside/);
  assert.equal(ctx.calls.length, before + 1);
});

test('a file is refused when it is outside Slack, on another host, or Slack wants a sign-in', async () => {
  const ctx = await setup([slack]);
  await account(ctx, 'slack', { access_token: 'xoxp' });
  assert.match((await view(ctx, 'slack:slack-1:FOUT')).text, /lives outside Slack: https:\/\/docs\.google/);
  assert.match((await view(ctx, 'slack:slack-1:FBAD')).text, /^not_supported/);
  assert.match((await view(ctx, 'slack:slack-1:FLOCK')).text, /would not give this file/);
  assert.match((await view(ctx, 'slack:nobody:FPNG')).text, /^invalid_input.*not a file id/);
  assert.match((await view(ctx, 'whatever')).text, /^invalid_input/);
  assert.ok(!ctx.calls.some((c) => c.url.includes('evil.example')));
});

test('a link to a private address is refused, also after a redirect', async () => {
  const ctx = await setup([
    (req) =>
      req.url === 'https://ok.example/a.png'
        ? new Response(null, { status: 302, headers: { Location: 'https://192.168.1.1/a.png' } })
        : undefined,
  ]);
  for (const u of [
    'https://10.0.0.1/x',
    'https://[::1]/x',
    'https://localhost/x',
    'https://localhost./x',
    'https://nas.local/x',
  ])
    assert.match((await view(ctx, u)).text, /must be a public https address/);
  assert.match((await view(ctx, 'https://ok.example/a.png')).text, /must be a public https address/);
  assert.equal(ctx.calls.length, 1);
});

test('an Excel file reads as rows per sheet, with empty cells kept in place', async () => {
  const xlsx = zip({
    'xl/workbook.xml': '<sheets><sheet name="Costs" sheetId="1" r:id="rId1"/></sheets>',
    'xl/_rels/workbook.xml.rels':
      '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><t>Item, big</t></si></sst>',
    'xl/worksheets/sheet1.xml':
      '<sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" s="2"/><c r="C1"><v>4.5</v></c></row></sheetData>',
  });
  const ctx = await setup([
    (req) =>
      req.url === 'https://ok.example/a.xlsx'
        ? new Response(xlsx, { headers: { 'Content-Type': 'application/zip' } })
        : undefined,
  ]);
  const r = await view(ctx, 'https://ok.example/a.xlsx');
  assert.match(r.data.content, /--- Costs ---\n"Item, big",,4\.5/);
});

test('a Slack file goes out as an email attachment without passing through Claude', async () => {
  let sent = '';
  const ctx = await setup([
    slack,
    async (req) => {
      if (!req.url.startsWith('https://gmail.googleapis.com/')) return;
      assert.equal(
        req.url,
        'https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=multipart',
      );
      sent = await req.text();
      return json({ id: 'm1', threadId: 't1' });
    },
  ]);
  await account(ctx, 'slack', { access_token: 'xoxp' });
  await account(ctx, 'google', google);
  const email = {
    account: 'work',
    to: 'dana@x.com',
    subject: 'Plan',
    body: 'Here it is',
    files: [{ name: "Ana's plan.pdf", file: 'slack:slack-1:FPDF' }],
  };
  const tool = PROVIDERS[0]?.tools.find((t) => t.name === 'gmail_send');
  const { CallCtx } = await import('../src/providers/kit.ts');
  const a = (await repo.getAccount(ctx.env.db, 'google-1')) as repo.Account;
  const shown = await tool?.preview?.(
    new CallCtx(ctx.env, PROVIDERS[0] as (typeof PROVIDERS)[number], a),
    email,
  );
  assert.match(
    shown?.details ?? '',
    /File: Ana's plan\.pdf, from "plan\.pdf" in Slack, work \(application\/pdf, 4 bytes\)/,
  );
  assert.equal(sent, '');

  await repo.setMode(ctx.env.db, 'auto');
  assert.equal((await call(ctx, 'gmail_send', email)).data.note, 'Sent.');
  assert.match(sent, /Content-Type: message\/rfc822\r\n\r\nTo: dana@x\.com/);
  assert.match(
    sent,
    /Content-Type: multipart\/mixed; boundary="(mix[\w-]+)"\r\n\r\n--\1\r\nContent-Type: text\/plain/,
  );
  assert.match(sent, /attachment; filename\*=UTF-8''Ana%27s%20plan\.pdf\r\n[^\r]+\r\n\r\nJVBERg==\r\n--mix/);
});

test('an email attachment opens by its place in the email', async () => {
  const ctx = await setup([
    (req) => {
      const u = new URL(req.url);
      if (u.pathname.endsWith('/messages/m1/attachments/a-now'))
        return json({ data: Buffer.from(PNG).toString('base64url') });
      if (u.pathname.endsWith('/messages/m1'))
        return json({
          id: 'm1',
          payload: {
            parts: [
              { partId: '1', mimeType: 'image/png', filename: '', body: { attachmentId: 'a-now', size: 7 } },
            ],
          },
        });
    },
  ]);
  await account(ctx, 'google', google);
  const mail = await call(ctx, 'gmail_read_message', { account: 'work', message_id: 'm1' });
  const ref = mail.data.attachments[0].file;
  assert.equal(ref, 'google:google-1:gmail/m1/1');
  assert.equal((await view(ctx, ref)).content[0]?.type, 'image');
});

test('Drive hands out a Google Doc as a PDF, reads pictures, and takes uploads', async () => {
  let upload = '';
  const ctx = await setup([
    async (req) => {
      const u = new URL(req.url);
      if (u.pathname === '/drive/v3/files/doc')
        return json({ id: 'doc', name: 'Brief', mimeType: 'application/vnd.google-apps.document' });
      if (u.pathname === '/drive/v3/files/doc/export') {
        assert.equal(u.searchParams.get('mimeType'), 'application/pdf');
        return new Response('%PDF');
      }
      if (u.pathname === '/drive/v3/files/pic')
        return u.searchParams.get('alt')
          ? new Response(PNG, { headers: { 'Content-Type': 'image/png' } })
          : json({ id: 'pic', name: 'p.png', mimeType: 'image/png', size: '7' });
      if (u.pathname === '/upload/drive/v3/files') {
        upload = await req.text();
        return json({ id: 'new', name: 'Brief.pdf', mimeType: 'application/pdf' });
      }
    },
  ]);
  await account(ctx, 'google', google);
  assert.equal(
    (await call(ctx, 'drive_read_file', { account: 'work', file_id: 'pic' })).content[0]?.type,
    'image',
  );
  await repo.setMode(ctx.env.db, 'auto');
  const r = await call(ctx, 'drive_upload_file', {
    account: 'work',
    file: { name: 'Brief.pdf', file: 'google:google-1:drive/doc' },
  });
  assert.equal(r.data.file, 'google:google-1:drive/new');
  assert.match(upload, /\{"name":"Brief\.pdf"\}[\s\S]*Content-Type: application\/pdf\r\n\r\n%PDF\r\n--/);
});

const PAGE = '11111111111111111111111111111111';
const BLOCK = '22222222-2222-2222-2222-222222222222';
test('Notion pages list pictures and files; the token never goes to where they are stored', async () => {
  const steps: string[] = [];
  const ctx = await setup([
    async (req) => {
      const u = new URL(req.url);
      const hosted = { type: 'file', file: { url: 'https://s3.example/secure/shot.png?sig=1' } };
      if (u.host === 's3.example') {
        assert.equal(req.headers.get('authorization'), null);
        return new Response(PNG, { headers: { 'Content-Type': 'image/png' } });
      }
      if (u.pathname === `/v1/blocks/${BLOCK}`) return json({ id: BLOCK, type: 'image', image: hosted });
      if (u.pathname.endsWith('/children')) {
        if (req.method === 'PATCH') {
          steps.push(JSON.stringify(((await req.json()) as { children: unknown }).children));
          return json({ results: [{ id: BLOCK, type: 'image' }] });
        }
        return json({
          results: [{ id: BLOCK, type: 'image', image: { ...hosted, caption: [{ plain_text: 'A shot' }] } }],
          next_cursor: null,
        });
      }
      if (u.pathname.startsWith('/v1/pages/'))
        return json({
          object: 'page',
          id: 'page-1',
          properties: { 'Re/ceipt': { type: 'files', files: [{ name: 'r.png', ...hosted }] } },
        });
      if (u.pathname === '/v1/file_uploads') return json({ id: 'up1' });
      if (u.pathname === '/v1/file_uploads/up1/send') {
        const f = (await req.formData()).get('file') as File;
        steps.push(`${f.name} ${f.type} ${f.size}`);
        return json({ id: 'up1' });
      }
    },
  ]);
  await account(ctx, 'notion', { api_key: 'ntn' });
  const page = await call(ctx, 'notion_read_page', { account: 'work', page_id: PAGE });
  assert.ok(page.data.content.includes(`[image: A shot] (file: notion:notion-1:${BLOCK})`));
  assert.deepEqual(page.data.properties['Re/ceipt'], [
    { name: 'r.png', file: 'notion:notion-1:page-1/Re%2Fceipt/0' },
  ]);
  assert.equal((await view(ctx, `notion:notion-1:${BLOCK}`)).content[0]?.type, 'image');

  await repo.setMode(ctx.env.db, 'auto');
  const add = await call(ctx, 'notion_add_files', {
    account: 'work',
    page_id: PAGE,
    files: [{ name: 'again.png', file: `notion:notion-1:${BLOCK}` }],
  });
  assert.equal(add.data.files[0].file, `notion:notion-1:${BLOCK}`);
  assert.deepEqual(steps, [
    'again.png image/png 7',
    '[{"type":"image","image":{"type":"file_upload","file_upload":{"id":"up1"}}}]',
  ]);
});

test('Linear pictures are read with the key, and new ones are stored without it', async () => {
  let comment = '';
  const ctx = await setup([
    async (req) => {
      if (req.url === 'https://uploads.linear.app/a/shot') {
        assert.equal(req.headers.get('authorization'), 'lin');
        return new Response(PNG, { headers: { 'Content-Type': 'image/png' } });
      }
      if (req.url.startsWith('https://uploads.linear.app/')) return new Response('no', { status: 401 });
      if (req.url === 'https://store.example/put') {
        assert.equal(req.headers.get('authorization'), null);
        assert.equal(req.headers.get('x-goog-a'), '1');
        return new Response('');
      }
      const { query, variables } = (await req.json()) as {
        query: string;
        variables: { input: { body: string } };
      };
      if (query.includes('fileUpload'))
        return json({
          data: {
            fileUpload: {
              uploadFile: {
                uploadUrl: 'https://store.example/put',
                assetUrl: 'https://uploads.linear.app/n/1',
                headers: [{ key: 'x-goog-a', value: '1' }],
              },
            },
          },
        });
      if (query.includes('commentCreate')) {
        comment = variables.input.body;
        return json({ data: { commentCreate: { comment: { id: 'c', url: 'u' } } } });
      }
      return json({
        data: {
          issue: {
            id: 'i',
            identifier: 'ENG-1',
            title: 'T',
            description: '![](https://uploads.linear.app/a/shot)',
            labels: { nodes: [] },
            comments: { nodes: [] },
            attachments: { nodes: [] },
            team: { states: { nodes: [] } },
          },
        },
      });
    },
  ]);
  await account(ctx, 'linear', { api_key: 'lin' });
  const issue = await call(ctx, 'linear_get_issue', { account: 'work', issue: 'ENG-1' });
  assert.equal(issue.data.uploads[0].file, 'linear:linear-1:a/shot');
  const seen = await view(ctx, 'linear:linear-1:a/shot');
  assert.equal(seen.content[0]?.type, 'image');
  assert.match(seen.data.name, /linear-file\.png/);
  assert.match((await view(ctx, 'linear:linear-1:other')).text, /another workspace/);
  assert.equal(
    (await repo.getAccount(ctx.env.db, 'linear-1'))?.status,
    'active',
    'a refused file leaves the key alone',
  );

  await repo.setMode(ctx.env.db, 'auto');
  await call(ctx, 'linear_comment', {
    account: 'work',
    issue: 'ENG-1',
    body: 'Look',
    files: [{ name: 'a[1].png', url: 'https://uploads.linear.app/a/shot' }].map(() => ({
      name: 'a[1].png',
      file: 'linear:linear-1:a/shot',
    })),
  });
  assert.equal(comment, 'Look\n\n![a_1_.png](https://uploads.linear.app/n/1)');
});

test('an upload link takes one file once, and the file then opens and downloads by signed link only', async () => {
  const ctx = await setup();
  const link = (await call(ctx, 'upload_link', {})).data;
  const path = link.upload_url.replace(ctx.env.config.PUBLIC_URL, '');
  const bytes = new Uint8Array(3_000_000).map((_, i) => i % 251); // more than one stored piece
  const put = (p: string, name = 'data.bin') =>
    ctx.request(`${p}?name=${name}`, {
      method: 'PUT',
      body: bytes,
      headers: { 'Content-Length': String(bytes.length) },
    });

  assert.equal((await ctx.request(path)).status, 200);
  assert.equal(
    (await put(path.replace(/.$/, (c: string) => (c === 'A' ? 'B' : 'A')).replace('/upload/', '/upload/x')))
      .status,
    404,
  );
  assert.deepEqual(await (await put(path)).json(), { file: link.file, name: 'data.bin', size: bytes.length });
  assert.equal((await put(path)).status, 409);
  const [row] = await ctx.env.db.all<{ ciphertext: string }>('SELECT ciphertext FROM upload_parts');
  assert.ok(
    row && !row.ciphertext.startsWith(Buffer.from(bytes.slice(0, 30)).toString('base64')),
    'stored encrypted',
  );

  const seen = await view(ctx, link.file);
  const url = new URL(seen.data.download_url);
  const got = await ctx.request(url.pathname);
  assert.deepEqual(new Uint8Array(await got.arrayBuffer()), bytes);
  assert.match(got.headers.get('content-disposition') ?? '', /^attachment/);
  assert.equal((await ctx.request(url.pathname.replace(/\/\d{13}\//, '/9999999999999/'))).status, 404);

  await ctx.env.db.run('UPDATE uploads SET created_at = 1');
  assert.match((await view(ctx, link.file)).text, /over a day old/);
});

test('an upload that breaks halfway leaves nothing behind, and its link works again', async () => {
  const ctx = await setup();
  const id = 'up1';
  const u = { id, name: 'a.bin', type: 'application/octet-stream', bytes: new Uint8Array(3_000_000) };
  const { run } = ctx.env.db;
  let parts = 0;
  const db = {
    ...ctx.env.db,
    run: async (sql: string, ...p: (string | number | null)[]) => {
      if (sql.startsWith('INSERT INTO upload_parts') && ++parts === 2) throw new Error('down');
      return run(sql, ...p);
    },
  };
  await assert.rejects(repo.saveUpload(db, ctx.env.keys, u), /down/);
  assert.equal(await repo.getUpload(ctx.env.db, id), undefined);
  assert.equal(await repo.saveUpload(ctx.env.db, ctx.env.keys, u), true);
});

test('on Node a name that leads to a private address is refused', async () => {
  for (const h of [
    '127.0.0.1',
    '10.1.2.3',
    '169.254.169.254',
    '::1',
    '::ffff:127.0.0.1',
    'fd00::1',
    'localhost',
  ])
    assert.equal(await isPublicHost(h), false, h);
  for (const h of ['1.1.1.1', '2606:4700:4700::1111']) assert.equal(await isPublicHost(h), true, h);
  const ctx = await setup([() => new Response('secret')]);
  ctx.env.isPublicHost = async (h) => h !== 'inside.example';
  assert.match((await view(ctx, 'https://inside.example/x.txt')).text, /must be a public https address/);
  assert.equal(ctx.calls.length, 0);
});

test('a picture or PDF too large for a chat comes back as a link, even when its size was not given', async () => {
  const ctx = await setup([
    (req) =>
      new Response(new Uint8Array(6_000_000), {
        headers: { 'Content-Type': req.url.endsWith('pdf') ? 'application/pdf' : 'image/png' },
      }),
  ]);
  for (const f of ['a.pdf', 'a.png']) {
    const r = await view(ctx, `https://ok.example/${f}`);
    assert.equal(r.content.length, 1);
    assert.match(r.data.note, /Use the download link/);
  }
});

test('the Mac stores a chat picture with its key, and nobody else can', async () => {
  const ctx = await setup();
  const post = (token?: string) =>
    ctx.request('/agent/files?name=instagram-1.jpg', {
      method: 'POST',
      body: PNG,
      headers: {
        'Content-Type': 'image/jpeg',
        'Content-Length': String(PNG.length),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
  assert.equal((await post()).status, 401);
  const token = `sbd_${'c'.repeat(43)}`;
  await repo.saveDevice(ctx.env.db, await sha256(token), 'Mac');
  const { file } = (await (await post(token)).json()) as { file: string };
  assert.equal((await view(ctx, file)).content[0]?.type, 'image');
});

test('in chat mode Claude does the asking; a chat with an older tool list waits in Switchboard', async () => {
  let posts = 0;
  const ctx = await setup([
    (req) => {
      if (req.url.endsWith('/chat.postMessage')) posts++;
      if (req.url.includes('conversations.info'))
        return json({ ok: true, channel: { id: 'C1234567', name: 'x' } });
      if (req.url.startsWith('https://slack.com/'))
        return json({ ok: true, ts: '1.1', channels: [], channel: 'C1234567' });
    },
  ]);
  await account(ctx, 'slack', { access_token: 'xoxp' });
  type T = {
    name: string;
    title: string;
    _meta?: object;
    inputSchema: { required: string[] };
    annotations: { readOnlyHint: boolean };
  };
  const tool = async (name: string) => ((await listTools(ctx.env)) as T[]).find((t) => t.name === name);

  await repo.setMode(ctx.env.db, 'auto');
  assert.equal((await tool('slack_send_message'))?._meta, undefined);
  await repo.setMode(ctx.env.db, 'chat');
  const send = await tool('slack_send_message');
  assert.deepEqual(send?._meta, { 'anthropic/requiresUserInteraction': true });
  assert.equal(send?.title, 'Slack: send message');
  assert.ok(send?.inputSchema.required.includes('approval'));
  assert.equal((await tool('slack_read_channel'))?._meta, undefined);

  const args = { account: 'work', to: 'C1234567', text: 'hi' };
  assert.equal(
    (await call(ctx, 'slack_send_message', { ...args, approval: 'asked_in_chat' })).data.note?.slice(0, 5),
    'Sent.',
  );
  assert.equal(posts, 1);
  const old = callTool(ctx.env, 'slack_send_message', args);
  let [waiting] = await repo.pendingApprovals(ctx.env.db);
  while (!waiting) {
    await new Promise((r) => setTimeout(r, 20));
    [waiting] = await repo.pendingApprovals(ctx.env.db);
  }
  await repo.decideApproval(ctx.env.db, waiting.id, 'denied');
  await old;
  assert.equal(posts, 1);
});
