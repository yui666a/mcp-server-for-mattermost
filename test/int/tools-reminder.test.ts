import { randomBytes } from 'node:crypto';
import type request from 'supertest';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { intApp, mcpAuthorize, requireMm, mmDeauthorize, mmLoginCookie, type Cred } from './helpers.ts';

const e = await requireMm();

const REDIRECT = 'http://127.0.0.1:8123/cb';
const TAG = `rm${randomBytes(6).toString('hex')}`;
// Not a near time: a reminder cannot be cancelled, and one that arrives would leave alice an unread DM that the other test files see.
const FAR = Math.floor(Date.now() / 1000) + 300 * 86_400;

type Result = { isError?: boolean; content: { type: string; text: string }[] };

const mmToken = async (user: Cred) => /MMAUTHTOKEN=([^;]+)/.exec(await mmLoginCookie(user))![1];

async function mmApi<T>(token: string, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${e.mmUrl}/api/v4${path}`, {
    method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}

let req: ReturnType<typeof request>;
let access: string;
let bobMm: string;
let ws: WebSocket;
const acks: { post_id: string; target_time: number }[] = [];
const channels: string[] = [];
let open: { id: string };
let secret: { id: string };

const remind = async (post_id: string, sec: number): Promise<Result> => {
  const r = await req.post('/mcp')
    .set({ authorization: `Bearer ${access}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' })
    .send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'set_post_reminder', arguments: { post_id, at: new Date(sec * 1000).toISOString() } } }));
  expect(r.status).toBe(200);
  return r.body.result;
};
const bobPost = async (channelId: string) => (await mmApi<{ id: string }>(bobMm, 'POST', '/posts', { channel_id: channelId, message: `${TAG} post` })).id;
const channel = async (name: string, type: 'O' | 'P') => {
  const c = await mmApi<{ id: string }>(bobMm, 'POST', '/channels', { team_id: e.teams.a.id, name: `${name}-${TAG}`, display_name: `${name} ${TAG}`, type });
  channels.push(c.id);
  return c;
};
// Mattermost has no API to read a reminder back, but it tells the user's open screens the time it took.
const acked = (postId: string) => acks.filter((a) => a.post_id === postId).map((a) => a.target_time);

async function listen(token: string): Promise<WebSocket> {
  const s = new WebSocket(`${e.mmUrl.replace(/^http/, 'ws')}/api/v4/websocket`);
  await new Promise<void>((ready, fail) => {
    s.onerror = () => fail(new Error('the WebSocket of Mattermost failed'));
    s.onopen = () => s.send(JSON.stringify({ seq: 1, action: 'authentication_challenge', data: { token } }));
    s.onmessage = (m) => {
      const d = JSON.parse(String(m.data));
      if (d.event === 'hello') ready();
      if (d.event === 'ephemeral_message') acks.push(JSON.parse(d.data.post).props);
    };
  });
  return s;
}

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
  bobMm = await mmToken(e.users.bob);
  ws = await listen(await mmToken(e.users.alice));
  open = await channel('rm-open', 'O');
  secret = await channel('rm-secret', 'P');
});

afterAll(async () => {
  ws?.close();
  const done = await Promise.allSettled(channels.map((id) => mmApi(bobMm, 'DELETE', `/channels/${id}`)));
  vi.restoreAllMocks();
  const failed = done.find((d) => d.status === 'rejected');
  if (failed) throw failed.reason;
});

test('Mattermost takes the given time as seconds, and takes another time for the same post, in a public channel the user has not joined', async () => {
  const id = await bobPost(open.id);
  const first = await remind(id, FAR);
  expect(first.isError, first.content[0].text).toBeFalsy();
  expect(first.content[0].text).toContain(`post_id: ${id}`);
  await vi.waitFor(() => expect(acked(id)).toEqual([FAR]), 5000);
  expect((await remind(id, FAR + 3600)).isError).toBeFalsy();
  await vi.waitFor(() => expect(acked(id)).toEqual([FAR, FAR + 3600]), 5000);
});

test('a deleted post is refused as not found, though Mattermost itself would accept it', async () => {
  const id = await bobPost(open.id);
  await mmApi(bobMm, 'DELETE', `/posts/${id}`);
  const r = await remind(id, FAR);
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toContain('The post was not found');
});

test('a post in a private channel the user has not joined is refused', async () => {
  const r = await remind(await bobPost(secret.id), FAR);
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toContain('You do not have permission to view this post');
});
