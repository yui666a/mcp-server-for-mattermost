import { createHash, randomBytes } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { Limiter } from '../../src/mattermost/limiter.ts';
import { LAG_MS } from '../../src/mcp/paging.ts';
import { intApp, mcpAuthorize, requireMm, mmDeauthorize, mmLoginCookie, withUsers, type Cred } from './helpers.ts';

const e = await requireMm();

const REDIRECT = 'http://127.0.0.1:8123/cb';
const TAG = `zq${randomBytes(6).toString('hex')}`;

type Result = { isError?: boolean; content: { type: string; text: string; data?: string; mimeType?: string }[] };

async function mmToken(user: Cred): Promise<string> {
  return /MMAUTHTOKEN=([^;]+)/.exec(await mmLoginCookie(user))![1];
}

async function mmApi<T>(token: string, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${e.mmUrl}/api/v4${path}`, {
    method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}

function png(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const td = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * 3 + 1) * height, 0x7f);
  for (let y = 0; y < height; y++) rows[y * (width * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

async function upload(token: string, channelId: string, filename: string, body: Buffer): Promise<string> {
  const res = await fetch(`${e.mmUrl}/api/v4/files?${new URLSearchParams({ channel_id: channelId, filename })}`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' }, body: new Uint8Array(body),
  });
  if (!res.ok) throw new Error(`upload ${filename} -> ${res.status} ${await res.text()}`);
  return ((await res.json()) as { file_infos: { id: string }[] }).file_infos[0].id;
}

const nextCursor = (r: Result) => /next_cursor: (\S+)/.exec(r.content[0].text)?.[1];
const postIds = (r: Result) => [...r.content[0].text.matchAll(/^--- post_id: ([a-z0-9]{26})/gm)].map((m) => m[1]);

describe('read tools against the local Mattermost', () => {
  let req: ReturnType<typeof request>;
  let limiter: Limiter;
  let browserUrl: string;
  const access: Record<'alice' | 'bob', string> = { alice: '', bob: '' };
  let aliceMm: string;
  let channel: { id: string; name: string };
  let root: string;
  let replies: string[];

  const call = async (who: 'alice' | 'bob', name: string, args: Record<string, unknown>): Promise<Result> => {
    const r = await req.post('/mcp')
      .set({ authorization: `Bearer ${access[who]}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' })
      .send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }));
    expect(r.status).toBe(200);
    return r.body.result;
  };

  beforeAll(async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const app = intApp();
    req = app.req;
    limiter = app.limiter;
    browserUrl = app.config.mmBrowserUrl;
    for (const who of ['alice', 'bob'] as const) {
      const mmCookie = await mmLoginCookie(e.users[who]);
      await mmDeauthorize(mmCookie, e.oauth.clientId);
      const { clientId, code, verifier } = await mcpAuthorize(req, app.config.resource, mmCookie, REDIRECT);
      const token = await req.post('/mcp/oauth/token').type('form').send({
        grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: REDIRECT, code_verifier: verifier, resource: app.config.resource,
      });
      expect(token.status).toBe(200);
      access[who] = token.body.access_token;
    }

    aliceMm = await mmToken(e.users.alice);
    channel = await mmApi(aliceMm, 'POST', '/channels', { team_id: e.teams.a.id, name: `t8-${TAG}`, display_name: `t8 ${TAG}`, type: 'O' });
    for (let i = 1; i <= 7; i++) await mmApi(aliceMm, 'POST', '/posts', { channel_id: channel.id, message: `${TAG} channel ${i}` });
    root = (await mmApi<{ id: string }>(aliceMm, 'POST', '/posts', { channel_id: channel.id, message: `${TAG} root` })).id;
    replies = [];
    for (let i = 1; i <= 5; i++) {
      replies.push((await mmApi<{ id: string }>(aliceMm, 'POST', '/posts', { channel_id: channel.id, root_id: root, message: `${TAG} reply ${i}` })).id);
    }
  });

  afterAll(async () => {
    try {
      await mmApi(e.adminToken, 'DELETE', `/channels/${channel.id}`);
    } finally {
      vi.restoreAllMocks();
    }
  });

  test('read_channel paginates without gaps or duplicates', async () => {
    const all = await mmApi<{ order: string[]; posts: Record<string, { create_at: number }> }>(aliceMm, 'GET', `/channels/${channel.id}/posts?per_page=200`);
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const r = await call('alice', 'read_channel', { channel: `team-a/${channel.name}`, limit: 4, ...(cursor ? { cursor } : {}) });
      expect(r.isError).toBeFalsy();
      expect(r.content[0].text).toContain(channel.id);
      expect(r.content[0].text).toContain(e.teams.a.id);
      seen.push(...postIds(r));
      cursor = nextCursor(r);
      if (pages++ === 0) await mmApi(aliceMm, 'POST', '/posts', { channel_id: channel.id, message: `${TAG} posted while paging` });
    } while (cursor);
    expect(pages).toBeGreaterThan(1);
    // Not comparing ids in order: Mattermost orders posts of the same millisecond differently from call to call.
    expect([...seen].sort()).toEqual([...all.order].sort());
    const at = seen.map((id) => all.posts[id].create_at);
    expect(at).toEqual([...at].sort((a, b) => b - a));
  });

  test('read_channel with since and until reads that range oldest first in JST, with replies and attachment-only posts', async () => {
    const ch = await mmApi<{ id: string }>(aliceMm, 'POST', '/channels', { team_id: e.teams.a.id, name: `range-${TAG}`, display_name: `range ${TAG}`, type: 'O' });
    try {
      // Only an admin's create_at is kept; Mattermost replaces anyone else's with the current time.
      const at = (h: number, m: number) => Date.UTC(2026, 9, 1, h - 9, m);
      const post = async (h: number, m: number, o: Record<string, unknown> = {}) =>
        (await mmApi<{ id: string }>(e.adminToken, 'POST', '/posts', { channel_id: ch.id, message: `${TAG} ${h}:${m}`, create_at: at(h, m), ...o })).id;
      const before = await post(10, 0);
      const start = await post(11, 0);
      const attachment = await post(11, 15, { message: '', props: { attachments: [{ text: `${TAG} attachment only` }] } });
      const reply = await post(11, 30, { root_id: start });
      await post(12, 0);
      await mmApi(aliceMm, 'POST', '/posts', { channel_id: ch.id, message: `${TAG} now` });
      const r = await call('alice', 'read_channel', { channel: ch.id, since: '2026-10-01T11:00', until: '2026-10-01T12:00' });
      expect(r.isError, r.content[0].text).toBeFalsy();
      expect(postIds(r)).toEqual([start, attachment, reply]);
      expect(r.content[0].text).toContain('attachment only');
      expect(postIds(r)).not.toContain(before);
    } finally {
      await mmApi(e.adminToken, 'DELETE', `/channels/${ch.id}`);
    }
  });

  test('read_thread returns parent only on first page, ascending', async () => {
    const pages: string[][] = [];
    let cursor: string | undefined;
    do {
      const r = await call('alice', 'read_thread', { post_id: replies[2], limit: 2, ...(cursor ? { cursor } : {}) });
      expect(r.isError).toBeFalsy();
      expect(r.content[0].text).toContain(channel.id);
      pages.push(postIds(r));
      cursor = nextCursor(r);
    } while (cursor);
    expect(pages).toEqual([[root, replies[0], replies[1]], [replies[2], replies[3]], [replies[4]]]);
  });

  test('private channel of alice is invisible to bob', async () => {
    const priv = e.teams.a.privateChannelId!;
    expect((await call('alice', 'read_channel', { channel: priv })).isError).toBeFalsy();
    for (const channelSpec of [priv, 'team-a/alice-private', 'alice-private']) {
      const r = await call('bob', 'read_channel', { channel: channelSpec });
      expect(r.isError, channelSpec).toBe(true);
    }
    const found = await call('bob', 'search_channels', { query: 'alice-private' });
    expect(found.isError).toBeFalsy();
    expect(found.content[0].text).not.toContain(priv);
    const own = await call('alice', 'search_channels', { query: 'alice-private' });
    expect(own.content[0].text).toContain(priv);
  });

  test('search_posts spans both teams', async () => {
    const term = `${TAG}x`;
    for (const t of [e.teams.a, e.teams.b]) await mmApi(aliceMm, 'POST', '/posts', { channel_id: t.dupChannelId, message: `${term} in ${t.name}` });
    const r = await call('alice', 'search_posts', { terms: term });
    expect(r.isError).toBeFalsy();
    for (const t of [e.teams.a, e.teams.b]) {
      expect(r.content[0].text).toContain(t.dupChannelId);
      expect(r.content[0].text).toContain(`${t.name}/pl/`);
    }

    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const p = await call('alice', 'search_posts', { terms: TAG, limit: 5, ...(cursor ? { cursor } : {}) });
      ids.push(...postIds(p));
      cursor = nextCursor(p);
    } while (cursor);
    const all = await mmApi<{ order: string[] }>(aliceMm, 'POST', '/posts/search', { terms: TAG, page: 0, per_page: 100 });
    expect(ids).toEqual(all.order);
  });

  test('search_posts finds posts by in:<channel name>, in every team that has the name', async () => {
    const own = await call('alice', 'search_posts', { terms: `${TAG} in:${channel.name}` });
    expect(own.isError).toBeFalsy();
    expect(postIds(own)).toContain(root);

    const term = `${TAG}dup`;
    const posted: string[] = [];
    for (const t of [e.teams.a, e.teams.b]) posted.push((await mmApi<{ id: string }>(aliceMm, 'POST', '/posts', { channel_id: t.dupChannelId, message: term })).id);
    const r = await call('alice', 'search_posts', { terms: `${term} in:general-dup` });
    expect(r.isError).toBeFalsy();
    expect(postIds(r)).toEqual(expect.arrayContaining(posted));
    const note = r.content[0].text.split('\n').find((l) => l.includes('is in several teams'));
    expect(note).toContain('team-a');
    expect(note).toContain('team-b');
  });

  test('search_posts does not create a DM for in:@user or -in:@user', () => withUsers(async (made) => {
    const dmMissing = async (other: string) => {
      const name = [e.users.alice.id, other].sort().join('__');
      const res = await fetch(`${e.mmUrl}/api/v4/teams/${e.teams.a.id}/channels/name/${name}`, { headers: { authorization: `Bearer ${aliceMm}` } });
      return res.status === 404;
    };
    const stranger = async (suffix: string) => {
      const name = `g${suffix}${TAG}`;
      const u = await mmApi<{ id: string }>(e.adminToken, 'POST', '/users', { username: name, email: `${name}@example.com`, password: 'Passw0rd!dev123' });
      made.push(u.id);
      await mmApi(e.adminToken, 'POST', `/teams/${e.teams.a.id}/members`, { team_id: e.teams.a.id, user_id: u.id });
      return { id: u.id, name };
    };

    const one = await stranger('in');
    const r = await call('alice', 'search_posts', { terms: `${TAG} in:@${one.name}` });
    expect(await dmMissing(one.id)).toBe(true);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain(`There is no DM with @${one.name} yet`);

    const two = await stranger('ex');
    const x = await call('alice', 'search_posts', { terms: `${TAG} -in:@${two.name}` });
    expect(await dmMissing(two.id)).toBe(true);
    expect(x.isError).toBeFalsy();
  }));

  test('search_posts narrows to, or excludes, an existing DM given as in:@user', async () => {
    const dm = await mmApi<{ id: string }>(aliceMm, 'POST', '/channels/direct', [e.users.alice.id, e.users.bob.id]);
    const term = `${TAG}dm`;
    const id = (await mmApi<{ id: string }>(aliceMm, 'POST', '/posts', { channel_id: dm.id, message: term })).id;
    expect(postIds(await call('alice', 'search_posts', { terms: `${term} in:@${e.users.bob.username}` }))).toContain(id);
    const r = await call('alice', 'search_posts', { terms: `${term} -in:@${e.users.bob.username}` });
    expect(r.isError).toBeFalsy();
    expect(postIds(r)).not.toContain(id);
  });

  test('search_posts narrows to, or excludes, an existing group DM given as in:@a,b, and does not create a missing one', () => withUsers(async (made) => {
    const user = async (suffix: string) => {
      const name = `g${suffix}${TAG}`;
      const u = await mmApi<{ id: string }>(e.adminToken, 'POST', '/users', { username: name, email: `${name}@example.com`, password: 'Passw0rd!dev123' });
      made.push(u.id);
      await mmApi(e.adminToken, 'POST', `/teams/${e.teams.a.id}/members`, { team_id: e.teams.a.id, user_id: u.id });
      return { id: u.id, name };
    };
    const third = await user('gm');
    const gm = await mmApi<{ id: string }>(aliceMm, 'POST', '/channels/group', [e.users.alice.id, e.users.bob.id, third.id]);
    const term = `${TAG}gm`;
    const id = (await mmApi<{ id: string }>(aliceMm, 'POST', '/posts', { channel_id: gm.id, message: term })).id;
    // Written without alice and in another order and case: the spec is normalised as a channel spec is.
    expect(postIds(await call('alice', 'search_posts', { terms: `${term} in:@${third.name},@${e.users.bob.username.toUpperCase()}` }))).toContain(id);
    const x = await call('alice', 'search_posts', { terms: `${term} -in:@${e.users.bob.username},${third.name}` });
    expect(x.isError).toBeFalsy();
    expect(postIds(x)).not.toContain(id);

    const fourth = await user('nogm');
    const r = await call('alice', 'search_posts', { terms: `${term} in:@${e.users.bob.username},${fourth.name}` });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('There is no group DM with');
    const name = createHash('sha1').update([e.users.alice.id, e.users.bob.id, fourth.id].sort().join('')).digest('hex');
    const res = await fetch(`${e.mmUrl}/api/v4/teams/${e.teams.a.id}/channels/name/${name}`, { headers: { authorization: `Bearer ${aliceMm}` } });
    expect(res.status).toBe(404);
  }));

  test('search_posts interprets on: dates in JST', async () => {
    const term = `${TAG}tz`;
    await mmApi(e.adminToken, 'POST', '/posts', { channel_id: e.teams.a.dupChannelId, message: term, create_at: Date.UTC(2026, 9, 14, 20, 0, 0) });
    expect(postIds(await call('alice', 'search_posts', { terms: `${term} on:2026-10-15` }))).toHaveLength(1);
    expect(postIds(await call('alice', 'search_posts', { terms: `${term} on:2026-10-14` }))).toHaveLength(0);
  });

  test('get_post reads a post alice can see, both from its permalink and from its post_id', async () => {
    const id = (await mmApi<{ id: string }>(aliceMm, 'POST', '/posts', { channel_id: channel.id, message: `${TAG} get_post` })).id;
    for (const post of [`${browserUrl}/${e.teams.a.name}/pl/${id}`, id]) {
      const r = await call('alice', 'get_post', { post });
      expect(r.isError, post).toBeFalsy();
      expect(postIds(r)).toEqual([id]);
      expect(r.content[0].text).toContain(`${TAG} get_post`);
      expect(r.content[0].text).toContain(channel.id);
      expect(r.content[0].text).toContain(e.teams.a.id);
    }
  });

  test('get_post refuses a post in a private channel the caller has not joined', async () => {
    const id = (await mmApi<{ id: string }>(aliceMm, 'POST', '/posts', { channel_id: e.teams.a.privateChannelId!, message: `${TAG} private` })).id;
    const r = await call('bob', 'get_post', { post: id });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toBe('You do not have permission to view this post (for example, in a private channel you have not joined). If you believe you have joined the channel, this may be a temporary Mattermost failure. Wait a moment and retry. If it persists, you may have been removed from the channel, or the read permission may have been removed in the server\'s permission settings; ask an administrator to check.');
  });

  test('get_post reports a deleted post as not found', async () => {
    const id = (await mmApi<{ id: string }>(aliceMm, 'POST', '/posts', { channel_id: channel.id, message: `${TAG} deleted` })).id;
    await mmApi(aliceMm, 'DELETE', `/posts/${id}`);
    const r = await call('alice', 'get_post', { post: id });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toBe('The post was not found (it was deleted, or it does not exist).');
  });

  test('get_post on a reply gives the parent post_id', async () => {
    const r = await call('alice', 'get_post', { post: replies[1] });
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toContain(`Root post_id: ${root}`);
    expect(r.content[0].text).toContain('read_thread');
  });

  test('get_post on a root post with replies points to read_thread', async () => {
    const r = await call('alice', 'get_post', { post: root });
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toContain(`Replies: ${replies.length}`);
    expect(r.content[0].text).toContain(`Pass post_id: ${root} to read_thread`);
  });

  test('list_my_teams lists the teams alice belongs to', async () => {
    const r = await call('alice', 'list_my_teams', {});
    expect(r.isError).toBeFalsy();
    for (const t of [e.teams.a, e.teams.b]) expect(r.content[0].text).toContain(`- ${t.name} (team_id: ${t.id}), display name: ${t.name}`);
  });

  describe('list_my_channels', () => {
    const ids = (r: Result) => [...r.content[0].text.matchAll(/channel_id: ([a-z0-9]{26})/g)].map((m) => m[1]);
    const lineOf = (text: string, id: string) => text.split('\n').find((l) => l.includes(`channel_id: ${id}`));
    const listAll = async (args: Record<string, unknown>) => {
      let text = '';
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const r = await call('alice', 'list_my_channels', { ...args, ...(cursor ? { cursor } : {}) });
        expect(r.isError).toBeFalsy();
        expect(r.content[0].text).not.toContain('Start again from the first page');
        text += `${r.content[0].text}\n`;
        seen.push(...ids(r));
        cursor = nextCursor(r);
        pages++;
      } while (cursor);
      return { text, seen, pages };
    };
    const created: string[] = [];
    let pub: { id: string };
    let priv: { id: string };
    let dm: { id: string };
    let gm: { id: string };
    let archived: { id: string };

    beforeAll(async () => {
      const admin = await mmApi<{ id: string }>(e.adminToken, 'GET', '/users/me');
      const mk = async (name: string, type: 'O' | 'P') => {
        const c = await mmApi<{ id: string }>(aliceMm, 'POST', '/channels', { team_id: e.teams.a.id, name: `${name}-${TAG}`, display_name: `${name} ${TAG}`, type });
        created.push(c.id);
        return c;
      };
      pub = await mk('t7-pub', 'O');
      priv = await mk('t7-priv', 'P');
      archived = await mk('t7-arch', 'O');
      await mmApi(e.adminToken, 'DELETE', `/channels/${archived.id}`);
      dm = await mmApi(aliceMm, 'POST', '/channels/direct', [e.users.alice.id, e.users.bob.id]);
      gm = await mmApi(aliceMm, 'POST', '/channels/group', [e.users.alice.id, e.users.bob.id, admin.id]);
      await mmApi(aliceMm, 'POST', '/posts', { channel_id: pub.id, message: `${TAG} list_my_channels` });
    });

    afterAll(async () => {
      for (const id of created.filter((x) => x !== archived.id)) await mmApi(e.adminToken, 'DELETE', `/channels/${id}`);
    });

    test('lists alice\'s public, private, DM and group DM channels, but not an archived one', async () => {
      const { text } = await listAll({ limit: 200 });
      expect(lineOf(text, pub.id)?.replace(/last post: [^,]+,/, 'last post: *,')).toBe(`- ${e.teams.a.name}/t7-pub-${TAG} (channel_id: ${pub.id}, team_id: ${e.teams.a.id}, type: public, last post: *, display name: t7-pub ${TAG})`);
      expect(lineOf(text, priv.id)).toContain('type: private');
      expect(lineOf(text, dm.id)?.replace(/last post: [^,]+,/, 'last post: *,')).toBe(`- @${e.users.bob.username} (channel_id: ${dm.id}, type: DM, last post: *, display name: @${e.users.bob.username})`);
      expect(lineOf(text, gm.id)).toContain('type: group DM');
      expect(text).not.toContain(archived.id);
    });

    test('filters by types', async () => {
      const { text, seen } = await listAll({ types: ['dm', 'group_dm'], limit: 200 });
      expect(seen).toContain(dm.id);
      expect(seen).toContain(gm.id);
      expect(seen).not.toContain(pub.id);
      expect(seen).not.toContain(priv.id);
      expect(text).not.toMatch(/type: (public|private),/);
    });

    test('paging to the end yields exactly the channels of GET /users/me/channels', async () => {
      const all = await mmApi<{ id: string; last_post_at: number }[]>(aliceMm, 'GET', '/users/me/channels');
      // Without the wait, channels this file just posted to fall inside the lag window and are re-reported as updated on every page.
      await new Promise((r) => setTimeout(r, Math.max(0, Math.max(...all.map((c) => c.last_post_at)) + LAG_MS + 1000 - Date.now())));
      const { seen, pages } = await listAll({ limit: Math.min(200, Math.ceil(all.length / 2)) });
      expect(pages).toBeGreaterThan(1);
      expect(new Set(seen)).toEqual(new Set(all.map((c) => c.id)));
    });
  });

  describe('get_channel', () => {
    let ch: { id: string; name: string };
    let pins: string[];

    beforeAll(async () => {
      ch = await mmApi(aliceMm, 'POST', '/channels', {
        team_id: e.teams.a.id, name: `t9-${TAG}`, display_name: `t9 ${TAG}`, type: 'O', purpose: `${TAG} purpose`, header: `${TAG} header`,
      });
      pins = [];
      for (let i = 1; i <= 3; i++) {
        const p = await mmApi<{ id: string }>(aliceMm, 'POST', '/posts', { channel_id: ch.id, message: `${TAG} pinned ${i}` });
        await mmApi(aliceMm, 'POST', `/posts/${p.id}/pin`);
        pins.unshift(p.id);
      }
    });

    afterAll(async () => {
      await mmApi(e.adminToken, 'DELETE', `/channels/${ch.id}`);
    });

    test('for a channel alice is in, shows the purpose, header, member count and pinned posts', async () => {
      const r = await call('alice', 'get_channel', { channel: `${e.teams.a.name}/${ch.name}` });
      expect(r.isError).toBeFalsy();
      const t = r.content[0].text;
      expect(t).toContain(`channel_id: ${ch.id}`);
      expect(t).toContain(`team_id: ${e.teams.a.id}`);
      expect(t).toContain('Type: public');
      expect(t).toContain(`Purpose: ${TAG} purpose`);
      expect(t).toContain(`Header: ${TAG} header`);
      expect(t).toContain('Member count: 1');
      expect(t).toContain('Pinned posts: 3');
      expect(postIds(r)).toEqual(pins);
    });

    test('for a public channel bob has not joined, says the member count is unavailable', async () => {
      const r = await call('bob', 'get_channel', { channel: ch.id });
      expect(r.isError).toBeFalsy();
      expect(r.content[0].text).toContain('Member count: unavailable (you have not joined, a temporary failure, or a permission setting)');
      expect(r.content[0].text).toContain(`Purpose: ${TAG} purpose`);
      expect(postIds(r)).toEqual(pins);
    });

    test('for the id of a private channel bob has not joined, says he has no permission', async () => {
      const r = await call('bob', 'get_channel', { channel: e.teams.a.privateChannelId! });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toBe('You do not have permission to view this channel (for example, a private channel you have not joined). If you believe you have joined the channel, this may be a temporary Mattermost failure. Wait a moment and retry. If it persists, you may have been removed from the channel, or the read permission may have been removed in the server\'s permission settings; ask an administrator to check.');
    });

    test('pages through 3 pinned posts with pinned_limit 2', async () => {
      const first = await call('alice', 'get_channel', { channel: ch.id, pinned_limit: 2 });
      expect(postIds(first)).toEqual(pins.slice(0, 2));
      const second = await call('alice', 'get_channel', { channel: ch.id, cursor: nextCursor(first) });
      expect(second.isError).toBeFalsy();
      expect(postIds(second)).toEqual(pins.slice(2));
      expect(nextCursor(second)).toBeUndefined();
    });
  });

  describe('get_user with time zone and presence', () => {
    type Status = { status: string; dnd_end_time: number };
    let bobMm: string;
    let original: { timezone: Record<string, string>; status: Status };

    beforeAll(async () => {
      bobMm = await mmToken(e.users.bob);
      original = {
        timezone: (await mmApi<{ timezone: Record<string, string> }>(bobMm, 'GET', '/users/me')).timezone,
        status: await mmApi<Status>(bobMm, 'GET', `/users/${e.users.bob.id}/status`),
      };
    });

    afterAll(async () => {
      await mmApi(bobMm, 'PUT', `/users/${e.users.bob.id}/patch`, { timezone: original.timezone });
      await mmApi(bobMm, 'PUT', `/users/${e.users.bob.id}/status`, { user_id: e.users.bob.id, status: original.status.status === 'dnd' ? 'online' : original.status.status });
    });

    test('shows the manual time zone bob set and the local time there to alice', async () => {
      await mmApi(bobMm, 'PUT', `/users/${e.users.bob.id}/patch`, {
        timezone: { useAutomaticTimezone: 'false', automaticTimezone: 'Asia/Tokyo', manualTimezone: 'Asia/Kolkata' },
      });
      const r = await call('alice', 'get_user', { user: '@bob' });
      expect(r.isError).toBeFalsy();
      expect(r.content[0].text).toContain('Time zone: Asia/Kolkata (manual)');
      expect(r.content[0].text).toMatch(/Local time: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+05:30/);
    });

    test('shows do-not-disturb and its end time when bob turns it on', async () => {
      const end = Math.floor(Date.now() / 1000) + 3600;
      await mmApi(bobMm, 'PUT', `/users/${e.users.bob.id}/status`, { user_id: e.users.bob.id, status: 'dnd', dnd_end_time: end });
      const r = await call('alice', 'get_user', { user: '@bob' });
      expect(r.isError).toBeFalsy();
      const minute = new Date(Math.floor(end / 60) * 60_000).toISOString().slice(0, 19);
      expect(r.content[0].text).toContain(`Presence: do not disturb (until: ${minute}Z | `);
    });
  });

  describe('attachments and get_file', () => {
    test('read_channel lists a PNG attached to a post, and get_file returns its preview as a PNG image', async () => {
      const fileId = await upload(aliceMm, channel.id, `${TAG}.png`, png(40, 30));
      await mmApi(aliceMm, 'POST', '/posts', { channel_id: channel.id, message: `${TAG} with png`, file_ids: [fileId] });
      const list = await call('bob', 'read_channel', { channel: channel.id, limit: 1 });
      expect(list.isError).toBeFalsy();
      const line = list.content[0].text.split('\n').find((l) => l.includes(fileId));
      expect(line).toContain(`${TAG}.png`);
      expect(line).toContain('image/png');
      expect(line).toContain('40x30');

      const r = await call('bob', 'get_file', { file_id: fileId });
      expect(r.isError).toBeFalsy();
      const img = r.content.find((c) => c.type === 'image');
      expect(img?.mimeType).toBe('image/png');
      expect(Buffer.from(img!.data!, 'base64').subarray(0, 8)).toEqual(png(1, 1).subarray(0, 8));
      expect(r.content.find((c) => c.type === 'text')?.text).toContain(`${TAG}.png`);
    });

    test('get_file returns only the information of a PDF', async () => {
      const fileId = await upload(aliceMm, channel.id, `${TAG}.pdf`, Buffer.from('%PDF-1.4\n%%EOF\n'));
      await mmApi(aliceMm, 'POST', '/posts', { channel_id: channel.id, message: `${TAG} with pdf`, file_ids: [fileId] });
      const r = await call('bob', 'get_file', { file_id: fileId });
      expect(r.isError).toBeFalsy();
      expect(r.content.map((c) => c.type)).toEqual(['text']);
      expect(r.content[0].text).toContain(`${TAG}.pdf`);
      expect(r.content[0].text).toContain('application/pdf');
    });

    test('get_file returns the content of a UTF-8 Markdown file as text', async () => {
      const md = `# ${TAG}\n\n在庫の棚卸しは月末に行う。\n`;
      const fileId = await upload(aliceMm, channel.id, `${TAG}.md`, Buffer.from(md));
      await mmApi(aliceMm, 'POST', '/posts', { channel_id: channel.id, message: `${TAG} with md`, file_ids: [fileId] });
      const r = await call('bob', 'get_file', { file_id: fileId });
      expect(r.isError).toBeFalsy();
      expect(r.content.map((c) => c.type)).toEqual(['text', 'text']);
      expect(r.content[0].text).toContain(`${TAG}.md`);
      expect(r.content[0].text).toContain('Encoding: UTF-8');
      expect(r.content[1].text).toBe(md);
    });

    test('get_file reads a Shift_JIS CSV, which Mattermost labels utf-8', async () => {
      const sjis = Buffer.from([0x95, 0x69, 0x96, 0xbc, 0x2c, 0x90, 0x94, 0x0a, 0x82, 0xe8, 0x82, 0xf1, 0x82, 0xb2, 0x2c, 0x33, 0x0a]);
      const fileId = await upload(aliceMm, channel.id, `${TAG}.csv`, sjis);
      await mmApi(aliceMm, 'POST', '/posts', { channel_id: channel.id, message: `${TAG} with csv`, file_ids: [fileId] });
      const r = await call('bob', 'get_file', { file_id: fileId });
      expect(r.isError).toBeFalsy();
      expect(r.content[0].text).toContain('charset=utf-8');
      expect(r.content[0].text).toContain('Encoding: Shift_JIS');
      expect(r.content[1].text).toBe('品名,数\nりんご,3\n');
    });

    test('get_file cuts a large text file to its first 10,000 characters and says so', async () => {
      const fileId = await upload(aliceMm, channel.id, `${TAG}-big.log`, Buffer.alloc(100_000, 'x'));
      await mmApi(aliceMm, 'POST', '/posts', { channel_id: channel.id, message: `${TAG} with log`, file_ids: [fileId] });
      const r = await call('bob', 'get_file', { file_id: fileId });
      expect(r.isError).toBeFalsy();
      expect(r.content[1].text).toBe('x'.repeat(10_000));
      expect(r.content[0].text).toContain('Only the first 10000 characters were returned (the whole file is 100000 bytes)');
    });

    test('get_file refuses a file in a private channel the caller has not joined', async () => {
      const priv = e.teams.a.privateChannelId!;
      const fileId = await upload(aliceMm, priv, `${TAG}-private.png`, png(4, 4));
      await mmApi(aliceMm, 'POST', '/posts', { channel_id: priv, message: `${TAG} private png`, file_ids: [fileId] });
      const r = await call('bob', 'get_file', { file_id: fileId });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toBe('You do not have permission to view this file (for example, a file in a private channel you have not joined). If you believe you have joined the channel, this may be a temporary Mattermost failure. Wait a moment and retry. If it persists, you may have been removed from the channel, or the read permission may have been removed in the server\'s permission settings; ask an administrator to check.');
    });
  });

  test('list_saved_posts lists alice\'s saved posts newest first, and drops one she unsaves', async () => {
    const mine: string[] = [];
    for (let i = 1; i <= 3; i++) {
      mine.push((await mmApi<{ id: string }>(aliceMm, 'POST', '/posts', { channel_id: channel.id, message: `${TAG} saved ${i}` })).id);
      // Not posting back to back: posts in the same millisecond would be ordered by id, not by the order written.
      await new Promise((r) => setTimeout(r, 5));
    }
    const flag = (ids: string[]) => ids.map((name) => ({ user_id: e.users.alice.id, category: 'flagged_post', name, value: 'true' }));
    await mmApi(aliceMm, 'PUT', `/users/${e.users.alice.id}/preferences`, flag(mine));
    const listed = async (want: string[]) => {
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const r = await call('alice', 'list_saved_posts', { limit: 2, ...(cursor ? { cursor } : {}) });
        expect(r.isError).toBeFalsy();
        seen.push(...postIds(r));
        cursor = nextCursor(r);
      } while (cursor && !want.every((id) => seen.includes(id)));
      return seen;
    };
    try {
      const seen = await listed(mine);
      expect(seen.filter((id) => mine.includes(id))).toEqual([...mine].reverse());
      expect(new Set(seen).size).toBe(seen.length);
      await mmApi(aliceMm, 'POST', `/users/${e.users.alice.id}/preferences/delete`, flag([mine[1]]));
      expect((await listed([mine[2], mine[0]])).filter((id) => mine.includes(id))).toEqual([mine[2], mine[0]]);
    } finally {
      await mmApi(aliceMm, 'POST', `/users/${e.users.alice.id}/preferences/delete`, flag(mine));
    }
  });

  describe('search_files', () => {
    const files: Record<string, string> = {};
    const fileIds = (r: Result) => [...r.content[0].text.matchAll(/file_id: ([a-z0-9]{26})/g)].map((m) => m[1]);
    const attach = async (channelId: string, names: string[]) => {
      const ids = [];
      for (const n of names) ids.push(files[n] = await upload(aliceMm, channelId, n, Buffer.from(`${TAG} ${n}`)));
      return (await mmApi<{ id: string }>(aliceMm, 'POST', '/posts', { channel_id: channelId, message: `${TAG} files`, file_ids: ids })).id;
    };
    let post: string;

    beforeAll(async () => {
      post = await attach(channel.id, [`${TAG}f-report.pdf`, `${TAG}f-note.txt`]);
      await attach(e.teams.a.dupChannelId, [`${TAG}g-a.txt`]);
      await attach(e.teams.b.dupChannelId, [`${TAG}g-b.txt`]);
      await attach(e.teams.a.privateChannelId!, [`${TAG}f-private.txt`]);
    });

    test('finds files by name with a prefix, with file_id, post_id and permalink, and narrows with ext:', async () => {
      const r = await call('alice', 'search_files', { terms: `${TAG}f*` });
      expect(r.isError).toBeFalsy();
      expect(fileIds(r)).toEqual(expect.arrayContaining([files[`${TAG}f-report.pdf`], files[`${TAG}f-note.txt`]]));
      expect(r.content[0].text).toContain(`post_id: ${post}`);
      expect(r.content[0].text).toContain(`${browserUrl}/team-a/pl/${post}`);
      const pdf = await call('alice', 'search_files', { terms: `${TAG}f* ext:pdf` });
      expect(fileIds(pdf)).toContain(files[`${TAG}f-report.pdf`]);
      expect(fileIds(pdf)).not.toContain(files[`${TAG}f-note.txt`]);
    });

    test('in: takes a team channel name, which the all-teams search alone would not match', async () => {
      const r = await call('alice', 'search_files', { terms: `${TAG}f* in:${channel.name}` });
      expect(fileIds(r)).toEqual(expect.arrayContaining([files[`${TAG}f-report.pdf`], files[`${TAG}f-note.txt`]]));
      expect(fileIds(r)).not.toContain(files[`${TAG}f-private.txt`]);
    });

    test('in: with a name in both teams searches both and says so', async () => {
      const r = await call('alice', 'search_files', { terms: `${TAG}g* in:general-dup` });
      expect(fileIds(r)).toEqual(expect.arrayContaining([files[`${TAG}g-a.txt`], files[`${TAG}g-b.txt`]]));
      expect(r.content[0].text).toContain('in:general-dup is in several teams, so all of them were searched');
    });

    test('a search for "*" alone answers an empty result, which search_files asks before reporting an in: error', async () => {
      const r = await mmApi<{ order: string[] }>(aliceMm, 'POST', '/files/search', { terms: '*', is_or_search: false, include_deleted_channels: false, time_zone_offset: 32400, page: 0, per_page: 1 });
      expect(r.order).toEqual([]);
    });

    test('in:@user does not create a DM: it fails without one, and -in:@user drops the condition', () => withUsers(async (made) => {
      const name = `${TAG}dm`;
      const u = await mmApi<{ id: string }>(e.adminToken, 'POST', '/users', { username: name, email: `${name}@example.com`, password: 'Passw0rd!dev123' });
      made.push(u.id);
      const fail = await call('alice', 'search_files', { terms: `${TAG}f* in:@${name}` });
      expect(fail.isError).toBe(true);
      expect(fail.content[0].text).toBe(`There is no DM with @${name} yet.`);
      const r = await call('alice', 'search_files', { terms: `${TAG}f* -in:@${name}` });
      expect(fileIds(r)).toContain(files[`${TAG}f-report.pdf`]);
      const dm = [e.users.alice.id, u.id].sort().join('__');
      const res = await fetch(`${e.mmUrl}/api/v4/teams/${e.teams.a.id}/channels/name/${dm}`, { headers: { authorization: `Bearer ${aliceMm}` } });
      expect(res.status).toBe(404);
    }));

    test('does not show bob a file in a private channel he has not joined, but does in a channel he is in', async () => {
      const r = await call('bob', 'search_files', { terms: `${TAG}f*` });
      expect(fileIds(r)).not.toContain(files[`${TAG}f-private.txt`]);
      expect(fileIds(await call('bob', 'search_files', { terms: `${TAG}g*` }))).toContain(files[`${TAG}g-a.txt`]);
      expect(fileIds(await call('alice', 'search_files', { terms: `${TAG}f*` }))).toContain(files[`${TAG}f-private.txt`]);
    });
  });

  test('list_channel_members refuses bob before he joins, then lists alice and bob by username, one per page', async () => {
    const ch = await mmApi<{ id: string; name: string }>(aliceMm, 'POST', '/channels', { team_id: e.teams.a.id, name: `m-${TAG}`, display_name: `m ${TAG}`, type: 'O' });
    try {
      const refused = await call('bob', 'list_channel_members', { channel: ch.id });
      expect(refused.isError).toBe(true);
      expect(refused.content[0].text).toBe('You do not have permission to view this channel\'s members. Members of a channel you have not joined cannot be seen, even for a public channel. If you believe you have joined the channel, this may be a temporary Mattermost failure. Wait a moment and retry. If it persists, you may have been removed from the channel, or the read permission may have been removed in the server\'s permission settings; ask an administrator to check.');
      await mmApi(aliceMm, 'POST', `/channels/${ch.id}/members`, { user_id: e.users.bob.id });
      const members = (r: Result) => [...r.content[0].text.matchAll(/^- @(\S+?) \(/gm)].map((m) => m[1]);
      const pages: string[][] = [];
      let cursor: string | undefined;
      let last: Result;
      do {
        last = await call('alice', 'list_channel_members', { channel: `team-a/${ch.name}`, limit: 1, ...(cursor ? { cursor } : {}) });
        expect(last.isError).toBeFalsy();
        if (!cursor) expect(last.content[0].text).toContain('Member count: 2');
        pages.push(members(last));
        cursor = nextCursor(last);
      } while (cursor);
      expect(pages).toEqual([[e.users.alice.username], [e.users.bob.username], []]);
      expect(last.content[0].text).not.toContain('No members');
      expect(last.content[0].text).toContain('(No more results)');
    } finally {
      await mmApi(e.adminToken, 'DELETE', `/channels/${ch.id}`);
    }
  });

  describe('message attachments, reactions, edits and system messages', () => {
    let ch: { id: string };
    let bot: string;
    let reply: string;

    beforeAll(async () => {
      ch = await mmApi(aliceMm, 'POST', '/channels', { team_id: e.teams.a.id, name: `t8-fmt-${TAG}`, display_name: `t8 fmt ${TAG}`, type: 'O' });
      await mmApi(aliceMm, 'POST', `/channels/${ch.id}/members`, { user_id: e.users.bob.id });
      const bobMm = await mmToken(e.users.bob);
      bot = (await mmApi<{ id: string }>(aliceMm, 'POST', '/posts', {
        channel_id: ch.id, message: '',
        props: { attachments: [{ fallback: 'fb', pretext: `${TAG} pre`, title: 'Build failed', title_link: 'https://ci.example/1', text: 'line 1\nline 2', fields: [{ title: 'Branch', value: 'main', short: true }], actions: [{ id: 'retry', name: 'Retry', integration: { url: 'https://ci.example/hook' } }] }] },
      })).id;
      reply = (await mmApi<{ id: string }>(bobMm, 'POST', '/posts', { channel_id: ch.id, root_id: bot, message: `${TAG} looking` })).id;
      await mmApi(aliceMm, 'POST', '/reactions', { user_id: e.users.alice.id, post_id: bot, emoji_name: 'eyes' });
      await mmApi(bobMm, 'POST', '/reactions', { user_id: e.users.bob.id, post_id: bot, emoji_name: 'eyes' });
      await mmApi(bobMm, 'PUT', `/posts/${reply}/patch`, { message: `${TAG} looking (edited)` });
    });

    afterAll(async () => {
      await mmApi(e.adminToken, 'DELETE', `/channels/${ch.id}`);
    });

    const attachment = [
      'Message attachment (formatted display, e.g. from a bot) 1/1:',
      `  Pretext: ${TAG} pre`,
      '  Title: Build failed (https://ci.example/1)',
      '  Text: line 1',
      '    line 2',
      '  Field: Branch: main',
      '  Buttons and menus: Retry (cannot be operated from MCP)',
    ].join('\n');
    const reactions = `Reactions: :eyes: 2 (@${e.users.alice.username}, @${e.users.bob.username})`;
    const section = (text: string, id: string) => {
      const at = text.indexOf(`--- post_id: ${id}`);
      if (at < 0) throw new Error(`post ${id} is not in the output`);
      return text.slice(at).split(/\n(?=--- post_id: )/)[0];
    };

    test('get_post shows the message attachment and who reacted', async () => {
      const r = await call('bob', 'get_post', { post: bot });
      expect(r.isError).toBeFalsy();
      expect(r.content[0].text).toContain(attachment);
      expect(r.content[0].text).toContain(reactions);
    });

    test('read_thread shows the attachment and reactions of the root and that the reply was edited', async () => {
      const text = (await call('alice', 'read_thread', { post_id: reply })).content[0].text;
      expect(section(text, bot)).toContain(attachment);
      expect(section(text, bot)).toContain(reactions);
      expect(section(text, reply).split('\n')[2]).toMatch(/^Edited: \S+Z \| \S+\+09:00$/);
      expect(section(text, bot)).not.toContain('Edited');
    });

    test('read_channel marks the system messages of the channel', async () => {
      const text = (await call('alice', 'read_channel', { channel: ch.id, limit: 20 })).content[0].text;
      expect(text).toContain(attachment);
      const system = text.split(/\n(?=--- post_id: )/).filter((x) => x.includes('\nSystem message (system_'));
      expect(system.some((x) => /joined the channel|added to the channel/.test(x))).toBe(true);
      expect(section(text, reply)).not.toContain('System message');
    });
  });

  test('Mattermost API calls per tool are counted by the limiter', async () => {
    const acquire = vi.spyOn(limiter, 'acquire');
    const charge = vi.spyOn(limiter, 'charge');
    const write = vi.mocked(process.stdout.write);
    const before = write.mock.calls.length;
    const r = await call('alice', 'search_channels', { query: 'general' });
    expect(r.isError).toBeFalsy();
    const apiCalls = write.mock.calls.slice(before).filter((c) => String(c[0]).includes('"event":"mm_api"')).length;
    expect(apiCalls).toBeGreaterThan(2);
    expect(acquire.mock.calls.length + charge.mock.calls.length).toBe(apiCalls);
  });
});
