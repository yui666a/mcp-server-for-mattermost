import { randomBytes } from 'node:crypto';
import type request from 'supertest';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { LAG_MS } from '../../src/mcp/paging.ts';
import { intApp, mcpAuthorize, requireMm, mmDeauthorize, mmLoginCookie } from './helpers.ts';

const e = await requireMm();

const REDIRECT = 'http://127.0.0.1:8123/cb';
const TAG = `zd${randomBytes(6).toString('hex')}`;

type Result = { isError?: boolean; content: { type: string; text: string }[] };

async function mmApi<T>(token: string, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${e.mmUrl}/api/v4${path}`, {
    method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}

let req: ReturnType<typeof request>;
let access: string;
let aliceMm: string;
let a: { id: string };
let b: { id: string };
let dm: { id: string };
let root: string;
const channels: string[] = [];
const archived: string[] = [];
const drafts: [channelId: string, rootId: string][] = [];

const list = async (args: Record<string, unknown> = {}): Promise<Result> => {
  const r = await req.post('/mcp')
    .set({ authorization: `Bearer ${access}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' })
    .send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_drafts', arguments: args } }));
  expect(r.status).toBe(200);
  return r.body.result;
};
const save = async (channelId: string, message: string, over: { root_id?: string; file_ids?: string[]; priority?: object } = {}) => {
  drafts.push([channelId, over.root_id ?? '']);
  await mmApi(aliceMm, 'POST', '/drafts', { channel_id: channelId, message, ...over });
};
const count = (out: string, s: string) => out.split(s).length - 1;

beforeAll(async () => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const app = intApp();
  req = app.req;
  const mmCookie = await mmLoginCookie(e.users.alice);
  await mmDeauthorize(mmCookie, e.oauth.clientId);
  const { clientId, code, verifier } = await mcpAuthorize(req, app.config.resource, mmCookie, REDIRECT);
  const token = await req.post('/mcp/oauth/token').type('form').send({
    grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: REDIRECT, code_verifier: verifier, resource: app.config.resource,
  });
  expect(token.status).toBe(200);
  access = token.body.access_token;
  aliceMm = /MMAUTHTOKEN=([^;]+)/.exec(await mmLoginCookie(e.users.alice))![1];
  const make = async (team: string, name: string) => {
    const c = await mmApi<{ id: string }>(aliceMm, 'POST', '/channels', { team_id: team, name: `${name}-${TAG}`, display_name: `${name} ${TAG}`, type: 'P' });
    channels.push(c.id);
    return c;
  };
  a = await make(e.teams.a.id, 'dr-a');
  b = await make(e.teams.b.id, 'dr-b');
  dm = await mmApi(aliceMm, 'POST', '/channels/direct', [e.users.alice.id, e.users.alice.id]);
  root = (await mmApi<{ id: string }>(aliceMm, 'POST', '/posts', { channel_id: a.id, message: `${TAG} root` })).id;
  const up = await fetch(`${e.mmUrl}/api/v4/files?${new URLSearchParams({ channel_id: a.id, filename: 'note.txt' })}`, {
    method: 'POST', headers: { authorization: `Bearer ${aliceMm}`, 'content-type': 'application/octet-stream' }, body: 'hi',
  });
  const file = ((await up.json()) as { file_infos: { id: string }[] }).file_infos[0].id;
  await save(a.id, `${TAG} a\n${'あ'.repeat(250)}`, { file_ids: [file], priority: { priority: 'urgent', requested_ack: true } });
  await save(a.id, `${TAG} reply`, { root_id: root });
  await save(b.id, `${TAG} b`);
  await save(dm.id, `${TAG} dm`);
});

afterAll(async () => {
  // Not stopping at the first failure: one draft that cannot be deleted must not leave the others and the channels behind.
  const done = await Promise.allSettled(drafts.map(([ch, r]) => mmApi(aliceMm, 'DELETE', `/users/${e.users.alice.id}/channels/${ch}/drafts${r ? `/${r}` : ''}`)));
  done.push(...await Promise.allSettled(channels.filter((id) => !archived.includes(id)).map((id) => mmApi(e.adminToken, 'DELETE', `/channels/${id}`))));
  vi.restoreAllMocks();
  const failed = done.flatMap((d) => (d.status === 'rejected' ? [d.reason] : []));
  if (failed.length) throw new AggregateError(failed, 'cleanup failed');
});

test('lists the drafts of both teams and of a DM, each once', async () => {
  const r = await list({ limit: 50 });
  const out = r.content[0].text;
  expect(r.isError, out).toBeFalsy();
  for (const s of [` ${TAG} a\n`, ` ${TAG} reply\n`, ` ${TAG} b\n`, ` ${TAG} dm\n`]) expect(count(out, s), s).toBe(1);
  expect(out).toContain(`--- draft: channel_id: ${a.id}, reply to post_id: ${root}`);
  expect(out).toContain(`display name: @${e.users.alice.username}`);
  expect(out).toMatch(/^Attachment: file_id: \S+, type: text\/plain.*, 2 bytes, name: note\.txt$/m);
  expect(out).toContain('priority: urgent, acknowledgement requested');
  expect(out).not.toContain('あ'.repeat(250));
});

test('pages through the drafts without repeating or missing one', async () => {
  // Not paging right away: a draft saved within LAG_MS before a page counts as edited since, and shows again.
  await new Promise((r) => setTimeout(r, LAG_MS + 500));
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const out = (await list({ limit: 1, ...(cursor ? { cursor } : {}) })).content[0].text;
    seen.push(...[...out.matchAll(/^--- draft: (.*)$/gm)].map((m) => m[1]));
    cursor = /next_cursor: (\S+)/.exec(out)?.[1];
  } while (cursor);
  expect(new Set(seen).size).toBe(seen.length);
  expect(seen).toEqual(expect.arrayContaining([`channel_id: ${a.id}`, `channel_id: ${a.id}, reply to post_id: ${root}`, `channel_id: ${b.id}`, `channel_id: ${dm.id}`]));
}, 30_000);

test('returns the full text of one draft, and of the reply draft in the same channel', async () => {
  expect((await list({ channel: `team-a/dr-a-${TAG}` })).content[0].text.endsWith(`\n${TAG} a\n${'あ'.repeat(250)}`)).toBe(true);
  expect((await list({ channel: a.id, root_id: root })).content[0].text.endsWith(`\n${TAG} reply`)).toBe(true);
  expect((await list({ channel: b.id })).content[0].text.endsWith(`\n${TAG} b`)).toBe(true);
  const none = await list({ channel: b.id, root_id: root });
  expect(none.isError).toBe(true);
  expect(none.content[0].text).toContain('No draft is saved for this destination.');
});

test('lists and returns in full a draft whose channel was archived after it was saved', async () => {
  const c = await mmApi<{ id: string }>(aliceMm, 'POST', '/channels', { team_id: e.teams.a.id, name: `dr-arch-${TAG}`, display_name: `dr-arch ${TAG}`, type: 'P' });
  channels.push(c.id);
  await save(c.id, `${TAG} archived`);
  await mmApi(aliceMm, 'DELETE', `/channels/${c.id}`);
  archived.push(c.id);
  expect((await list({ limit: 50 })).content[0].text).toContain(`channel_id: ${c.id}, name: dr-arch-${TAG}, archived`);
  expect((await list({ channel: c.id })).content[0].text.endsWith(`\n${TAG} archived`)).toBe(true);
});
