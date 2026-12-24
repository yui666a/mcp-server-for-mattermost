import { randomBytes } from 'node:crypto';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { intApp, mcpAuthorize, requireMm, mmDeauthorize, mmLoginCookie, type Cred } from './helpers.ts';

const e = await requireMm();

const REDIRECT = 'http://127.0.0.1:8123/cb';
const TAG = `za${randomBytes(6).toString('hex')}`;

type Result = { isError?: boolean; content: { type: string; text: string }[] };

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

type Channel = { id: string; name: string; type: string; team_id: string; purpose: string; header: string };

let req: ReturnType<typeof request>;
let access: string;
let aliceMm: string;
let bobMm: string;
const loadId = (e.users as Record<string, Cred>).load1.id;
const made: string[] = [];
const archived: string[] = [];

const call = async (name: string, args: Record<string, unknown>): Promise<Result> => {
  const r = await req.post('/mcp')
    .set({ authorization: `Bearer ${access}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' })
    .send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }));
  expect(r.status).toBe(200);
  return r.body.result;
};
const textOf = (r: Result) => r.content[0].text;
const idIn = (r: Result) => /channel_id: ([a-z0-9]{26})/.exec(textOf(r))?.[1];
const create = async (args: Record<string, unknown>): Promise<Result> => {
  const r = await call('create_channel', { type: 'public', display_name: `試験 ${TAG}`, team: 'team-a', ...args });
  const id = idIn(r);
  if (!r.isError && id) made.push(id);
  return r;
};
const read = (id: string) => mmApi<Channel>(aliceMm, 'GET', `/channels/${id}`);
const byBob = async (name: string, type: 'O' | 'P') => {
  const c = await mmApi<Channel>(bobMm, 'POST', '/channels', { team_id: e.teams.a.id, name, display_name: name, type });
  made.push(c.id);
  return c;
};
const archive = async (id: string) => {
  await mmApi(bobMm, 'DELETE', `/channels/${id}`);
  archived.push(id);
};
const mine = async (over: Record<string, unknown> = {}) => idIn(await create({ name: `up-${randomBytes(3).toString('hex')}-${TAG}`, ...over }))!;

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
  aliceMm = await mmToken(e.users.alice);
  bobMm = await mmToken(e.users.bob);
});

afterAll(async () => {
  // Not stopping at the first failure: one channel that cannot be archived must not leave the others behind.
  const done = await Promise.allSettled(made.filter((id) => !archived.includes(id)).map((id) => mmApi(e.adminToken, 'DELETE', `/channels/${id}`)));
  vi.restoreAllMocks();
  const failed = done.flatMap((d) => (d.status === 'rejected' ? [d.reason] : []));
  if (failed.length) throw new AggregateError(failed, 'cleanup failed');
});

describe('create_channel', () => {
  test.each([['public', 'O'], ['private', 'P']])('creates a %s channel that can be posted to with the returned ID', async (type, mmType) => {
    const name = `ch-${type}-${TAG}`;
    const r = await create({ type, name, purpose: '目的', header: '# h' });
    expect(r.isError, textOf(r)).toBeFalsy();
    expect(await read(idIn(r)!)).toMatchObject({ name, type: mmType, team_id: e.teams.a.id, purpose: '目的', header: '# h' });
    expect(textOf(await call('get_channel', { channel: idIn(r) }))).toContain(name);
    expect((await call('send_message', { channel: idIn(r), message: `${TAG} ${type}` })).isError).toBeFalsy();
  });

  test('a repeated call creates nothing and shows the channel created first', async () => {
    const args = { name: `ch-again-${TAG}` };
    const first = await create(args);
    const again = await create(args);
    expect(again.isError).toBe(true);
    expect(idIn(again)).toBe(idIn(first));
    expect(textOf(again)).toContain('the channel was created then: use this channel_id');
  });

  test('a name taken by a private channel of someone else is refused without its ID', async () => {
    const c = await byBob(`ch-secret-${TAG}`, 'P');
    const r = await create({ name: c.name });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('That channel could not be read');
    expect(textOf(r)).not.toContain(c.id);
  });

  test('a name taken by an archived channel is refused as archived', async () => {
    const c = await byBob(`ch-arch-${TAG}`, 'O');
    await archive(c.id);
    const r = await create({ name: c.name });
    expect(r.isError).toBe(true);
    expect(idIn(r)).toBe(c.id);
    expect(textOf(r)).toContain('It is archived');
  });

  test.each([
    ['display_name', { display_name: 'あ'.repeat(65) }, 'The display name is over 64 characters.'],
    ['purpose', { purpose: 'あ'.repeat(251) }, 'The purpose is over 250 characters.'],
    ['header', { header: 'あ'.repeat(1025) }, 'The header is over 1024 characters.'],
    ['name', { name: 'a'.repeat(40) }, 'cannot be used as the name of a channel'],
  ])('a %s Mattermost does not accept is worded', async (_, over, want) => {
    const r = await create({ name: `ch-bad-${TAG}`, ...over });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain(want);
  });
});

describe('update_channel', () => {
  test('changes the purpose and leaves the header, and the value shown as before restores it', async () => {
    const id = await mine({ purpose: '元の目的', header: 'h' });
    const r = await call('update_channel', { channel: id, purpose: '新しい目的' });
    expect(r.isError, textOf(r)).toBeFalsy();
    expect(await read(id)).toMatchObject({ purpose: '新しい目的', header: 'h' });
    const before = /^Purpose \(before\): (.*)$/m.exec(textOf(r))![1];
    await call('update_channel', { channel: id, purpose: before });
    expect(await read(id)).toMatchObject({ purpose: '元の目的', header: 'h' });
  });

  test('an empty string clears a value', async () => {
    const id = await mine({ purpose: 'p', header: 'h' });
    expect((await call('update_channel', { channel: id, purpose: '', header: '' })).isError).toBeFalsy();
    expect(await read(id)).toMatchObject({ purpose: '', header: '' });
  });

  test('takes 250 emoji as a purpose and refuses one more', async () => {
    const id = await mine();
    expect((await call('update_channel', { channel: id, purpose: '😀'.repeat(250) })).isError).toBeFalsy();
    const r = await call('update_channel', { channel: id, purpose: '😀'.repeat(251) });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('The purpose is over 250 characters.');
  });

  test.each([
    ['DM', '@alice', '/channels/direct', () => [e.users.alice.id, e.users.alice.id]],
    ['group DM', '@bob,load1', '/channels/group', () => [e.users.alice.id, e.users.bob.id, loadId]],
  ])('changes the header of a %s but not its purpose', async (_, spec, path, members) => {
    const dm = await mmApi<Channel>(aliceMm, 'POST', path, members());
    try {
      const r = await call('update_channel', { channel: spec, header: `${TAG} h` });
      expect(r.isError, textOf(r)).toBeFalsy();
      expect((await read(dm.id)).header).toBe(`${TAG} h`);
      const p = await call('update_channel', { channel: spec, purpose: 'p' });
      expect(p.isError).toBe(true);
      expect(textOf(p)).toContain('Only its header can be changed.');
    } finally {
      await mmApi(aliceMm, 'PUT', `/channels/${dm.id}/patch`, { header: dm.header });
    }
  });

  test('refuses a public channel the user has not joined, and an archived channel', async () => {
    const outside = await byBob(`up-out-${TAG}`, 'O');
    const r = await call('update_channel', { channel: outside.id, purpose: 'x' });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('You cannot change the purpose or header of this channel');

    const id = await mine();
    await mmApi(aliceMm, 'DELETE', `/channels/${id}`);
    archived.push(id);
    const a = await call('update_channel', { channel: id, purpose: 'x' });
    expect(a.isError).toBe(true);
    expect(textOf(a)).toContain('The purpose and header of an archived channel cannot be changed.');
  });
});
