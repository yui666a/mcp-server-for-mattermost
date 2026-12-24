import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { intApp, mcpAuthorize, mmLoginCookie, requireMm, type Cred } from './helpers.ts';

const e = await requireMm();

const REDIRECT = 'http://127.0.0.1:8123/cb';
const TAG = `zm${randomBytes(5).toString('hex')}`;
type Call = (name: string, args: Record<string, unknown>) => Promise<{ error: boolean; text: string }>;

async function mmApi<T>(token: string, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${e.mmUrl}/api/v4${path}`, {
    method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}

const users: string[] = [];
const channels: string[] = [];
async function makeUser(name: string, inTeam = true): Promise<Cred> {
  const username = `${name}-${TAG}`;
  const password = `Aa1!${randomBytes(12).toString('hex')}`;
  const u = await mmApi<{ id: string }>(e.adminToken, 'POST', '/users', { username, email: `${username}@example.com`, password });
  users.push(u.id);
  if (inTeam) await mmApi(e.adminToken, 'POST', `/teams/${e.teams.a.id}/members`, { team_id: e.teams.a.id, user_id: u.id });
  return { id: u.id, username, password };
}

const app = intApp();
async function connect(user: Cred): Promise<{ call: Call; token: string }> {
  const cookie = await mmLoginCookie(user);
  const { clientId, code, verifier } = await mcpAuthorize(app.req, app.config.resource, cookie, REDIRECT);
  const token = await app.req.post('/mcp/oauth/token').type('form').send({
    grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: REDIRECT, code_verifier: verifier, resource: app.config.resource,
  });
  expect(token.status).toBe(200);
  const call: Call = async (name, args) => {
    const r = await app.req.post('/mcp')
      .set({ authorization: `Bearer ${token.body.access_token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' })
      .send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }));
    expect(r.status).toBe(200);
    return { error: !!r.body.result.isError, text: r.body.result.content[0].text };
  };
  return { call, token: /MMAUTHTOKEN=([^;]+)/.exec(cookie)![1] };
}

// Not alice and bob: the tests must not change what they belong to.
let owner: { call: Call; token: string };
let member: { call: Call; token: string };
let admin: { call: Call; token: string };
let ownerUser: Cred;
let memberUser: Cred;
let adminUser: Cred;
let guest: Cred;
let outsider: Cred;
let gone: Cred;

const channel = async (name: string, type: 'O' | 'P') => {
  const c = await mmApi<{ id: string }>(owner.token, 'POST', '/channels', { team_id: e.teams.a.id, name: `${name}-${TAG}`, display_name: `${name} ${TAG}`, type });
  channels.push(c.id);
  return c.id;
};
const memberIds = async (channelId: string) =>
  (await mmApi<{ user_id: string }[]>(e.adminToken, 'GET', `/channels/${channelId}/members?per_page=100`)).map((m) => m.user_id).sort();
const archive = (channelId: string) => mmApi(owner.token, 'DELETE', `/channels/${channelId}`);

beforeAll(async () => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  ownerUser = await makeUser('owner');
  memberUser = await makeUser('member');
  adminUser = await makeUser('admin');
  guest = await makeUser('friend');
  outsider = await makeUser('outsider', false);
  gone = await makeUser('gone');
  await mmApi(e.adminToken, 'DELETE', `/users/${gone.id}`);
  await mmApi(e.adminToken, 'PUT', `/users/${adminUser.id}/roles`, { roles: 'system_user system_admin' });
  owner = await connect(ownerUser);
  member = await connect(memberUser);
  admin = await connect(adminUser);
});

afterAll(async () => {
  // Not stopping at the first failure: every channel and user made has to go. One archived by a test is refused a second time.
  const done: PromiseSettledResult<unknown>[] = await Promise.allSettled(channels.map((id) => fetch(`${e.mmUrl}/api/v4/channels/${id}`, { method: 'DELETE', headers: { authorization: `Bearer ${e.adminToken}` } })));
  done.push(...await Promise.allSettled(users.map((id) => mmApi(e.adminToken, 'DELETE', `/users/${id}`))));
  vi.restoreAllMocks();
  const failed = done.find((d) => d.status === 'rejected');
  if (failed) throw failed.reason;
});

describe('add_channel_members', () => {
  test('adds who it can to a private channel and tells the rest apart', async () => {
    const ch = await channel('private', 'P');
    await mmApi(owner.token, 'POST', `/channels/${ch}/members`, { user_id: memberUser.id });
    const r = await owner.call('add_channel_members', {
      channel: ch, users: [`@${guest.username}`, memberUser.id, `@${ownerUser.username}`, `@${outsider.username}`, `@${gone.username}`, `@none-${TAG}`],
    });
    expect(r.error).toBe(false);
    expect(r.text).toContain('Type: private');
    expect(r.text).toContain(`Added (1): @${guest.username} (user_id: ${guest.id})`);
    expect(r.text).toMatch(new RegExp(`^Already members \\(2\\): .*@${memberUser.username} .*@${ownerUser.username} `, 'm'));
    expect(r.text).toContain('Not added (3):');
    expect(r.text).toMatch(new RegExp(`^- @${outsider.username} .*not a member of the channel's team`, 'm'));
    expect(r.text).toMatch(new RegExp(`^- @${gone.username} .*deactivated`, 'm'));
    expect(r.text).toContain(`- "@none-${TAG}": There is no such user`);
    expect(r.text).toContain('can now read its past posts too');
    expect(await memberIds(ch)).toEqual([guest.id, memberUser.id, ownerUser.id].sort());
  });

  test('adds no one to a public channel the caller has not joined, and points to join_channel', async () => {
    const ch = await channel('notjoined', 'O');
    const r = await member.call('add_channel_members', { channel: ch, users: [guest.id] });
    expect(r.error).toBe(true);
    expect(r.text).toContain('No one was added.');
    expect(r.text).toContain('join_channel');
    expect(await memberIds(ch)).toEqual([ownerUser.id]);
  });

  test('adds no one to an archived channel', async () => {
    const ch = await channel('archived', 'O');
    await archive(ch);
    const r = await owner.call('add_channel_members', { channel: ch, users: [guest.id] });
    expect(r.error).toBe(true);
    expect(r.text).toContain('archived');
    expect(await memberIds(ch)).toEqual([ownerUser.id]);
  });

  test('does not let a system administrator add themselves to a private channel', async () => {
    const ch = await channel('closed', 'P');
    const r = await admin.call('add_channel_members', { channel: ch, users: [`@${adminUser.username}`] });
    expect(r.error).toBe(true);
    expect(r.text).toContain('does not add yourself');
    expect(await memberIds(ch)).toEqual([ownerUser.id]);
  });
});

describe('join_channel', () => {
  test('lets a regular user join a public channel, and says so the second time', async () => {
    const ch = await channel('open', 'O');
    const r = await member.call('join_channel', { channel: `open-${TAG}` });
    expect(r.error).toBe(false);
    expect(r.text).toContain('Type: public');
    expect(r.text).toContain('Joined the channel.');
    expect(await memberIds(ch)).toEqual([memberUser.id, ownerUser.id].sort());
    const again = await member.call('join_channel', { channel: ch });
    expect(again).toMatchObject({ error: false, text: expect.stringContaining('already joined') });
  });

  test('does not let a system administrator into a private channel, by ID or by name', async () => {
    const ch = await channel('sealed', 'P');
    for (const spec of [ch, `team-a/sealed-${TAG}`]) {
      const r = await admin.call('join_channel', { channel: spec });
      expect(r.error).toBe(true);
      expect(r.text).toContain('this tool joins public channels only');
    }
    expect(await memberIds(ch)).toEqual([ownerUser.id]);
  });

  test('tells a regular user that a private channel needs a member to add them', async () => {
    const r = await member.call('join_channel', { channel: await channel('hidden', 'P') });
    expect(r.error).toBe(true);
    expect(r.text).toContain('ask one of its members to add you');
  });

  test('does not join an archived channel', async () => {
    const ch = await channel('shut', 'O');
    await archive(ch);
    const r = await member.call('join_channel', { channel: ch });
    expect(r.error).toBe(true);
    expect(r.text).toContain('archived');
    expect(await memberIds(ch)).toEqual([ownerUser.id]);
  });

  test('is what save_post points to for a public channel not joined, and saving works after it', async () => {
    const ch = await channel('saving', 'O');
    const post = await mmApi<{ id: string }>(owner.token, 'POST', '/posts', { channel_id: ch, message: TAG });
    expect((await member.call('save_post', { post_id: post.id })).text).toContain('join_channel');
    expect((await member.call('join_channel', { channel: ch })).error).toBe(false);
    expect((await member.call('save_post', { post_id: post.id })).error).toBe(false);
  });
});
