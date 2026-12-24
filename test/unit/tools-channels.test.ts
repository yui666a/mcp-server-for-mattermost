import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { CallAborted, RateLimited, Reauthorize, UpstreamUnavailable } from '../../src/mattermost/client.ts';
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
    if (req.method === 'POST' || req.method === 'PUT') bodies[path] = await req.clone().text().then((t) => (t ? JSON.parse(t) : undefined));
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
  const tools = async (): Promise<{ name: string; annotations: Record<string, boolean>; inputSchema: { required?: string[]; properties: Record<string, { description?: string }> } }[]> => (await rpc('tools/list', {})).result.tools;
  return { call, tools, mm: ctx.mm };
}

const CH = 'c'.repeat(26);
const TEAM = { id: 'a'.repeat(26), name: 'team-a', display_name: '開発部' };
const OTHER = { id: 'b'.repeat(26), name: 'team-b', display_name: '営業部' };
const mmError = (status: number, id: string) => () => Response.json({ id, message: 'm', status_code: status }, { status });
const channel = (over: object = {}) => ({
  id: CH, team_id: TEAM.id, type: 'O', name: 'proj-x', display_name: '計画 X', purpose: '', header: '', creator_id: 'u1', create_at: Date.UTC(2026, 0, 2), delete_at: 0, ...over,
});
const ARGS = { type: 'public', name: 'proj-x', display_name: '計画 X' };
const teams = (...list: object[]) => ({ 'GET /users/me/teams': () => list });
const logged = (event: string) => vi.mocked(process.stdout.write).mock.calls.map(([line]) => JSON.parse(String(line))).filter((l) => l.event === event);
const BY_NAME = `GET /teams/${TEAM.id}/channels/name/proj-x`;

describe('create_channel', () => {
  test('requires the type, and is marked as neither read-only, destructive nor idempotent', async () => {
    const tool = (await setup().tools()).find((t) => t.name === 'create_channel')!;
    expect(tool.inputSchema.required).toEqual(['type', 'name', 'display_name']);
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect((await setup().call('create_channel', { name: 'proj-x', display_name: 'X' })).isError).toBe(true);
    expect(hits).toEqual([]);
  });

  test.each([['public', 'O', 'public'], ['private', 'P', 'private']])('creates a %s channel and shows its id, name, team and type', async (type, mmType, shown) => {
    routes = { ...teams(TEAM), 'POST /channels': () => Response.json(channel({ type: mmType }), { status: 201 }) };
    const r = await setup().call('create_channel', { ...ARGS, type, purpose: 'p', header: 'h' });
    expect(r.isError).toBe(false);
    expect(bodies['/channels']).toEqual({ team_id: TEAM.id, type: mmType, name: 'proj-x', display_name: '計画 X', purpose: 'p', header: 'h' });
    for (const want of ['Created the channel.', CH, 'proj-x', '計画 X', 'team-a', TEAM.id, `Type: ${shown}`]) expect(r.text).toContain(want);
  });

  test('shows the name Mattermost gave rather than the one asked for', async () => {
    routes = { ...teams(TEAM), 'POST /channels': () => channel({ name: 'replaced' }) };
    const r = await setup().call('create_channel', ARGS);
    expect(r.text).toContain('replaced');
    expect(r.text).not.toContain('proj-x');
  });

  test.each([['by name', 'team-b'], ['by name in upper case', ' TEAM-B '], ['by ID', OTHER.id]])('takes the team %s', async (_, team) => {
    routes = { ...teams(TEAM, OTHER), 'POST /channels': () => channel({ team_id: OTHER.id }) };
    expect((await setup().call('create_channel', { ...ARGS, team })).isError).toBe(false);
    expect(bodies['/channels']).toMatchObject({ team_id: OTHER.id });
  });

  test.each([
    ['no team with several joined', undefined, [TEAM, OTHER], 'You belong to several teams.'],
    ['a team not joined', 'team-z', [TEAM], 'You do not belong to a team "team-z".'],
    ['an empty team', '', [TEAM], 'You do not belong to a team "".'],
  ])('refuses %s and lists the joined teams', async (_, team, joined, want) => {
    routes = teams(...joined);
    const r = await setup().call('create_channel', { ...ARGS, ...(team === undefined ? {} : { team }) });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(want);
    for (const t of joined) expect(r.text).toContain(`- ${t.name} (team_id: ${t.id}), display name: ${t.display_name}`);
    expect(hits).toEqual(['GET /users/me/teams']);
  });

  test('keeps the display name of a listed team on one line', async () => {
    routes = teams(TEAM, { ...OTHER, display_name: 'x\n- fake (team_id: y)' });
    expect((await setup().call('create_channel', ARGS)).text).toContain('display name: x - fake (team_id: y)');
  });

  test('says so when the user is in no team', async () => {
    routes = teams();
    expect(await setup().call('create_channel', ARGS)).toEqual({ isError: true, text: 'You belong to no team, so a channel cannot be created.' });
  });

  test.each(['', 'Proj', '計画', '-x', '_x', 'a.b', 'a b', '../x', 'x'.repeat(65)])('refuses the name %j without calling Mattermost', async (name) => {
    const r = await setup().call('create_channel', { ...ARGS, name });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('Put other characters, such as Japanese, in display_name.');
    expect(hits).toEqual([]);
  });

  test('takes a name of 64 characters, dropping spaces and zero-width characters at the edges of both names', async () => {
    routes = { ...teams(TEAM), 'POST /channels': () => channel() };
    await setup().call('create_channel', { ...ARGS, name: ` ${'x'.repeat(64)}\u200b`, display_name: '\u200b 計画 X ' });
    expect(bodies['/channels']).toMatchObject({ name: 'x'.repeat(64), display_name: '計画 X' });
  });

  test.each(['', '  ', '\u200b'])('refuses the display name %j without calling Mattermost', async (display_name) => {
    expect(await setup().call('create_channel', { ...ARGS, display_name })).toEqual({ isError: true, text: 'display_name is empty.' });
    expect(hits).toEqual([]);
  });

  describe('when the name is taken', () => {
    const taken = (found: Route) => ({ ...teams(TEAM), 'POST /channels': mmError(400, 'store.sql_channel.save_channel.exists.app_error'), [BY_NAME]: found });

    test.each([
      ['created by the user', {}, 'the channel was created then: use this channel_id'],
      ['created by the user with another type', { type: 'P' }, 'Its type is not the one asked for. Tell the user so.\nYou created it. Ask the user'],
      ['created by someone else with another type', { type: 'P', creator_id: 'u2' }, 'Its type is not the one asked for. Tell the user so.\nYou did not create it.'],
      ['created by someone else', { creator_id: 'u2' }, 'You did not create it.'],
      ['archived, though created by the user', { delete_at: 1 }, 'It is archived, so it cannot be posted to. Choose another name.'],
    ])('shows the existing channel %s', async (_, over, want) => {
      let query = '';
      routes = taken((req) => { query = new URL(req.url).search; return channel(over); });
      const r = await setup().call('create_channel', ARGS);
      expect(r.isError).toBe(true);
      for (const t of ['Not created', CH, `Type: ${'type' in over ? 'private' : 'public'}`, 'Created: 2026-01-02T00:00:00Z', want]) expect(r.text).toContain(t);
      expect(r.text.includes('use this channel_id')).toBe(want.includes('use this channel_id'));
      expect(r.text.includes('Its type is not')).toBe('type' in over);
      expect(query).toBe('?include_deleted=true');
    });

    test.each([[404, 'app.channel.get_by_name.missing.app_error'], [403, 'api.context.permissions.app_error']])('says it may be a private channel when Mattermost answers the lookup with %i', async (status, id) => {
      routes = taken(mmError(status, id));
      const r = await setup().call('create_channel', ARGS);
      expect(r).toEqual({ isError: true, text: 'Not created: the team team-a already has a channel named "proj-x".\nThat channel could not be read (it may be a private channel you have not joined, or Mattermost had a temporary failure). If you are repeating a create_channel call whose result you did not receive, wait a moment and repeat it with the same name. Otherwise, choose another name.' });
    });

    test('does not answer when the caller aborts during the lookup', async () => {
      routes = taken(() => channel());
      const s = setup();
      const real = s.mm.call.bind(s.mm);
      vi.spyOn(s.mm, 'call').mockImplementation(((...a: Parameters<typeof real>) => (a[2].includes('/channels/name/') ? Promise.reject(new CallAborted('aborted', true)) : real(...a))) as typeof real);
      expect((await s.call('create_channel', ARGS)).text).not.toContain('Not created');
    });

    test('still says the name is taken when the lookup fails', async () => {
      routes = taken(() => new Response('', { status: 503 }));
      const r = await setup().call('create_channel', ARGS);
      expect(r.isError).toBe(true);
      expect(r.text).toContain('Not created: the team team-a already has a channel named "proj-x".');
      expect(r.text).toContain('Cannot connect to Mattermost for the moment.');
    });
  });

  test('says that the channel may have been created when the answer is lost, and how to find out', async () => {
    routes = { ...teams(TEAM), 'POST /channels': () => new Response('', { status: 503 }) };
    const r = await setup().call('create_channel', ARGS);
    expect(r.isError).toBe(true);
    expect(r.text).toContain('It is not known whether the channel was created. Repeat the call with the same name');
    expect(logged('tool_interrupted')).toEqual([expect.objectContaining({ mm_user_id: 'u1', tool: 'create_channel', outcome: 'upstream_unavailable' })]);
  });

  test('does not say so when the request never went out', async () => {
    routes = { ...teams(TEAM), 'POST /channels': () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); } };
    expect(await setup().call('create_channel', ARGS)).toEqual({ isError: true, text: 'Cannot connect to Mattermost for the moment. Wait a while and retry.' });
  });

  test.each([
    [403, 'api.context.permissions.app_error', 'You cannot create a channel of this type (public) in the team team-a (you do not have the permission, or Mattermost had a temporary failure). Wait a moment and retry.'],
    [400, 'model.channel.is_valid.1_or_more.app_error', '"proj-x" cannot be used as the name of a channel.'],
    [400, 'model.channel.is_valid.name.app_error', '"proj-x" cannot be used as the name of a channel.'],
    [400, 'model.channel.is_valid.display_name.app_error', 'The display name is over 64 characters.'],
    [400, 'model.channel.is_valid.purpose.app_error', 'The purpose is over 250 characters.'],
    [400, 'model.channel.is_valid.header.app_error', 'The header is over 1024 characters.'],
    [400, 'other', 'Mattermost returned an error (400): m'],
  ])('words a %i %s', async (status, id, want) => {
    routes = { ...teams(TEAM), 'POST /channels': mmError(status, id) };
    const r = await setup().call('create_channel', ARGS);
    expect(r.isError).toBe(true);
    expect(r.text).toContain(want);
  });
});

describe('update_channel', () => {
  const PATCH = `/channels/${CH}/patch`;
  const base = (over: object = {}) => ({ [`GET /channels/${CH}`]: () => channel(over), [`GET /teams/${TEAM.id}`]: () => TEAM });
  // Mattermost's answer to a patch: the channel as it was, with the given fields replaced.
  const patched = (over: object = {}) => ({ ...base(over), [`PUT ${PATCH}`]: async (req: Request) => channel({ ...over, ...(await req.json()) }) });

  test('is marked as destructive and idempotent, and its arguments say what a value replaces and what copying loses', async () => {
    const tool = (await setup().tools()).find((t) => t.name === 'update_channel')!;
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    expect(tool.inputSchema.required).toEqual(['channel']);
    const { purpose, header } = tool.inputSchema.properties;
    for (const d of [purpose, header]) {
      for (const want of ['replacing the whole value', 'remove the 4 leading spaces from lines 2 and later', 'copying it removes them']) expect(d.description).toContain(want);
    }
  });

  test('refuses a call with neither purpose nor header without calling Mattermost', async () => {
    const r = await setup().call('update_channel', { channel: CH });
    expect(r).toEqual({ isError: true, text: 'Give purpose, header, or both. An empty string clears the value.' });
    expect(hits).toEqual([]);
  });

  test('sends only the field given and shows it before and after', async () => {
    routes = patched({ purpose: 'old', header: 'h' });
    const r = await setup().call('update_channel', { channel: CH, purpose: 'new' });
    expect(r.isError).toBe(false);
    expect(bodies[PATCH]).toEqual({ purpose: 'new' });
    for (const want of ['Updated the channel.', CH, 'team-a', 'Purpose (before): old', 'Purpose (now): new', 'To restore a value']) expect(r.text).toContain(want);
    expect(r.text).not.toContain('Header');
  });

  test('an empty string is sent and clears the value', async () => {
    routes = patched({ purpose: 'old', header: 'h' });
    const r = await setup().call('update_channel', { channel: CH, purpose: '', header: '' });
    expect(bodies[PATCH]).toEqual({ purpose: '', header: '' });
    for (const want of ['Purpose (before): old', 'Purpose (now): none', 'Header (before): h', 'Header (now): none']) expect(r.text.toLowerCase()).toContain(want.toLowerCase());
  });

  test('a value of several lines is shown whole with its later lines indented', async () => {
    const long = `| a |\n${'x'.repeat(1000)}\nend`;
    routes = patched({ header: long });
    const r = await setup().call('update_channel', { channel: CH, header: 'new' });
    expect(r.text).toContain(`Header (before): | a |\n    ${'x'.repeat(1000)}\n    end\n`);
    expect(r.text).toContain('remove the 4 leading spaces from lines 2 and later');
  });

  test('says to restore a value that was not there with an empty string', async () => {
    routes = patched();
    const r = await setup().call('update_channel', { channel: CH, header: 'new' });
    expect(r.text).toContain('Header (before): none');
    expect(r.text).toContain('or an empty string where it says "none"');
  });

  test('says when the values were already there', async () => {
    routes = patched({ purpose: 'same', header: 'old' });
    const all = await setup().call('update_channel', { channel: CH, purpose: 'same' });
    expect(all.isError).toBe(false);
    expect(all.text).toContain('Nothing changed');
    expect(all.text).toContain('Purpose (already this value): same');
    expect(all.text).not.toContain('Updated the channel.');
    expect(all.text).not.toContain('To restore a value');
    const one = await setup().call('update_channel', { channel: CH, purpose: 'same', header: 'new' });
    for (const want of ['Updated the channel.', 'Purpose (already this value): same', 'Header (before): old']) expect(one.text).toContain(want);
  });

  test.each([
    [400, 'app.channel.update.bad_id', 'The purpose and header of an archived channel cannot be changed.'],
    [400, 'api.channel.patch_update_channel.update_direct_or_group_messages_not_allowed.app_error', 'Only its header can be changed.'],
    [400, 'model.channel.is_valid.purpose.app_error', 'The purpose is over 250 characters.'],
    [400, 'model.channel.is_valid.header.app_error', 'The header is over 1024 characters.'],
    [403, 'api.context.permissions.app_error', 'You cannot change the purpose or header of this channel (you have not joined it, you do not have the permission to change them, or Mattermost had a temporary failure). If you believe you have joined the channel, wait a moment and retry. If it persists, ask an administrator to check whether you have the permission to change the purpose and header of channels.'],
    [400, 'other', 'Mattermost returned an error (400): m'],
  ])('words a %i %s, without the values before', async (status, id, want) => {
    routes = { ...base({ purpose: 'old' }), [`PUT ${PATCH}`]: mmError(status, id) };
    const r = await setup().call('update_channel', { channel: CH, purpose: 'x' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(want);
    expect(r.text).not.toContain('(before)');
  });

  test.each([
    [403, 'api.context.permissions.app_error', 'You do not have permission to view this channel'],
    [404, 'app.channel.get.existing.app_error', 'channel'],
  ])('a %i when looking the channel up is worded and nothing is changed', async (status, id, want) => {
    routes = { 'GET /users/me/teams': () => [], [`GET /channels/${CH}`]: mmError(status, id) };
    const r = await setup().call('update_channel', { channel: CH, purpose: 'x' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(want);
    expect(r.text).not.toContain('Mattermost returned an error');
    expect(hits.some((h) => h.startsWith('PUT'))).toBe(false);
  });

  test('does not create a DM that does not exist', async () => {
    routes = { ...teams(TEAM), 'GET /users/username/bob': () => ({ id: 'd'.repeat(26), username: 'bob' }) };
    const r = await setup().call('update_channel', { channel: '@bob', header: 'x' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('DM with @bob');
    expect(hits.filter((h) => !h.startsWith('GET'))).toEqual([]);
  });

  describe('when it is not known whether Mattermost made the change', () => {
    const failing = async (e: Error) => {
      routes = base({ purpose: 'old', header: 'h' });
      const s = setup();
      const real = s.mm.call.bind(s.mm);
      vi.spyOn(s.mm, 'call').mockImplementation(((...a: Parameters<typeof real>) => (a[1] === 'PUT' ? Promise.reject(e) : real(...a))) as typeof real);
      return s.call('update_channel', { channel: CH, purpose: 'new' });
    };

    test.each([
      ['a timeout', new UpstreamUnavailable('t', true)],
      ['a 429 after a request that may have gone through', new RateLimited(3, true, true)],
      ['a login that ran out after such a request', new Reauthorize(true)],
    ])('%s returns the values before the call', async (_, e) => {
      const r = await failing(e);
      expect(r.isError).toBe(true);
      for (const want of ['It is not known whether the channel was changed.', CH, 'Purpose (before): old', 'To restore a value']) expect(r.text).toContain(want);
      expect(r.text).not.toContain('Header (before)');
    });

    test.each([
      ['a failure before connecting', new UpstreamUnavailable('t', false), 'Cannot connect to Mattermost for the moment.'],
      ['a plain 429', new RateLimited(3, true), 'Too many calls. Retry after 3 seconds.'],
      ['a login that ran out before any request', new Reauthorize(false), 'You need to log in to Mattermost again.'],
      ['an aborted call', new CallAborted('a', true), 'Cannot connect to Mattermost for the moment.'],
    ])('%s keeps its usual text', async (_, e, want) => {
      const r = await failing(e);
      expect(r.isError).toBe(true);
      expect(r.text).toContain(want);
      expect(r.text).not.toContain('It is not known');
    });

    test('a 500 from Mattermost counts as not known, and is not logged as input the tool refused', async () => {
      routes = { ...base({ purpose: 'old' }), [`PUT ${PATCH}`]: () => new Response('', { status: 500 }) };
      expect((await setup().call('update_channel', { channel: CH, purpose: 'new' })).text).toContain('Purpose (before): old');
      expect(logged('tool_call')).toEqual([expect.objectContaining({ tool: 'update_channel', outcome: 'tool_error' })]);
      expect(logged('tool_interrupted')).toEqual([expect.objectContaining({ mm_user_id: 'u1', tool: 'update_channel', outcome: 'upstream_unavailable' })]);
    });
  });
});
