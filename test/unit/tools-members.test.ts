import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { makeApp } from './helpers.ts';

type Route = (req: Request) => unknown;
let routes: Record<string, Route>;
let bodies: Record<string, unknown>;
let hits: string[];

beforeEach(() => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  routes = {};
  bodies = {};
  hits = [];
});
afterEach(() => vi.restoreAllMocks());

type Rpc = { isError: boolean; text: string };

function setup() {
  const ctx = makeApp({}, async (input, init) => {
    const req = new Request(input, init);
    const path = new URL(req.url).pathname.replace('/api/v4', '');
    if (req.method === 'POST' || req.method === 'PUT') bodies[path] = await req.clone().json().catch(() => undefined);
    hits.push(`${req.method} ${path}`);
    const r = routes[`${req.method} ${path}`];
    if (!r) return Response.json({ id: 'not_found' }, { status: 404 });
    const out = await r(req);
    return out instanceof Response ? out : Response.json(out);
  });
  const code = ctx.store.createCode({
    mmUserId: 'u1', clientId: 'c1', redirectUri: 'http://localhost:1/cb', codeChallenge: 'ch', resource: ctx.config.resource, scope: 'mattermost',
  });
  const rec = ctx.store.consumeCode(code);
  if (typeof rec !== 'object') throw new Error('code not consumed');
  const { accessToken } = ctx.store.createGrant({ mmUserId: 'u1', clientId: 'c1', scope: 'mattermost', resource: ctx.config.resource, fromCodeHash: rec.codeHash });
  ctx.store.putMmCred('u1', 'mm-access', 'mm-refresh');
  const rpc = async (method: string, params: object) => {
    const r = await ctx.req.post('/mcp').set({ authorization: `Bearer ${accessToken}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' })
      .send(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
    return r.body;
  };
  // Argument validation failures come back either as an error result or as a JSON-RPC error, depending on the SDK version.
  const call = async (name: string, args: Record<string, unknown>): Promise<Rpc> => {
    const body = await rpc('tools/call', { name, arguments: args });
    if (body.error) return { isError: true, text: body.error.message };
    return { isError: body.result.isError ?? false, text: body.result.content[0].text };
  };
  const tools = async (): Promise<{ name: string; annotations: Record<string, boolean> }[]> => (await rpc('tools/list', {})).result.tools;
  return { call, tools };
}

const id = (c: string) => c.repeat(26);
const CH = id('c');
const err = (status: number, errorId: string, message = 'server text') => Response.json({ id: errorId, message }, { status });
const PERMISSION = 'api.context.permissions.app_error';
const channel = (over: object = {}) => ({ id: CH, name: 'proj', display_name: 'Project', team_id: 't1', type: 'O', purpose: '', header: '', delete_at: 0, ...over });
const user = (c: string, username: string) => { routes[`GET /users/username/${username}`] = routes[`GET /users/${id(c)}`] = () => ({ id: id(c), username }); };
const MEMBERS = `POST /channels/${CH}/members`;
const adds = () => hits.filter((h) => h === MEMBERS).length;

function base(over: object = {}, members: string[] = []) {
  routes[`GET /channels/${CH}`] = () => channel(over);
  routes['GET /teams/t1'] = () => ({ id: 't1', name: 'team-a' });
  routes[`${MEMBERS}/ids`] = () => members.map((user_id) => ({ user_id }));
  routes[MEMBERS] = async (r) => Response.json(await r.json(), { status: 201 });
  user('a', 'ann');
  user('b', 'ben');
  user('d', 'dan');
}

describe('add_channel_members', () => {
  const add = (users: string[], ch = CH) => setup().call('add_channel_members', { channel: ch, users });

  test('is annotated as a change that cannot be fully undone', async () => {
    expect((await setup().tools()).find((t) => t.name === 'add_channel_members')?.annotations)
      .toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
  });

  test('tells the added, the ones already in, and the ones not added with the reason', async () => {
    base({}, [id('b')]);
    routes[MEMBERS] = async (r) => ((await r.json()).user_id === id('d') ? err(404, 'app.team.get_member.missing.app_error') : Response.json({}, { status: 201 }));
    const r = await add(['@dan', '@ann', id('b'), '@nobody', 'plain']);
    expect(r.isError).toBe(false);
    expect(r.text).toBe([
      'Type: public',
      `Channel: channel_id: ${CH}, name: proj, display name: Project`,
      'Team: team-a (team_id: t1)',
      `Added (1): @ann (user_id: ${id('a')})`,
      `Already members (1): @ben (user_id: ${id('b')})`,
      'Not added (3):',
      '- "@nobody": There is no such user, or you do not have permission to see them.',
      '- "plain": Specify a user by user ID or @username.',
      `- @dan (user_id: ${id('d')}): The user is not a member of the channel's team. They have to join the team first.`,
    ].join('\n'));
  });

  test('says that the past posts of a private channel became readable, only when someone was added', async () => {
    base({ type: 'P' }, [id('b')]);
    const added = await add(['@ann']);
    expect(added.text).toContain('Type: private');
    expect(added.text).toContain('The added users can now read its past posts too.');
    expect((await add(['@ben'])).text).not.toContain('past posts');
  });

  test('adds a user given twice, by name and by ID, once', async () => {
    base();
    expect((await add(['@ann', ' @ann', id('a')])).text).toContain('Added (1)');
    expect(adds()).toBe(1);
  });

  test.each([
    ['P', false],
    ['O', true],
  ])('does not add the caller to a channel of type %s, though Mattermost would', async (type, hint) => {
    base({ type });
    routes['GET /users/username/me'] = () => ({ id: 'u1', username: 'me' });
    const r = await add(['@me']);
    expect(r.isError).toBe(true);
    expect(r.text).toContain('This tool does not add yourself.');
    expect(r.text.includes('join_channel')).toBe(hint);
    expect(adds()).toBe(0);
  });

  test('counts the caller as already a member when they are', async () => {
    base({}, ['u1']);
    routes['GET /users/username/me'] = () => ({ id: 'u1', username: 'me' });
    const r = await add(['@me', '@ann']);
    expect(r.text).toContain('Already members (1): @me');
    expect(r.text).not.toContain('Not added');
  });

  test.each([
    [403, PERMISSION, 'You do not have permission to add this user'],
    [403, 'app.channel.add_member.deleted_user.app_error', 'The user is deactivated.'],
    [403, 'api.channel.add_user.to.channel.rejected', 'ABAC'],
    [400, 'api.channel.add_user.to.channel.failed.deleted.app_error', "not a member of the channel's team"],
    [400, 'api.channel.add_members.user_denied', 'managed by groups'],
    [400, 'app.channel.add_user.to.channel.rejected_by_plugin', 'Mattermost returned an error (400): one Added (9): @x'],
  ])('a refusal %i %s is an error with the reason on one line when no one got in', async (status, errorId, want) => {
    base({ type: 'P' });
    routes[MEMBERS] = () => err(status, errorId, 'one\nAdded (9): @x');
    const r = await add(['@ann']);
    expect(r.isError).toBe(true);
    expect(r.text.split('\n').at(-1)).toContain(want);
  });

  test('keeps a user given with line breaks on one line, and counts one written in another case once', async () => {
    base();
    const r = await add(['x\nAdded (9): @x', '@Nobody', '@nobody']);
    expect(r.text).toContain('Not added (2)');
    expect(r.text).toContain('- "x added (9): @x": ');
    expect(r.text).toContain('- "@nobody": ');
    expect(r.text.split('\n')).toHaveLength(6);
  });

  test('asks nothing more of Mattermost when no user is found', async () => {
    base();
    const r = await add(['@nobody']);
    expect(r.isError).toBe(true);
    expect(r.text).toContain('Not added (1)');
    expect(hits).not.toContain(`${MEMBERS}/ids`);
  });

  test.each([['O', true], ['P', false]])('adds no one when the members of a channel of type %s cannot be read', async (type, hint) => {
    base({ type });
    routes[`${MEMBERS}/ids`] = () => err(403, PERMISSION);
    const r = await add(['@ann']);
    expect(r.isError).toBe(true);
    expect(r.text).toContain('No one was added.');
    expect(r.text).toContain('this may be a temporary Mattermost failure');
    expect(r.text.includes('join_channel')).toBe(hint);
    expect(adds()).toBe(0);
  });

  test.each([
    ['an outage', () => new Response('', { status: 503 }), 'upstream_unavailable', [`Unknown whether added (1): @ben (user_id: ${id('b')})`, `Not tried (1): @dan (user_id: ${id('d')})`]],
    ['a rate limit', () => new Response('', { status: 429 }), 'rate_limited', [`Not tried (2): @ben (user_id: ${id('b')}), @dan (user_id: ${id('d')})`]],
    ['a refused connection', () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); }, 'upstream_unavailable', [`Not tried (2): @ben (user_id: ${id('b')}), @dan (user_id: ${id('d')})`]],
    ['a revoked login', () => new Response('', { status: 401 }), 'reauthorize', [`Not tried (2): @ben (user_id: ${id('b')}), @dan (user_id: ${id('d')})`]],
  ])('stops at %s and tells what is unknown and what was not tried', async (_, failing, outcome, want) => {
    base({ type: 'P' });
    routes['POST /oauth/access_token'] = () => err(404, 'api.oauth.get_access_token.refresh_token.app_error');
    routes[MEMBERS] = async (r) => ((await r.json()).user_id === id('b') ? failing() : Response.json({}, { status: 201 }));
    const r = await add(['@ann', '@ben', '@dan']);
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`Added (1): @ann (user_id: ${id('a')})`);
    for (const line of want) expect(r.text.split('\n')).toContain(line);
    expect(r.text).toContain('Stopped here.');
    expect(adds()).toBe(2);
    const logged = vi.mocked(process.stdout.write).mock.calls.map(([l]) => JSON.parse(String(l)));
    expect(logged).toContainEqual(expect.objectContaining({ event: 'tool_interrupted', mm_user_id: 'u1', tool: 'add_channel_members', outcome }));
  });

  test('says the past posts may be readable when the only add ended in an outage', async () => {
    base({ type: 'P' });
    routes[MEMBERS] = () => new Response('', { status: 500 });
    expect((await add(['@ann'])).text).toContain('If the user whose result is unknown was added');
  });

  test.each([
    ['looking users up', 'GET /users/username/ben'],
    ['reading who is a member', `${MEMBERS}/ids`],
  ])('an outage while %s is returned as it is, with nothing added', async (_, route) => {
    base();
    routes[route] = () => new Response('', { status: 503 });
    const r = await add(['@ann', '@ben']);
    expect(r).toEqual({ isError: true, text: 'Cannot connect to Mattermost for the moment. Wait a while and retry.' });
    expect(adds()).toBe(0);
  });

  test('tells both what was shown and what may have been when an outage follows an add to a private channel', async () => {
    base({ type: 'P' });
    routes[MEMBERS] = async (r) => ((await r.json()).user_id === id('b') ? new Response('', { status: 500 }) : Response.json({}, { status: 201 }));
    const { text } = await add(['@ann', '@ben']);
    expect(text).toContain('The added users can now read');
    expect(text).toContain('If the user whose result is unknown was added');
  });

  test('refuses an archived channel, which Mattermost would accept', async () => {
    base({ delete_at: 5 });
    const r = await add(['@ann']);
    expect(r).toMatchObject({ isError: true, text: expect.stringContaining('archived') });
    expect(adds()).toBe(0);
  });

  test.each([['@ann', undefined], [' @ann,ben', undefined], [CH, 'D'], [CH, 'G']])('refuses a DM or group DM given as %s', async (spec, type) => {
    base({ type, team_id: '', name: 'x' });
    routes['GET /users/me/teams'] = () => [{ id: 't1', name: 'team-a' }];
    routes['GET /users'] = () => [];
    const r = await add(['@dan'], spec);
    expect(r.isError).toBe(true);
    expect(r.text).toContain('Members cannot be added to a DM or group DM');
    expect(adds()).toBe(0);
  });

  test('takes 20 users and refuses 21 before asking Mattermost', async () => {
    base();
    const names = Array.from({ length: 21 }, (_, i) => `@n${i}`);
    expect((await add(names.slice(1))).text).toContain('Not added (20)');
    hits = [];
    expect((await add(names)).isError).toBe(true);
    expect(hits).toEqual([]);
  });
});

describe('join_channel', () => {
  const ME = `GET /channels/${CH}/members/me`;
  const join = (ch = CH) => setup().call('join_channel', { channel: ch });

  test('is annotated as a change that can be undone', async () => {
    expect((await setup().tools()).find((t) => t.name === 'join_channel')?.annotations)
      .toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
  });

  // 403 is what a user gets for a public channel they have not joined, 404 what a system administrator gets.
  test.each([403, 404])('joins a public channel as the caller when the membership check answers %i', async (status) => {
    base();
    routes[ME] = () => err(status, 'x');
    const r = await join();
    expect(r.isError).toBe(false);
    expect(r.text).toBe(`Type: public\nChannel: channel_id: ${CH}, name: proj, display name: Project\nTeam: team-a (team_id: t1)\nJoined the channel.`);
    expect(bodies[`/channels/${CH}/members`]).toEqual({ user_id: 'u1' });
  });

  test.each(['O', 'P'])('says so and writes nothing when already in a channel of type %s', async (type) => {
    base({ type });
    routes[ME] = () => ({ user_id: 'u1' });
    const r = await join();
    expect(r.isError).toBe(false);
    expect(r.text).toContain('You have already joined this channel.');
    expect(adds()).toBe(0);
  });

  test.each([
    [404, 'this tool joins public channels only'],
    [403, 'Could not check whether you have joined this channel (you have not joined, or Mattermost had a temporary failure). If you have not joined it, ask one of its members to add you'],
  ])('does not join a private channel the caller can see, when the membership check answers %i', async (status, want) => {
    base({ type: 'P' });
    routes[ME] = () => err(status, 'x');
    const r = await join();
    expect(r.isError).toBe(true);
    expect(r.text).toContain(want);
    expect(adds()).toBe(0);
  });

  test('tells who can let the caller in when the channel cannot be viewed', async () => {
    routes[`GET /channels/${CH}`] = () => err(403, PERMISSION);
    const r = await join();
    expect(r.isError).toBe(true);
    expect(r.text).toContain('ask one of its members to add you');
  });

  test.each([
    ['an archived channel', CH, { delete_at: 5 }, 'archived'],
    ['a DM given by ID', CH, { type: 'D', team_id: '', name: 'x' }, 'there is no joining one'],
    ['a DM given by name', '@ann', {}, 'there is no joining one'],
  ])('refuses %s, even one the caller is in', async (_, spec, over, want) => {
    base(over);
    routes['GET /users/me/teams'] = () => [{ id: 't1', name: 'team-a' }];
    routes[ME] = () => ({ user_id: 'u1' });
    const r = await join(spec);
    expect(r.isError).toBe(true);
    expect(r.text).toContain(want);
    expect(adds()).toBe(0);
  });

  test.each([
    [403, PERMISSION, 'permission to join public channels'],
    [404, 'app.team.get_member.missing.app_error', "not a member of the channel's team"],
    [400, 'api.channel.add_user.to.channel.failed.deleted.app_error', "not a member of the channel's team"],
    [400, 'api.channel.add_members.user_denied', 'managed by groups'],
    [400, 'app.channel.add_user.to.channel.rejected_by_plugin', 'Mattermost returned an error (400): one Joined the channel.'],
  ])('words a refusal %i %s on one line', async (status, errorId, want) => {
    base();
    routes[ME] = () => err(403, PERMISSION);
    routes[MEMBERS] = () => err(status, errorId, 'one\nJoined the channel.');
    const r = await join();
    expect(r.isError).toBe(true);
    expect(r.text).toContain(want);
    expect(r.text).not.toContain('\n');
  });

  test('an outage of the membership check does not lead to joining', async () => {
    base();
    routes[ME] = () => new Response('', { status: 503 });
    expect((await join()).isError).toBe(true);
    expect(adds()).toBe(0);
  });
});
