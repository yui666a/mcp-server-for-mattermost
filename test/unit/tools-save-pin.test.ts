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
  const tools = async (): Promise<{ name: string; annotations: Record<string, boolean> }[]> => (await rpc('tools/list', {})).result.tools;
  return { call, tools };
}

const POST = 'p'.repeat(26);
const CH = 'c'.repeat(26);
const mmError = (status: number, id: string) => () => Response.json({ id, message: 'm', status_code: status }, { status });
const post = (is_pinned = false) => ({ [`GET /posts/${POST}`]: () => ({ id: POST, channel_id: CH, is_pinned }), [`GET /channels/${CH}/members/me`]: () => ({ channel_id: CH, user_id: 'u1' }) });
const FLAG = [{ user_id: 'u1', category: 'flagged_post', name: POST, value: 'true' }];
const GONE = 'The post was not found (it was deleted, or it does not exist).';
const FORBIDDEN = 'You do not have permission to view this post (for example, in a private channel you have not joined). If you believe you have joined the channel, this may be a temporary Mattermost failure. Wait a moment and retry. If it persists, you may have been removed from the channel, or the read permission may have been removed in the server\'s permission settings; ask an administrator to check.';
const ALL = ['save_post', 'unsave_post', 'pin_post', 'unpin_post'];
const CHECKED = ['save_post', 'pin_post', 'unpin_post'];
const WRITE: Record<string, string> = { save_post: 'PUT /users/u1/preferences', pin_post: `POST /posts/${POST}/pin`, unpin_post: `POST /posts/${POST}/unpin` };

test('all four tools are marked as non-read-only, non-destructive and idempotent', async () => {
  const list = await setup().tools();
  for (const name of ALL) {
    expect(list.find((t) => t.name === name)?.annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
  }
});

test.each(ALL.flatMap((name) => ['p'.repeat(25), 'p'.repeat(27), `${'p'.repeat(25)}/`, '../../users/me'].map((post_id) => [name, post_id])))(
  '%s rejects post_id %j without calling Mattermost', async (name, post_id) => {
    const r = await setup().call(name, { post_id });
    expect(r.isError).toBe(true);
    expect(hits).toEqual([]);
  });

describe('save_post', () => {
  test('checks the post and the membership, then saves it as a flagged_post preference', async () => {
    routes = { ...post(), 'PUT /users/u1/preferences': () => ({ status: 'OK' }) };
    const r = await setup().call('save_post', { post_id: POST });
    expect(r).toEqual({ isError: false, text: `Saved the post. You can list saved posts with list_saved_posts.\npost_id: ${POST}` });
    expect(hits).toEqual([`GET /posts/${POST}`, `GET /channels/${CH}/members/me`, 'PUT /users/u1/preferences']);
    expect(bodies['/users/u1/preferences']).toEqual(FLAG);
  });

  test.each([
    [400, 'api.context.invalid_body_param.app_error', GONE],
    [403, 'api.context.permissions.app_error', FORBIDDEN],
  ])('words a %i %s from the save', async (status, id, want) => {
    routes = { ...post(), 'PUT /users/u1/preferences': mmError(status, id) };
    const r = await setup().call('save_post', { post_id: POST });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(want);
  });
});

describe('unsave_post', () => {
  test('deletes the flagged_post preference without reading the post or the membership', async () => {
    routes = { 'POST /users/u1/preferences/delete': () => ({ status: 'OK' }) };
    const r = await setup().call('unsave_post', { post_id: POST });
    expect(r).toEqual({ isError: false, text: `If the post was saved, it was removed from your saved posts.\npost_id: ${POST}` });
    expect(hits).toEqual(['POST /users/u1/preferences/delete']);
    expect(bodies['/users/u1/preferences/delete']).toEqual(FLAG);
  });
});

describe('pin_post and unpin_post', () => {
  test.each([
    ['pin_post', false, 'Pinned the post.'],
    ['pin_post', true, 'The post is already pinned.'],
    ['unpin_post', true, 'Unpinned the post.'],
    ['unpin_post', false, 'The post is not pinned.'],
  ])('%s on a post with is_pinned %s reports "%s" with the post and channel ids', async (name, pinned, head) => {
    routes = { ...post(pinned), [WRITE[name]]: () => ({ status: 'OK' }) };
    const r = await setup().call(name, { post_id: POST });
    expect(r).toEqual({ isError: false, text: `${head}\npost_id: ${POST}\nchannel_id: ${CH}` });
    expect(hits).toEqual([`GET /posts/${POST}`, `GET /channels/${CH}/members/me`, WRITE[name]]);
  });

  test.each(['pin_post', 'unpin_post'].flatMap((name) => [
    [name, 400, 'api.post.update_post.system_message.app_error', 'System messages cannot be pinned.'],
    [name, 400, 'api.post.patch_post.can_not_update_post_in_deleted.error', 'The pin state of posts in an archived channel cannot be changed.'],
    [name, 400, 'api.post.update_post.permissions_time_limit.app_error', 'the pin state of a post cannot be changed after some time has passed since it was posted'],
    [name, 403, 'api.context.permissions.app_error', 'You cannot change the pin state of this post (it was deleted right after the post was checked, you lost the permission to view it, or Mattermost had a temporary failure). If it was deleted, there is nothing to change. If you believe you have joined the channel, wait a moment and retry. If it persists, you may have been removed from the channel, or the read permission may have been removed in the server\'s permission settings; ask an administrator to check.'],
  ] as const))('%s words a %i %s', async (name, status, id, want) => {
    routes = { ...post(), [WRITE[name]]: mmError(status, id) };
    const r = await setup().call(name, { post_id: POST });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(want);
  });

  test.each(['pin_post', 'unpin_post'] as const)('%s leaves a 400 it has no wording for as Mattermost\'s own error', async (name) => {
    routes = { ...post(name === 'unpin_post'), [WRITE[name]]: mmError(400, 'api.post.patch_post.can_not_update_burn_on_read_post.error') };
    const r = await setup().call(name, { post_id: POST });
    expect(r).toEqual({ isError: true, text: 'Mattermost returned an error (400): m' });
  });
});

describe('the checks before save_post, pin_post and unpin_post', () => {
  test.each(CHECKED.flatMap((name) => [[name, 404, 'app.post.get.app_error', GONE], [name, 403, 'api.context.permissions.app_error', FORBIDDEN]] as const))(
    '%s stops at a %i %s from reading the post', async (name, status, id, want) => {
      routes = { [`GET /posts/${POST}`]: mmError(status, id) };
      const r = await setup().call(name, { post_id: POST });
      expect(r.isError).toBe(true);
      expect(r.text).toContain(want);
      expect(hits).toEqual([`GET /posts/${POST}`]);
    });

  const NOT_MEMBER: Record<string, string> = {
    save_post: 'You cannot save posts in a channel you have not joined. If it is a public channel that is not archived, you can join it with join_channel.',
    pin_post: 'You cannot pin posts in a channel you have not joined. If it is a public channel that is not archived, you can join it with join_channel.',
    unpin_post: 'You cannot unpin posts in a channel you have not joined. If it is a public channel that is not archived, you can join it with join_channel.',
  };
  test.each(CHECKED.flatMap((name) => [[name, 403], [name, 404]] as const))(
    '%s refuses a post of a channel the user has not joined (members/me %i)', async (name, status) => {
      routes = { ...post(), [`GET /channels/${CH}/members/me`]: mmError(status, status === 403 ? 'api.context.permissions.app_error' : 'app.channel.get_member.missing.app_error') };
      const r = await setup().call(name, { post_id: POST });
      expect(r).toEqual({ isError: true, text: status === 404 ? NOT_MEMBER[name] : `Could not check whether you have joined this channel (you have not joined, or Mattermost had a temporary failure). ${NOT_MEMBER[name]} If you believe you have joined the channel, wait a moment and retry. If it persists, you may have been removed from the channel, or the read permission may have been removed in the server's permission settings; ask an administrator to check.` });
      expect(hits).not.toContain(WRITE[name]);
    });
});
