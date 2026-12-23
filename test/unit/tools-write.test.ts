import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { setLocale } from '../../src/i18n/index.ts';
import { bodyCutNote } from '../../src/mcp/format.ts';
import { MAX_OPEN_UPLOAD_URLS, type Store } from '../../src/store.ts';
import { freezeCleanupClock, freezeCleanupDeadline, makeApp, SLOW, SLOW_TEST } from './helpers.ts';

type Route = (req: Request) => unknown;
let routes: Record<string, Route>;
let bodies: Record<string, unknown>;
let hits: string[];
let uploads: { query: URLSearchParams; type: string | null; bytes: Uint8Array }[];

beforeEach(() => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  routes = {};
  bodies = {};
  hits = [];
  uploads = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  setLocale('en');
});

type Rpc = { isError: boolean; text: string };

function setup() {
  const ctx = makeApp({}, async (input, init) => {
    const req = new Request(input, init);
    const path = new URL(req.url).pathname.replace('/api/v4', '');
    if (path === '/files') uploads.push({ query: new URL(req.url).searchParams, type: req.headers.get('content-type'), bytes: new Uint8Array(await req.clone().arrayBuffer()) });
    else if (req.method === 'POST' || req.method === 'PUT') bodies[path] = await req.clone().json();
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
  const tools = async (): Promise<{ name: string; description: string; annotations: Record<string, boolean> }[]> => (await rpc('tools/list', {})).result.tools;
  return { call, tools, store: ctx.store };
}

const POST = 'p'.repeat(26);
const mmError = (status: number, id: string) => () => Response.json({ id, message: 'm', status_code: status }, { status });
const ESCAPES = ['..', '.', 'a/b', '%2F', '../../posts/x', '%2e%2e'];
const EMOJI_HINT = 'Specify a standard emoji name (e.g. white_check_mark, +1) or a custom emoji name found with search_emoji';
const REACT_403 = 'You cannot react to this post (a post you cannot see, one that does not exist, or one in an archived channel)';

describe('add_reaction', () => {
  const ok = { 'POST /reactions': () => ({}) };

  test('the emoji argument points to search_emoji for custom emoji names', async () => {
    const t = (await setup().tools()).find((x) => x.name === 'add_reaction')! as unknown as { inputSchema: { properties: { emoji: { description: string } } } };
    expect(t.inputSchema.properties.emoji.description).toContain('Look up custom emoji names with search_emoji');
  });

  test('adds the caller\'s reaction to the post and reports the post_id and emoji name', async () => {
    routes = ok;
    const r = await setup().call('add_reaction', { post_id: POST, emoji: 'white_check_mark' });
    expect(r.isError).toBe(false);
    expect(hits).toEqual(['POST /reactions']);
    expect(bodies['/reactions']).toEqual({ user_id: 'u1', post_id: POST, emoji_name: 'white_check_mark' });
    expect(r.text).toContain(`post_id: ${POST}`);
    expect(r.text).toContain('white_check_mark');
  });

  test.each([
    ['  white_check_mark  ', 'white_check_mark'],
    [':white_check_mark:', 'white_check_mark'],
    [' :+1: ', '+1'],
    [': white_check_mark :', 'white_check_mark'],
    ['a'.repeat(64), 'a'.repeat(64)],
    ['Smile', 'Smile'],
  ])('normalises the emoji %j to %j before sending it', async (given, sent) => {
    routes = ok;
    expect((await setup().call('add_reaction', { post_id: POST, emoji: given })).isError).toBe(false);
    expect(bodies['/reactions']).toMatchObject({ emoji_name: sent });
  });

  test.each(['✅', '::white_check_mark::', 'a'.repeat(65), 'white check mark', '   ', '::'])('rejects the emoji %j with the emoji-name hint, without calling Mattermost', async (emoji) => {
    routes = ok;
    const r = await setup().call('add_reaction', { post_id: POST, emoji });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(EMOJI_HINT);
    expect(hits).toEqual([]);
  });

  test.each(ESCAPES)('rejects the post_id %j without calling Mattermost', async (post_id) => {
    routes = ok;
    const r = await setup().call('add_reaction', { post_id, emoji: 'smile' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('post_id');
    expect(hits).toEqual([]);
  });

  test('an unknown emoji name says the emoji does not exist and how to name one', async () => {
    routes = { 'POST /reactions': mmError(404, 'app.emoji.get_by_name.no_result') };
    const r = await setup().call('add_reaction', { post_id: POST, emoji: ':no_such:' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('There is no emoji "no_such"');
    expect(r.text).toContain(EMOJI_HINT);
  });

  test('a deleted post (404 app.post.get.app_error) is reported as a missing post, not as a missing emoji', async () => {
    routes = { 'POST /reactions': mmError(404, 'app.post.get.app_error') };
    const r = await setup().call('add_reaction', { post_id: POST, emoji: 'smile' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('The post was not found');
    expect(r.text).not.toContain('emoji');
  });

  test.each([
    [400, 'app.post.get.app_error'],
    [400, 'constructor'],
    [400, '__proto__'],
    [400, 'hasOwnProperty'],
  ])('an error whose status and id are not in the wording table (%i %s) stays a generic Mattermost error', async (status, id) => {
    routes = { 'POST /reactions': mmError(status, id) };
    const r = await setup().call('add_reaction', { post_id: POST, emoji: 'smile' });
    expect(r.isError).toBe(true);
    expect(r.text).toBe(`Mattermost returned an error (${status}): m`);
  });

  test('403 says the post cannot be reacted to, naming the possible causes', async () => {
    routes = { 'POST /reactions': mmError(403, 'api.context.permissions.app_error') };
    const r = await setup().call('add_reaction', { post_id: POST, emoji: 'smile' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(REACT_403);
  });

  test('an archived channel is reported as such, ahead of the generic 403 wording', async () => {
    routes = { 'POST /reactions': mmError(403, 'api.reaction.save.archived_channel.app_error') };
    const r = await setup().call('add_reaction', { post_id: POST, emoji: 'smile' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('archived');
    expect(r.text).not.toContain(REACT_403);
  });
});

describe('remove_reaction', () => {
  const path = (emoji: string) => `DELETE /users/u1/posts/${POST}/reactions/${emoji}`;

  test('removes only the caller\'s own reaction and says it was removed if it was there', async () => {
    routes = { [path('+1')]: () => ({ status: 'OK' }) };
    const r = await setup().call('remove_reaction', { post_id: POST, emoji: ':+1:' });
    expect(r.isError).toBe(false);
    expect(hits).toEqual([path('+1')]);
    expect(r.text).toContain('if it was there');
    expect(r.text).toContain(`post_id: ${POST}`);
    expect(r.text).toContain('+1');
  });

  test('drops spaces inside the colons of the emoji, as add_reaction does', async () => {
    routes = { [path('white_check_mark')]: () => ({ status: 'OK' }) };
    expect((await setup().call('remove_reaction', { post_id: POST, emoji: ': white_check_mark :' })).isError).toBe(false);
    expect(hits).toEqual([path('white_check_mark')]);
  });

  test.each(ESCAPES)('rejects the post_id %j without calling Mattermost', async (post_id) => {
    const r = await setup().call('remove_reaction', { post_id, emoji: 'smile' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('post_id');
    expect(hits).toEqual([]);
  });

  test.each(ESCAPES)('rejects the emoji %j without calling Mattermost', async (emoji) => {
    const r = await setup().call('remove_reaction', { post_id: POST, emoji });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(EMOJI_HINT);
    expect(hits).toEqual([]);
  });

  test('a deleted post (404 app.post.get.app_error) is reported as a missing post', async () => {
    routes = { [path('smile')]: mmError(404, 'app.post.get.app_error') };
    const r = await setup().call('remove_reaction', { post_id: POST, emoji: 'smile' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('The post was not found');
  });

  test('403 and an archived channel are worded, the archived one first', async () => {
    routes = { [path('smile')]: mmError(403, 'api.context.permissions.app_error') };
    const s = setup();
    expect((await s.call('remove_reaction', { post_id: POST, emoji: 'smile' })).text).toContain(REACT_403);
    routes = { [path('smile')]: mmError(403, 'api.reaction.delete.archived_channel.app_error') };
    const r = await s.call('remove_reaction', { post_id: POST, emoji: 'smile' });
    expect(r.text).toContain('archived');
    expect(r.text).not.toContain(REACT_403);
  });
});

test('add_reaction and remove_reaction are marked as non-read-only, non-destructive and idempotent', async () => {
  const list = await setup().tools();
  for (const name of ['add_reaction', 'remove_reaction']) {
    expect(list.find((t) => t.name === name)?.annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
  }
});


describe('edit_message and delete_message', () => {
  const CH = 'c'.repeat(26);
  const OTHER = 'o'.repeat(26);
  const mine = (over: Record<string, unknown> = {}) => ({
    id: POST, user_id: 'u1', channel_id: CH, root_id: '', message: 'old', create_at: 1, type: '', props: {}, reply_count: 0, ...over,
  });
  const GET_POST = `GET /posts/${POST}`;
  const PATCH = `PUT /posts/${POST}/patch`;
  const DELETE = `DELETE /posts/${POST}`;
  const writes = () => hits.filter((h) => !h.startsWith('GET '));
  const serve = (post: object, extra: Record<string, Route> = {}) => {
    routes = {
      [GET_POST]: () => post,
      [`GET /channels/${CH}`]: () => ({ id: CH, name: 'town', display_name: 'Town', team_id: 't1', type: 'O' }),
      'GET /teams/t1': () => ({ id: 't1', name: 'team-a' }),
      [PATCH]: () => mine({ message: 'new' }),
      [DELETE]: () => ({ status: 'OK' }),
      'GET /users/u1/teams/t1/drafts': () => null,
      ...extra,
    };
  };
  const edit = (s: ReturnType<typeof setup>, over: Record<string, unknown> = {}) => s.call('edit_message', { post_id: POST, message: 'new', ...over });
  const del = (s: ReturnType<typeof setup>) => s.call('delete_message', { post_id: POST });

  test.each([['edit_message', edit], ['delete_message', del]] as const)('%s keeps the channel\'s display name with a line break on one line', async (_, run) => {
    serve(mine(), { [`GET /channels/${CH}`]: () => ({ id: CH, name: 'town', display_name: 'To\nwn', team_id: 't1', type: 'O' }) });
    const r = await run(setup());
    expect(r.isError).toBe(false);
    expect(r.text).toContain(`Channel: channel_id: ${CH}, display name: To wn`);
  });

  describe('only the caller\'s own posts are edited or deleted', () => {
    test.each([
      ['another user\'s post', { user_id: 'u2' }, 'This is not your post'],
      ['the caller\'s webhook post', { props: { from_webhook: 'true' } }, 'webhook'],
      ['the caller\'s bot post', { props: { from_bot: 'true' } }, 'bot'],
      ['the caller\'s system message', { type: 'system_join_channel' }, 'This kind of post cannot be handled (type: system_join_channel)'],
      ['the caller\'s /me post', { type: 'me' }, 'This kind of post cannot be handled (type: me)'],
    ])('refuses %s, reading the post and sending neither PATCH nor DELETE', async (_, over, wording) => {
      serve(mine(over));
      const s = setup();
      for (const r of [await edit(s), await del(s)]) {
        expect(r.isError).toBe(true);
        expect(r.text).toContain(wording);
      }
      expect(hits).toEqual([GET_POST, GET_POST]);
    });

    test('accepts the caller\'s post made through an OAuth app, such as this MCP\'s send_message', async () => {
      serve(mine({ props: { from_oauth_app: 'true' } }));
      const s = setup();
      expect((await edit(s)).isError).toBe(false);
      expect((await del(s)).isError).toBe(false);
      expect(writes()).toEqual([PATCH, DELETE]);
    });

    test.each(ESCAPES)('rejects the post_id %j without calling Mattermost', async (post_id) => {
      serve(mine());
      const s = setup();
      for (const r of [await s.call('edit_message', { post_id, message: 'new' }), await s.call('delete_message', { post_id })]) {
        expect(r.isError).toBe(true);
        expect(r.text).toContain('post_id');
      }
      expect(hits).toEqual([]);
    });

    test('a post that no longer exists says it may have been deleted by the previous call', async () => {
      serve(mine(), { [GET_POST]: mmError(404, 'app.post.get.app_error') });
      const s = setup();
      for (const r of [await edit(s), await del(s)]) {
        expect(r.isError).toBe(true);
        expect(r.text).toContain('The post was not found. It may have been deleted by the previous call');
      }
      expect(writes()).toEqual([]);
    });
  });

  describe('edit_message', () => {
    test('the message argument says to reread the post with get_post, drop the 2-space indent, and leave a cut post to the Mattermost screen', async () => {
      const t = (await setup().tools()).find((x) => x.name === 'edit_message')! as unknown as { description: string; inputSchema: { properties: { message: { description: string } } } };
      const d = t.inputSchema.properties.message.description;
      for (const s of ['first reread the post with get_post', 'remove the 2-space indent', 'do not rewrite from the output']) expect(d).toContain(s);
      // Not a literal: a changed limit or note would otherwise leave this guidance quoting a note get_post no longer writes.
      expect(d).toContain(`"${bodyCutNote()}"`);
      expect(d).toContain('ask the user to edit it in Mattermost');
      expect(t.description).toBe('Edit the text of your own post. Mentions added by an edit do not notify.');
    });

    test.each([
      ['en', 'What the read tools return leaves out characters that are not displayed and kanji variant selectors'],
      ['ja', '読み取りの出力は、絵文字や綴りに要るもののほかは、表示されない文字と漢字の異体字の指定を含まないので、書き写すとそれらは消えます。'],
    ] as const)('the message argument says what copying from the output loses (%s)', async (locale, note) => {
      setLocale(locale);
      const t = (await setup().tools()).find((x) => x.name === 'edit_message')! as unknown as { inputSchema: { properties: { message: { description: string } } } };
      expect(t.inputSchema.properties.message.description).toContain(note);
    });

    test('the message argument quotes the note get_post writes in the locale set when the tools are registered', async () => {
      setLocale('ja');
      const t = (await setup().tools()).find((x) => x.name === 'edit_message')! as unknown as { inputSchema: { properties: { message: { description: string } } } };
      expect(t.inputSchema.properties.message.description).toContain('本文を 4000 文字で切りました');
    });

    test('replaces only the message through the patch API and reports the post_id, channel and permalink', async () => {
      serve(mine({ is_pinned: true }));
      const r = await edit(setup());
      expect(r.isError).toBe(false);
      expect(writes()).toEqual([PATCH]);
      expect(bodies[`/posts/${POST}/patch`]).toEqual({ message: 'new' });
      expect(r.text).toContain(`post_id: ${POST}`);
      expect(r.text).toContain('Town');
      expect(r.text).toContain(`https://mm.example/team-a/pl/${POST}`);
    });

    test('says mentions added by the edit are not notified', async () => {
      serve(mine());
      expect((await edit(setup())).text).toContain('Mentions added by an edit do not notify');
    });

    test.each(['   ', ' \n\t '])('refuses a whitespace-only message %j, pointing to delete_message, without calling Mattermost', async (message) => {
      serve(mine());
      const r = await edit(setup(), { message });
      expect(r.isError).toBe(true);
      expect(r.text).toContain('delete_message');
      expect(hits).toEqual([]);
    });

    test('accepts a 16383-character message and refuses a 16384-character one without calling Mattermost', async () => {
      serve(mine());
      const s = setup();
      expect((await edit(s, { message: 'a'.repeat(16383) })).isError).toBe(false);
      hits = [];
      expect((await edit(s, { message: 'a'.repeat(16384) })).isError).toBe(true);
      expect(hits).toEqual([]);
    });

    test.each([
      ['the edit time limit has passed', 'api.post.update_post.permissions_time_limit.app_error', 'The time allowed for editing has passed'],
      ['the channel is archived', 'api.post.patch_post.can_not_update_post_in_deleted.error', 'archived'],
    ])('when %s, says so', async (_, id, wording) => {
      serve(mine(), { [PATCH]: mmError(400, id) });
      const r = await edit(setup());
      expect(r.isError).toBe(true);
      expect(r.text).toContain(wording);
    });
  });

  describe('delete_message', () => {
    test('deletes the caller\'s post and reports the post_id and channel', async () => {
      serve(mine());
      const r = await del(setup());
      expect(r.isError).toBe(false);
      expect(writes()).toEqual([DELETE]);
      expect(r.text).toContain(`post_id: ${POST}`);
      expect(r.text).toContain('Town');
    });

    test('refuses a thread root that has replies, pointing to the Mattermost UI, without sending DELETE', async () => {
      serve(mine({ root_id: '', reply_count: 2 }));
      const r = await del(setup());
      expect(r.isError).toBe(true);
      expect(r.text).toContain('replies');
      expect(r.text).toContain('Mattermost screen');
      expect(hits).toEqual([GET_POST]);
    });

    test('deletes the caller\'s reply even though Mattermost reports the whole thread\'s reply_count on it', async () => {
      serve(mine({ root_id: OTHER, reply_count: 3 }));
      const r = await del(setup());
      expect(r.isError).toBe(false);
      expect(writes()).toEqual([DELETE]);
    });

    test.each([
      ['has no reply_count', { reply_count: undefined }],
      ['has a non-numeric reply_count', { reply_count: '2' }],
      ['has no root_id and no reply_count', { root_id: undefined, reply_count: undefined }],
      ['has no root_id and replies', { root_id: undefined, reply_count: 1 }],
    ])('refuses a post that %s, treating it as a thread root that may have replies, without sending DELETE', async (_, over) => {
      serve(mine(over));
      const r = await del(setup());
      expect(r.isError).toBe(true);
      expect(r.text).toContain('Mattermost screen');
      expect(hits).toEqual([GET_POST]);
    });

    test('an archived channel is reported as such', async () => {
      serve(mine(), { [DELETE]: mmError(400, 'api.post.delete_post.can_not_delete_post_in_deleted.error') });
      const r = await del(setup());
      expect(r.isError).toBe(true);
      expect(r.text).toContain('archived');
    });

    test('a post deleted between the check and DELETE says it may have been deleted by the previous call', async () => {
      serve(mine(), { [DELETE]: mmError(404, 'app.post.get.app_error') });
      const r = await del(setup());
      expect(r.isError).toBe(true);
      expect(r.text).toContain('It may have been deleted by the previous call');
    });
  });

  describe('send_message\'s duplicate guard no longer treats the post as already sent', () => {
    const send = (s: ReturnType<typeof setup>, message: string) => s.call('send_message', { channel: CH, message });
    const POSTS = 'POST /posts';
    const sent = () => hits.filter((h) => h === POSTS).length;

    test('after delete_message, sending the same body again posts it', async () => {
      serve(mine(), { [POSTS]: () => mine() });
      const s = setup();
      expect((await send(s, 'old')).isError).toBe(false);
      expect((await del(s)).isError).toBe(false);
      const r = await send(s, 'old');
      expect(r.text).toContain('Posted');
      expect(sent()).toBe(2);
    });

    test.each([
      ['the post lookup', GET_POST],
      ['DELETE', DELETE],
    ])('after a retried delete_message gets 404 from %s because the first DELETE went through, sending the same body again posts it', async (_, route) => {
      serve(mine(), { [POSTS]: () => mine(), [route]: mmError(404, 'app.post.get.app_error') });
      const s = setup();
      expect((await send(s, 'old')).isError).toBe(false);
      expect((await del(s)).isError).toBe(true);
      const r = await send(s, 'old');
      expect(r.text).toContain('Posted');
      expect(sent()).toBe(2);
    });

    test('a refused delete_message keeps send_message\'s duplicate guard, since the post is still there', async () => {
      serve(mine(), { [POSTS]: () => mine(), [DELETE]: mmError(400, 'api.post.delete_post.can_not_delete_post_in_deleted.error') });
      const s = setup();
      expect((await send(s, 'old')).isError).toBe(false);
      expect((await del(s)).isError).toBe(true);
      expect((await send(s, 'old')).text).toContain('The same body was posted just before');
      expect(sent()).toBe(1);
    });

    test('after edit_message, sending the original body again posts it', async () => {
      serve(mine(), { [POSTS]: () => mine() });
      const s = setup();
      expect((await send(s, 'old')).isError).toBe(false);
      expect((await edit(s)).isError).toBe(false);
      const r = await send(s, 'old');
      expect(r.text).toContain('Posted');
      expect(sent()).toBe(2);
    });
  });

  test('both are marked destructive and idempotent, and delete_message tells the client to confirm with the user', async () => {
    const list = await setup().tools();
    for (const name of ['edit_message', 'delete_message']) {
      expect(list.find((t) => t.name === name)?.annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    }
    const d = list.find((t) => t.name === 'delete_message')!.description;
    expect(d).toContain('cannot be undone');
    expect(d).toContain('confirm with the user');
  });
});

describe('save_draft', () => {
  const CH = 'c'.repeat(26);
  const ROOT = 'r'.repeat(26);
  const OTHER = 'o'.repeat(26);
  const PREF = 'GET /users/me/preferences/advanced_settings/name/sync_drafts';
  const LIST = 'GET /users/u1/teams/t1/drafts';
  const SAVE = 'POST /drafts';
  const SYNC_OFF = 'Settings > Advanced';
  const LEFT_BEHIND = 'Sending the same body as this draft with send_message deletes the draft after posting (it is not deleted if files were attached to the draft on the screen)';
  const writes = () => hits.filter((h) => !h.startsWith('GET '));
  const draft = (over: Record<string, unknown> = {}) => ({ user_id: 'u1', channel_id: CH, root_id: '', message: 'mine', create_at: 1, update_at: 1, ...over });
  const serve = (extra: Record<string, Route> = {}) => {
    routes = {
      [`GET /channels/${CH}`]: () => ({ id: CH, name: 'town', display_name: 'Town', team_id: 't1', type: 'O' }),
      'GET /teams/t1': () => ({ id: 't1', name: 'team-a' }),
      [`GET /posts/${ROOT}`]: () => ({ id: ROOT, channel_id: CH, root_id: '', user_id: 'u2', message: 'root', create_at: 1 }),
      [PREF]: mmError(400, 'app.preference.get.app_error'),
      [LIST]: () => null,
      [SAVE]: () => new Response('{}', { status: 201, headers: { 'content-type': 'application/json' } }),
      ...extra,
    };
  };
  const save = (over: Record<string, unknown> = {}) => setup().call('save_draft', { channel: CH, message: 'hello', ...over });

  test('keeps the destination\'s display name with a line break on one line', async () => {
    serve({ [`GET /channels/${CH}`]: () => ({ id: CH, name: 'town', display_name: 'To\nwn', team_id: 't1', type: 'O' }) });
    const r = await save();
    expect(r.isError).toBe(false);
    expect(r.text).toContain(`Destination: channel_id: ${CH}, display name: To wn`);
  });

  describe('saving', () => {
    test('saves a channel draft and says it is in the input box, that the user sends it, and to reopen the channel if it was open', async () => {
      serve();
      const r = await save();
      expect(r.isError).toBe(false);
      expect(hits).toEqual([PREF, `GET /channels/${CH}`, 'GET /teams/t1', LIST, SAVE]);
      expect(bodies['/drafts']).toEqual({ channel_id: CH, root_id: '', message: 'hello' });
      expect(r.text).toContain('input box');
      expect(r.text).toContain('The user must send it');
      expect(r.text).toContain(`Destination: channel_id: ${CH}, display name: Town`);
      expect(r.text).toContain('reopen the channel');
      expect(r.text).toContain('replaces this draft');
      expect(r.text).toContain(LEFT_BEHIND);
    });

    test('saves a reply draft after checking the root post, saying only that it was saved as a draft', async () => {
      serve();
      const r = await save({ root_id: ROOT });
      expect(r.isError).toBe(false);
      expect(hits).toEqual([PREF, `GET /channels/${CH}`, 'GET /teams/t1', `GET /posts/${ROOT}`, LIST, SAVE]);
      expect(bodies['/drafts']).toEqual({ channel_id: CH, root_id: ROOT, message: 'hello' });
      expect(r.text).toContain('Saved as a draft');
      expect(r.text).toContain(`reply to post_id: ${ROOT}`);
      expect(r.text).toContain(LEFT_BEHIND);
      expect(r.text).toContain('The user must send it');
      expect(r.text).not.toContain('input box');
      expect(r.text).not.toContain('reopen');
    });

    test('a draft list of null (no drafts at all) is treated as empty', async () => {
      serve({ [LIST]: () => null });
      expect((await save()).isError).toBe(false);
      expect(writes()).toEqual([SAVE]);
    });

    test('drafts for another channel or another thread do not count as an existing draft', async () => {
      serve({ [LIST]: () => [draft({ channel_id: OTHER }), draft({ root_id: ROOT })] });
      expect((await save()).isError).toBe(false);
      expect(writes()).toEqual([SAVE]);
    });

    test('for a DM, checks the draft list of the caller\'s first team, since DM drafts appear in every team\'s list', async () => {
      serve({
        [`GET /channels/${CH}`]: () => ({ id: CH, name: 'u1__u2', display_name: '', team_id: '', type: 'D' }),
        'GET /users/me/teams': () => [{ id: 't9', name: 'team-z' }, { id: 't1', name: 'team-a' }],
        'GET /users/u1/teams/t9/drafts': () => [draft({ message: 'dm draft' })],
      });
      const r = await save();
      expect(r.isError).toBe(true);
      expect(r.text).toContain('dm draft');
      expect(hits).toContain('GET /users/u1/teams/t9/drafts');
      expect(hits).not.toContain(LIST);
      expect(writes()).toEqual([]);
    });

    test('accepts a 16383-character message and refuses a 16384-character one without calling Mattermost', async () => {
      serve();
      expect((await save({ message: 'a'.repeat(16383) })).isError).toBe(false);
      hits = [];
      expect((await save({ message: 'a'.repeat(16384) })).isError).toBe(true);
      expect(hits).toEqual([]);
    });
  });

  describe('an existing draft is not overwritten unless asked', () => {
    test('says a quoted draft over 200 characters is cut and heads it as the first 200 characters, heads a shorter one as the whole draft, and gives no indent note for a one-line draft', async () => {
      serve({ [LIST]: () => [draft({ message: 'a'.repeat(201) })] });
      const r = await save();
      expect(r.text).toContain('The existing draft is over 200 characters, so only its beginning is shown. Copying it would lose the rest; tell the user to append in the Mattermost screen.');
      expect(r.text).not.toContain('indented');
      expect(r.text).toMatch(new RegExp(`Existing draft \\(first 200 characters\\): a{200}$`));
      serve({ [LIST]: () => [draft({ message: 'a'.repeat(200) })] });
      const whole = (await save()).text;
      expect(whole).not.toContain('over 200 characters');
      expect(whole).toMatch(new RegExp(`Existing draft \\(whole\\): a{200}$`));
    });

    test('counts the 200 characters of a quoted draft by grapheme, so an emoji of several code points is neither split nor counted as several', async () => {
      const family = '👨‍👩‍👧';
      serve({ [LIST]: () => [draft({ message: family.repeat(200) })] });
      const whole = (await save()).text;
      expect(whole).not.toContain('over 200 characters');
      expect(whole.endsWith(`Existing draft (whole): ${family.repeat(200)}`)).toBe(true);
      serve({ [LIST]: () => [draft({ message: family.repeat(201) })] });
      const cut = (await save()).text;
      expect(cut).toContain('over 200 characters');
      expect(cut.endsWith(`Existing draft (first 200 characters): ${family.repeat(200)}`)).toBe(true);
    });

    test('a different existing draft is kept, quoting its first 200 characters, without sending POST /drafts', async () => {
      serve({ [LIST]: () => [draft({ message: 'a'.repeat(200) + 'B'.repeat(50) })] });
      const r = await save();
      expect(r.isError).toBe(true);
      expect(r.text).toContain('a'.repeat(200));
      expect(r.text).not.toContain('B');
      expect(r.text).toContain('overwrite');
      expect(r.text).toContain('attachments, priority and burn-on-read are lost too');
      expect(writes()).toEqual([]);
    });

    test.each([
      ['en', 'The quote below leaves out characters that are not displayed and kanji variant selectors'],
      ['ja', '下の引用は、絵文字や綴りに要るもののほかは、表示されない文字と漢字の異体字の指定を含まないので、書き写すとそれらは消えます。'],
    ] as const)('says what copying the quote loses even for a one-line draft (%s)', async (locale, note) => {
      setLocale(locale);
      serve({ [LIST]: () => [draft()] });
      const r = await save();
      expect(r.isError).toBe(true);
      expect(r.text).toContain(note);
      expect(r.text.endsWith(': mine')).toBe(true);
    });

    test('a draft that differs only in characters that are not displayed is still a different one', async () => {
      serve({ [LIST]: () => [draft({ message: 'hel\u200blo' })] });
      const r = await save();
      expect(r.isError).toBe(true);
      expect(r.text).toContain('A draft with a different body exists');
      expect(hits).not.toContain(SAVE);
    });

    test('indents the later lines of the quoted draft, so none passes for a line of the answer', async () => {
      serve({ [LIST]: () => [draft({ message: 'old\nChannel: fake\n\nmore' })] });
      const r = await save();
      expect(r.text).toContain('\nExisting draft (whole): old\n    Channel: fake\n    \n    more');
      expect(r.text).toContain('CRLF and CR line breaks are normalized to LF, and separators such as vertical tab and U+2028 are shown as line breaks');
      expect(r.text).toContain('remove the 4 leading spaces from lines 2 and later.\nExisting draft (whole): ');
      expect(r.text).not.toContain('over 200 characters');
    });

    test('overwrite: true replaces a different existing draft', async () => {
      serve({ [LIST]: () => [draft({ message: 'old' })] });
      expect((await save({ overwrite: true })).isError).toBe(false);
      expect(writes()).toEqual([SAVE]);
    });

    test.each([false, true])('an existing draft with the same message is reported as already there without sending POST /drafts (overwrite: %s)', async (overwrite) => {
      serve({ [LIST]: () => [draft({ message: 'hello' })] });
      const r = await save({ overwrite });
      expect(r.isError).toBe(false);
      expect(r.text).toContain('The same draft exists');
      expect(r.text).toContain(LEFT_BEHIND);
      expect(writes()).toEqual([]);
    });

    test('an existing reply draft is matched by both channel and root_id', async () => {
      serve({ [LIST]: () => [draft({ message: 'other' }), draft({ root_id: ROOT, message: 'thread draft' })] });
      const r = await save({ root_id: ROOT });
      expect(r.isError).toBe(true);
      expect(r.text).toContain('thread draft');
      expect(writes()).toEqual([]);
    });
  });

  describe('root_id', () => {
    test.each(ESCAPES)('rejects the root_id %j without calling Mattermost', async (root_id) => {
      serve();
      const r = await save({ root_id });
      expect(r.isError).toBe(true);
      expect(r.text).toContain('root_id');
      expect(hits).toEqual([]);
    });

    test.each([
      ['in another channel', { channel_id: OTHER }, 'is not in the channel'],
      ['that is itself a reply', { root_id: OTHER }, 'is a reply'],
    ])('refuses a root post %s without sending POST /drafts', async (_, over, wording) => {
      serve({ [`GET /posts/${ROOT}`]: () => ({ id: ROOT, channel_id: CH, root_id: '', ...over }) });
      const r = await save({ root_id: ROOT });
      expect(r.isError).toBe(true);
      expect(r.text).toContain(wording);
      expect(writes()).toEqual([]);
    });

    test('a root post that does not exist (404) says it was not found', async () => {
      serve({ [`GET /posts/${ROOT}`]: mmError(404, 'app.post.get.app_error') });
      const r = await save({ root_id: ROOT });
      expect(r.isError).toBe(true);
      expect(r.text).toContain('was not found');
      expect(writes()).toEqual([]);
    });

    test('a root post the caller cannot see (403) says so, not that drafts cannot be saved', async () => {
      serve({ [`GET /posts/${ROOT}`]: mmError(403, 'api.context.permissions.app_error') });
      const r = await save({ root_id: ROOT });
      expect(r.isError).toBe(true);
      expect(r.text).toContain('You cannot view');
      expect(r.text).not.toContain('permission to save a draft');
      expect(writes()).toEqual([]);
    });
  });

  describe('the caller\'s draft sync setting', () => {
    test('refuses without saving when the caller has turned draft sync off, pointing to the setting', async () => {
      serve({ [PREF]: () => ({ user_id: 'u1', category: 'advanced_settings', name: 'sync_drafts', value: 'false' }) });
      const r = await save();
      expect(r.isError).toBe(true);
      expect(r.text).toContain('sync');
      expect(r.text).toContain(SYNC_OFF);
      expect(writes()).toEqual([]);
    });

    test('saves when the setting is true', async () => {
      serve({ [PREF]: () => ({ user_id: 'u1', category: 'advanced_settings', name: 'sync_drafts', value: 'true' }) });
      expect((await save()).isError).toBe(false);
      expect(writes()).toEqual([SAVE]);
    });

    test('saves when the setting is absent (400 app.preference.get.app_error), since absent means on', async () => {
      serve({ [PREF]: mmError(400, 'app.preference.get.app_error') });
      expect((await save()).isError).toBe(false);
      expect(writes()).toEqual([SAVE]);
    });

    test.each([
      [404, 'app.preference.get.app_error'],
      [400, 'other.id'],
      [403, 'api.context.permissions.app_error'],
      [500, 'x'],
    ])('does not save when the setting cannot be read (%i %s)', async (status, id) => {
      serve({ [PREF]: mmError(status, id) });
      const r = await save();
      expect(r.isError).toBe(true);
      expect(writes()).toEqual([]);
    });
  });

  describe('Mattermost errors', () => {
    test.each([
      ['draft sync is disabled on the server (501)', SAVE, 501, 'api.drafts.disabled.app_error', 'Draft sync is disabled on this server'],
      ['draft sync is disabled, seen on the list (501)', LIST, 501, 'api.drafts.disabled.app_error', 'Draft sync is disabled on this server'],
      ['the caller may not post there (403)', SAVE, 403, 'api.context.permissions.app_error', 'You do not have permission to save a draft in this channel'],
      ['the channel is archived', SAVE, 400, 'api.draft.create_draft.can_not_draft_to_deleted.error', 'archived'],
    ])('when %s, says so', async (_, route, status, id, wording) => {
      serve({ [route]: mmError(status, id) });
      const r = await save();
      expect(r.isError).toBe(true);
      expect(r.text).toContain(wording);
    });
  });

  test('is marked destructive and idempotent, says that sending the same text with send_message clears the draft, and overwrite warns that attachments, priority and burn-on-read are lost too', async () => {
    const list = await setup().tools() as unknown as { name: string; description: string; annotations: object; inputSchema: { properties: Record<string, { description?: string }> } }[];
    const t = list.find((x) => x.name === 'save_draft')!;
    expect(t.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    expect(t.description).toContain('Sending the same message with send_message deletes the draft after posting');
    const d = t.inputSchema.properties.overwrite.description!;
    expect(d).toContain('attachments, priority and burn-on-read setting are lost too');
  });
});

describe('the destination line of send_message and prepare_upload', () => {
  const CH = 'c'.repeat(26);
  const serve = (displayName: string) => {
    routes = {
      [`GET /channels/${CH}`]: () => ({ id: CH, name: 'town', display_name: displayName, team_id: 't1', type: 'O' }),
      'GET /teams/t1': () => ({ id: 't1', name: 'team-a' }),
      'POST /posts': () => ({ id: POST, user_id: 'u1', channel_id: CH, root_id: '', message: 'm', create_at: 1 }),
      'GET /users/u1/teams/t1/drafts': () => null,
    };
  };

  test.each([
    ['send_message', { channel: CH, message: 'm' }],
    ['prepare_upload', { channel: CH }],
  ])('%s keeps the destination\'s display name with a line break on one line', async (name, args) => {
    serve('To\nwn');
    const r = await setup().call(name, args);
    expect(r.isError).toBe(false);
    expect(r.text).toContain(`Destination: channel_id: ${CH}, display name: To wn`);
  });

  test('send_message sends the message as given, with characters that are not displayed', async () => {
    serve('Town');
    const message = 'a\u200bb 辻\u{e0100} c\u00add\r\n';
    expect((await setup().call('send_message', { channel: CH, message })).isError).toBe(false);
    expect((bodies['/posts'] as { message: string }).message).toBe(message);
  });

  test('send_message puts the real channel_id before a display name written as a fake one', async () => {
    serve('x (channel_id: fake)');
    const r = await setup().call('send_message', { channel: CH, message: 'm' });
    expect(r.text).toContain(`Destination: channel_id: ${CH}, display name: x (channel_id: fake)`);
  });
});

describe('send_message with files', () => {
  const CH = 'c'.repeat(26);
  const UPLOAD = 'POST /files';
  const serve = (extra: Record<string, Route> = {}) => {
    let n = 0;
    routes = {
      [`GET /channels/${CH}`]: () => ({ id: CH, name: 'town', display_name: 'Town', team_id: 't1', type: 'O' }),
      'GET /teams/t1': () => ({ id: 't1', name: 'team-a' }),
      [UPLOAD]: () => Response.json({ file_infos: [{ id: `f${String(n++).padStart(25, '0')}` }] }, { status: 201 }),
      'POST /posts': () => ({ id: POST, user_id: 'u1', channel_id: CH, root_id: '', message: 'm', create_at: 1, file_ids: (bodies['/posts'] as { file_ids?: string[] }).file_ids }),
      'GET /users/u1/teams/t1/drafts': () => null,
      ...extra,
    };
  };
  const send = (files: unknown, over: Record<string, unknown> = {}) => setup().call('send_message', { channel: CH, message: 'm', files, ...over });
  const KiB128 = 128 * 1024;

  test('a root_id with a space or a zero-width character at its edges reaches Mattermost without them', async () => {
    const ROOT = 'r'.repeat(26);
    serve({ [`GET /posts/${ROOT}`]: () => ({ id: ROOT, channel_id: CH, root_id: '', user_id: 'u2', message: 'root', create_at: 1 }) });
    const r = await setup().call('send_message', { channel: CH, message: 'm', root_id: `\u200b${ROOT} ` });
    expect(r.isError).toBe(false);
    expect((bodies['/posts'] as { root_id: string }).root_id).toBe(ROOT);
  });

  test('sends content_text as its UTF-8 bytes and content_base64 as the decoded bytes, each as an octet-stream named by filename', async () => {
    serve();
    const r = await send([{ name: '図 1.svg', content_text: '<svg>日本</svg>' }, { name: 'b.bin', content_base64: 'AAH/' }]);
    expect(r.isError).toBe(false);
    expect(hits).toEqual([`GET /channels/${CH}`, 'GET /teams/t1', UPLOAD, UPLOAD, 'POST /posts', 'GET /users/u1/teams/t1/drafts']);
    expect(r.text).not.toContain('draft');
    expect(uploads.map((u) => [u.query.get('channel_id'), u.query.get('filename'), u.type, [...u.bytes]])).toEqual([
      [CH, '図 1.svg', 'application/octet-stream', [...Buffer.from('<svg>日本</svg>', 'utf8')]],
      [CH, 'b.bin', 'application/octet-stream', [0, 1, 255]],
    ]);
    expect(bodies['/posts']).toMatchObject({ channel_id: CH, message: 'm', file_ids: [`f${'0'.repeat(25)}`, `f${'0'.repeat(24)}1`] });
  });

  test('accepts 5 files totalling exactly 128KiB', async () => {
    serve();
    const r = await send([1, 2, 3, 4].map((i) => ({ name: `${i}.txt`, content_text: 'a' })).concat([{ name: '5.txt', content_text: 'a'.repeat(KiB128 - 4) }]));
    expect(r.isError).toBe(false);
    expect(uploads).toHaveLength(5);
  });

  test.each([
    ['no files', []],
    ['6 files', Array.from({ length: 6 }, (_, i) => ({ name: `${i}.txt`, content_text: 'a' }))],
    ['an empty name', [{ name: '', content_text: 'a' }]],
    ['a name of 101 characters', [{ name: 'a'.repeat(101), content_text: 'a' }]],
    ['a name with /', [{ name: 'a/b.txt', content_text: 'a' }]],
    ['a name with \\', [{ name: 'a\\b.txt', content_text: 'a' }]],
    ['a name with a newline', [{ name: 'a\nb.txt', content_text: 'a' }]],
    ['a name with DEL', [{ name: 'a\u007fb.txt', content_text: 'a' }]],
    ['a name with a C1 control', [{ name: 'a\u0085b.txt', content_text: 'a' }]],
    ['both content_text and content_base64', [{ name: 'a.txt', content_text: 'a', content_base64: 'YQ==' }]],
    ['neither content_text nor content_base64', [{ name: 'a.txt' }]],
    ['an empty content_text', [{ name: 'a.txt', content_text: '' }]],
    ['an empty content_base64', [{ name: 'a.txt', content_base64: '' }]],
    ['texts totalling 128KiB + 1 byte', [{ name: 'a.txt', content_text: 'a'.repeat(KiB128 - 1) }, { name: 'b.txt', content_text: 'é' }]],
    ['base64 decoding to 128KiB + 1 byte', [{ name: 'a.bin', content_base64: Buffer.alloc(KiB128 + 1).toString('base64') }]],
  ])('refuses %s without calling Mattermost', async (_, files) => {
    serve();
    const r = await send(files);
    expect(r.isError).toBe(true);
    expect(hits).toEqual([]);
  });

  test('the refusal tells the size limit and where to go instead', async () => {
    serve();
    const r = await send([{ name: 'a.txt', content_text: 'a'.repeat(KiB128 + 1) }]);
    expect(r.text).toContain('128KiB');
    expect(r.text).toContain('follow the prepare_upload description');
  });

  test.each([
    ['a data URL', 'data:image/png;base64,iVBORw0KGgo='],
    ['base64url characters', 'AA-_'],
    ['a length that is not a multiple of 4', 'AAH'],
    ['a newline inside', 'AAAA\nAAAA'],
    ['padding in the middle', 'AA==AAAA'],
    ['three padding characters', 'A==='],
    ['non-canonical trailing bits', 'AB=='],
  ])('refuses content_base64 with %s without calling Mattermost', async (_, content_base64) => {
    serve();
    const r = await send([{ name: 'a.bin', content_base64 }]);
    expect(r.isError).toBe(true);
    expect(r.text).toContain('base64');
    expect(hits).toEqual([]);
  });

  test('refuses a message longer than 16383 characters without calling Mattermost', async () => {
    serve();
    const r = await setup().call('send_message', { channel: CH, message: 'a'.repeat(16384) });
    expect(r.isError).toBe(true);
    expect(hits).toEqual([]);
  });

  test.each([
    [400, 'api.file.upload_file.large_image_detailed.app_error', 'the image has too many pixels'],
    [413, 'api.file.upload_file.too_large_detailed.app_error', 'is too large to attach'],
  ])('an upload refused with %i %s is worded with the file name, and nothing is posted', async (status, id, wording) => {
    serve({ [UPLOAD]: mmError(status, id) });
    const r = await send([{ name: 'huge.png', content_text: 'a' }]);
    expect(r.isError).toBe(true);
    expect(r.text).toContain(wording);
    expect(r.text).toContain('huge.png');
    expect(hits).not.toContain('POST /posts');
  });

  test('file contents and names do not appear in the logs', async () => {
    serve();
    await send([{ name: 'secret-name.txt', content_text: 'secret-text' }, { name: 'b.bin', content_base64: Buffer.from('secret-bytes').toString('base64') }]);
    const logged = vi.mocked(process.stdout.write).mock.calls.map((c) => String(c[0])).join('');
    expect(logged).toContain('/files');
    for (const s of ['secret-name', 'secret-text', 'secret-bytes', Buffer.from('secret-bytes').toString('base64')]) expect(logged).not.toContain(s);
  });

  test('the tool names both ways to attach', async () => {
    const t = (await setup().tools()).find((x) => x.name === 'send_message')!;
    expect(t.description).toContain('files (content inline) or file_ids (from prepare_upload)');
  });

  test('files gives its two forms and limits, and takes only files whose content can be read and fits', async () => {
    const t = (await setup().tools()).find((x) => x.name === 'send_message')! as unknown as { inputSchema: { properties: { files: { description: string } } } };
    const d = t.inputSchema.properties.files.description;
    for (const s of ['content_text', 'content_base64', 'Pass only files whose content you can read and that total at most 128KiB']) expect(d).toContain(s);
  });

  test('files allows content_base64 for a file attached to the chat only when code execution can read it, keeps content_text away from text that needs its original encoding, and sends other files on the PC to prepare_upload', async () => {
    const t = (await setup().tools()).find((x) => x.name === 'send_message')! as unknown as { inputSchema: { properties: { files: { description: string } } } };
    const d = t.inputSchema.properties.files.description;
    expect(d).toContain('A file attached to the chat may go as content_base64 only when code execution can read its bytes');
    expect(d).toContain("A client that cannot run commands on the user's PC may also send a text file from the PC as content_text");
    expect(d).toContain('or the original encoding or BOM likely matters (e.g. a CSV from Excel), do not use content_text');
    expect(d).toContain("any other file on the user's PC, follow the prepare_upload description");
  });

  test('prepare_upload asks for the user\'s confirmation before curl, asks for the path of a file without one, and points clients that cannot run commands to save_draft', async () => {
    const t = (await setup().tools()).find((x) => x.name === 'prepare_upload')!;
    expect(t.description).toContain('Before running curl, show the user the file paths and the destination and get confirmation');
    expect(t.description).toContain('save the text with save_draft and tell the user to attach the files in Mattermost');
    expect(t.description).toContain('For a file without a known path (such as an image pasted into Claude Code), ask the user for the path');
    expect(t.description).toContain('For clients that cannot run commands (claude.ai, ...) and files without a path');
  });

  test('file_ids of send_message takes files uploaded to the same channel within 24 hours', async () => {
    const t = (await setup().tools()).find((x) => x.name === 'send_message')! as unknown as { inputSchema: { properties: { file_ids: { description: string } } } };
    for (const s of ['destination channel', '24 hours']) expect(t.inputSchema.properties.file_ids.description).toContain(s);
  });

  test('the draft cleanup\'s 5-second deadline reaches the Mattermost requests, and running past it leaves the post a success', async () => {
    const ac = new AbortController();
    freezeCleanupDeadline(ac.signal);
    serve({
      'GET /users/u1/teams/t1/drafts': (req) => new Promise((_, reject) => req.signal.addEventListener('abort', () => reject(req.signal.reason))),
    });
    const sending = setup().call('send_message', { channel: CH, message: 'm' });
    await vi.waitFor(() => expect(hits).toContain('GET /users/u1/teams/t1/drafts'), SLOW);
    ac.abort(new DOMException('timed out', 'TimeoutError'));
    const r = await sending;
    expect(r.isError).toBe(false);
    expect(r.text).toContain('Posted.');
    expect(r.text).toContain('The draft with the same body could not be checked or deleted');
  }, SLOW_TEST);
});

describe('a DM not opened yet', { timeout: SLOW_TEST }, () => {
  const CAROL = 'k'.repeat(26);
  const OTHER_CH = 'c'.repeat(26);
  const NEW_DM = 'n'.repeat(26);
  const ROOT = 'r'.repeat(26);
  const FILE = 'f'.repeat(26);
  const CREATE = 'POST /channels/direct';
  const PREF = 'GET /users/me/preferences/advanced_settings/name/sync_drafts';
  const serve = () => {
    routes = {
      'GET /users/me/teams': () => [{ id: 't1', name: 'team-a' }],
      'GET /users/username/carol': () => ({ id: CAROL, username: 'carol', delete_at: 0 }),
      'POST /users/usernames': () => [{ id: CAROL, username: 'carol', delete_at: 0 }, { id: 'v'.repeat(26), username: 'dave', delete_at: 0 }],
      'GET /config/client': () => ({}),
      [CREATE]: () => ({ id: NEW_DM, name: `${CAROL}__u1`, display_name: '', team_id: '', type: 'D' }),
      [PREF]: mmError(400, 'app.preference.get.app_error'),
      'GET /users/u1/teams/t1/drafts': () => [],
      'POST /drafts': () => ({}),
      [`GET /channels/${NEW_DM}/posts`]: () => ({ order: [], posts: {} }),
      'POST /posts': () => ({ id: POST, channel_id: NEW_DM, root_id: '', user_id: 'u1', message: 'hi', create_at: 1 }),
    };
  };

  test.each([
    ['send_message', { message: 'hi' }, 'Posted'],
    ['save_draft', { message: 'hi' }, 'Saved as a Mattermost draft'],
    ['prepare_upload', {}, 'Issued an upload URL'],
  ])('%s creates the DM and writes to it', async (tool, args, done) => {
    serve();
    const r = await setup().call(tool, { channel: '@carol', ...args });
    expect(r.text).toContain(done);
    expect(r.text).toContain(`channel_id: ${NEW_DM}`);
    expect(bodies['/channels/direct']).toEqual(['u1', CAROL]);
  });

  test.each([
    ['send_message', { message: 'hi', root_id: ROOT }],
    ['save_draft', { message: 'hi', root_id: ROOT }],
  ])('%s with %j does not create the DM, since the DM cannot hold that post yet', async (tool, args) => {
    serve();
    const r = await setup().call(tool, { channel: '@carol', ...args });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('There is no DM with @carol yet');
    expect(hits).not.toContain(CREATE);
  });

  test.each([
    ['not uploaded through prepare_upload', [FILE], () => {}, 'is not a file that you uploaded within the last 24 hours through a prepare_upload URL'],
    ['uploaded for another channel', [FILE], (st: Store) => st.recordUploadedFile({ mmUserId: 'u1', channelId: OTHER_CH }, FILE), `another channel (channel_id: ${OTHER_CH})`],
    ['given twice', [FILE, FILE], () => {}, 'contains the same file_id more than once'],
  ])('send_message with file_ids %s reports the file mistake rather than the missing DM, and does not create the DM', async (_, file_ids, given, msg) => {
    serve();
    const s = setup();
    given(s.store);
    const r = await s.call('send_message', { channel: '@carol', message: 'hi', file_ids });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(msg);
    expect(r.text).not.toContain('There is no DM with');
    expect(hits).not.toContain(CREATE);
  });

  test('prepare_upload to a DM not opened yet on a server with attachments off creates no DM', async () => {
    serve();
    routes['GET /config/client'] = () => ({ EnableFileAttachments: 'false' });
    const r = await setup().call('prepare_upload', { channel: '@carol' });
    expect(r.text).toBe('File attachments are disabled on this server.');
    expect(hits).not.toContain(CREATE);
  });

  test('prepare_upload to an existing DM does not read the client config', async () => {
    serve();
    routes[`GET /teams/t1/channels/name/${CAROL}__u1`] = () => ({ id: NEW_DM, name: `${CAROL}__u1`, display_name: '', team_id: '', type: 'D' });
    const r = await setup().call('prepare_upload', { channel: '@carol' });
    expect(r.text).toContain('Issued an upload URL');
    expect(hits).not.toContain('GET /config/client');
  });

  test('prepare_upload with every upload URL in use refuses before resolving the channel, so no DM is created', async () => {
    serve();
    const s = setup();
    for (let i = 0; i < MAX_OPEN_UPLOAD_URLS; i++) s.store.createUploadUrl({ mmUserId: 'u1', channelId: OTHER_CH });
    const r = await s.call('prepare_upload', { channel: '@carol' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`You have ${MAX_OPEN_UPLOAD_URLS} upload URL(s) that are not used yet`);
    expect(hits).toEqual([]);
  });

  test('prepare_upload does not count used URLs or other users\' URLs toward the limit', async () => {
    serve();
    const s = setup();
    for (let i = 0; i < MAX_OPEN_UPLOAD_URLS - 1; i++) s.store.createUploadUrl({ mmUserId: 'u1', channelId: OTHER_CH });
    s.store.takeUploadUrl(s.store.createUploadUrl({ mmUserId: 'u1', channelId: OTHER_CH })!);
    s.store.createUploadUrl({ mmUserId: 'u2', channelId: OTHER_CH });
    const r = await s.call('prepare_upload', { channel: '@carol' });
    expect(r.text).toContain('Issued an upload URL');
  });

  test.each([
    ['@carol', CREATE],
    ['  @carol ', CREATE],
    ['@carol,dave', 'POST /channels/group'],
  ])('save_draft to %j with drafts disabled on the server fails before resolving, so no DM is created', async (channel, create) => {
    serve();
    routes['GET /users/u1/teams/t1/drafts'] = mmError(501, 'api.drafts.disabled.app_error');
    const r = await setup().call('save_draft', { channel, message: 'hi' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('Draft sync is disabled on this server');
    expect(hits).not.toContain(create);
    expect(hits).not.toContain('POST /users/usernames');
    expect(hits).not.toContain('GET /users/username/carol');
  });

  test('save_draft to a DM without any team refuses before resolving, so no DM is created', async () => {
    serve();
    routes['GET /users/me/teams'] = () => [];
    const r = await setup().call('save_draft', { channel: '@carol', message: 'hi' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('You belong to no team, so existing drafts cannot be checked');
    expect(hits).not.toContain('GET /users/username/carol');
    expect(hits).not.toContain(CREATE);
  });

  test('save_draft to a DM lists the drafts before resolving, and again just before saving', async () => {
    serve();
    const r = await setup().call('save_draft', { channel: '@carol', message: 'hi' });
    expect(r.text).toContain('Saved as a Mattermost draft');
    const list = 'GET /users/u1/teams/t1/drafts';
    expect(hits.filter((h) => h === list)).toHaveLength(2);
    expect(hits.indexOf(list)).toBeLessThan(hits.indexOf(CREATE));
    expect(hits.lastIndexOf(list)).toBeGreaterThan(hits.indexOf(CREATE));
    expect(hits.lastIndexOf(list)).toBeLessThan(hits.indexOf('POST /drafts'));
  });

  describe('send_message with files to a DM it may create', () => {
    const CONFIG = 'GET /config/client';
    const file = (bytes: number) => ({ name: 'a.txt', content_text: 'a'.repeat(bytes) });
    const serveWith = (config: Route) => {
      serve();
      routes[CONFIG] = config;
      routes['POST /files'] = () => ({ file_infos: [{ id: FILE }] });
      routes['POST /posts'] = () => ({ id: POST, channel_id: NEW_DM, root_id: '', user_id: 'u1', message: 'hi', create_at: 1, file_ids: [FILE] });
    };

    test.each([
      ['@carol', CREATE],
      ['  @carol ', CREATE],
      ['\u200b@carol', CREATE],
      ['@carol,dave', 'POST /channels/group'],
    ])('to %j on a server with attachments off is refused after finding no DM and before creating one', async (channel, create) => {
      serveWith(() => ({ EnableFileAttachments: 'false', MaxFileSize: '100' }));
      const r = await setup().call('send_message', { channel, message: 'hi', files: [file(1)] });
      expect(r.isError).toBe(true);
      expect(r.text).toBe('File attachments are disabled on this server.');
      const lookup = hits.findIndex((h) => h.startsWith('GET /teams/t1/channels/name/'));
      expect(lookup).toBeGreaterThanOrEqual(0);
      expect(hits.indexOf(CONFIG)).toBeGreaterThan(lookup);
      expect(hits).not.toContain(create);
    });

    test.each([
      ['@carol', `${CAROL}__u1`],
      ['@carol,dave', 'GROUP'],
    ])('to an existing DM %j, the client config is not read', async (channel, name) => {
      serveWith(() => ({ EnableFileAttachments: 'false' }));
      routes['GET /teams/t1/channels/name/' + (name === 'GROUP' ? createHash('sha1').update([CAROL, 'v'.repeat(26), 'u1'].sort().join('')).digest('hex') : name)] =
        () => ({ id: NEW_DM, name: 'x', display_name: '', team_id: '', type: name === 'GROUP' ? 'G' : 'D' });
      const r = await setup().call('send_message', { channel, message: 'hi', files: [file(1)] });
      expect(r.text).toContain('Posted.');
      expect(hits).not.toContain(CONFIG);
    });

    test('to a user not found, the user is reported without reading the client config', async () => {
      serveWith(() => ({ EnableFileAttachments: 'false' }));
      const r = await setup().call('send_message', { channel: '@nobody', message: 'hi', files: [file(1)] });
      expect(r.isError).toBe(true);
      expect(r.text).toContain('User "@nobody" not found');
      expect(hits).not.toContain(CONFIG);
    });

    test('to a deactivated user, the refusal comes after the client config is read, since only creating the DM finds it out', async () => {
      serveWith(() => ({}));
      routes['GET /users/username/carol'] = () => ({ id: CAROL, username: 'carol', delete_at: 1 });
      const r = await setup().call('send_message', { channel: '@carol', message: 'hi', files: [file(1)] });
      expect(r.text).toContain('is deactivated, so the DM is not created');
      expect(hits).toContain(CONFIG);
      expect(hits).not.toContain(CREATE);
    });

    test('a retry of a send that created the DM gets the earlier post even when the client config can no longer be read', async () => {
      let dm = false;
      serveWith(() => ({}));
      routes[CREATE] = () => { dm = true; return { id: NEW_DM, name: `${CAROL}__u1`, display_name: '', team_id: '', type: 'D' }; };
      routes[`GET /teams/t1/channels/name/${CAROL}__u1`] = () => (dm ? { id: NEW_DM, name: `${CAROL}__u1`, display_name: '', team_id: '', type: 'D' } : Response.json({ id: 'not_found' }, { status: 404 }));
      const s = setup();
      expect((await s.call('send_message', { channel: '@carol', message: 'hi', files: [file(1)] })).text).toContain('Posted.');
      routes[CONFIG] = mmError(500, 'app.config.get.app_error');
      const r = await s.call('send_message', { channel: '@carol', message: 'hi', files: [file(1)] });
      expect(r.text).toContain('The same body was posted just before');
    });

    test.each([
      [4, true],
      [3, false],
    ])('a file of %i bytes against MaxFileSize 3, refused before the DM is created: %s', async (bytes, refused) => {
      serveWith(() => ({ EnableFileAttachments: 'true', MaxFileSize: '3' }));
      const r = await setup().call('send_message', { channel: '@carol', message: 'hi', files: [{ name: 'small.txt', content_text: 'a' }, { name: 'b.txt', content_text: 'b'.repeat(bytes) }] });
      if (refused) {
        expect(r.text).toBe('The file "b.txt" is too large to attach.');
        expect(hits).not.toContain(CREATE);
      } else {
        expect(r.text).toContain('Posted.');
        expect(hits).toContain(CREATE);
      }
    });

    test.each([
      ['missing', {}],
      ['empty', { MaxFileSize: '' }],
      ['not a whole number', { MaxFileSize: '1e3' }],
    ])('a MaxFileSize that is %s skips the size check, and the DM is created as before', async (_, config) => {
      serveWith(() => config);
      const r = await setup().call('send_message', { channel: '@carol', message: 'hi', files: [file(10)] });
      expect(r.text).toContain('Posted.');
      expect(hits).toContain(CREATE);
    });

    test('a failure to read the client config fails the send without creating the DM', async () => {
      serveWith(mmError(500, 'app.config.get.app_error'));
      const r = await setup().call('send_message', { channel: '@carol', message: 'hi', files: [file(1)] });
      expect(r.isError).toBe(true);
      expect(r.text).toContain('Cannot connect to Mattermost for the moment');
      const lookup = hits.findIndex((h) => h.startsWith('GET /teams/t1/channels/name/'));
      expect(lookup).toBeGreaterThanOrEqual(0);
      expect(hits.indexOf(CONFIG)).toBeGreaterThan(lookup);
      expect(hits).not.toContain(CREATE);
    });

    test('to a channel given by its channel_id, which never creates a DM, the client config is not read', async () => {
      serveWith(() => ({ EnableFileAttachments: 'false' }));
      routes[`GET /channels/${NEW_DM}`] = () => ({ id: NEW_DM, name: `${CAROL}__u1`, display_name: '', team_id: '', type: 'D' });
      await setup().call('send_message', { channel: NEW_DM, message: 'hi', files: [file(1)] });
      expect(hits).not.toContain(CONFIG);
    });

    test.each([
      ['root_id', { root_id: ROOT }],
      ['file_ids', { file_ids: [FILE] }],
    ])('with %s, which never creates the DM, the client config is not read', async (_, extra) => {
      serveWith(() => ({ EnableFileAttachments: 'false' }));
      const r = await setup().call('send_message', { channel: '@carol', message: 'hi', files: [file(1)], ...extra });
      expect(r.isError).toBe(true);
      expect(hits).not.toContain(CONFIG);
      expect(hits).not.toContain(CREATE);
    });
  });

  test('send_message with files it cannot read does not create the DM', async () => {
    serve();
    const r = await setup().call('send_message', { channel: '@carol', message: 'hi', files: [{ name: 'a.bin', content_base64: 'not base64' }] });
    expect(r.text).toContain('cannot be read as base64');
    expect(hits).not.toContain(CREATE);
  });

  test('save_draft with draft sync off neither resolves the channel nor creates the DM', async () => {
    serve();
    routes[PREF] = () => ({ value: 'false' });
    const r = await setup().call('save_draft', { channel: '@carol', message: 'hi' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('draft sync is turned off');
    expect(hits).toEqual([PREF]);
  });
});

describe('a root_id in another channel than the DM or group DM it is sent to', () => {
  const CAROL = 'k'.repeat(26);
  const DM = 'd'.repeat(26);
  const ROOT = 'r'.repeat(26);

  const DAVE = 'v'.repeat(26);
  const GM = 'g'.repeat(26);
  const GM_NAME = createHash('sha1').update([CAROL, DAVE, 'u1'].sort().join('')).digest('hex');

  test.each([
    ['send_message', '@carol', '@carol', DM],
    ['save_draft', '@carol', '@carol', DM],
    ['send_message', '@carol,dave', '@carol, @dave', GM],
    ['save_draft', '@carol,dave', '@carol, @dave', GM],
  ])('%s to %s names the channel by the other users, not by its internal name', async (tool, channel, label, chId) => {
    routes = {
      'GET /users/me/teams': () => [{ id: 't1', name: 'team-a' }],
      'GET /users/username/carol': () => ({ id: CAROL, username: 'carol', delete_at: 0 }),
      'POST /users/usernames': () => [{ id: CAROL, username: 'carol', delete_at: 0 }, { id: DAVE, username: 'dave', delete_at: 0 }],
      [`GET /teams/t1/channels/name/${CAROL}__u1`]: () => ({ id: DM, name: `${CAROL}__u1`, display_name: '', team_id: '', type: 'D' }),
      [`GET /teams/t1/channels/name/${GM_NAME}`]: () => ({ id: GM, name: GM_NAME, display_name: 'carol, dave, me', team_id: '', type: 'G' }),
      'GET /users/me/preferences/advanced_settings/name/sync_drafts': mmError(400, 'app.preference.get.app_error'),
      [`GET /posts/${ROOT}`]: () => ({ id: ROOT, channel_id: 'o'.repeat(26), root_id: '', user_id: 'u2', message: 'root', create_at: 1 }),
    };
    const r = await setup().call(tool, { channel, message: 'hi', root_id: ROOT });
    expect(r.isError).toBe(true);
    expect(r.text).toBe(`The post for root_id ${ROOT} is not in the channel with channel_id: ${chId} (display name: ${label}).`);
  });

  test('save_draft to a DM with root_id reports a wrong root_id before drafts disabled on the server, as for a channel', async () => {
    routes = {
      'GET /users/me/teams': () => [{ id: 't1', name: 'team-a' }],
      'GET /users/username/carol': () => ({ id: CAROL, username: 'carol', delete_at: 0 }),
      [`GET /teams/t1/channels/name/${CAROL}__u1`]: () => ({ id: DM, name: `${CAROL}__u1`, display_name: '', team_id: '', type: 'D' }),
      'GET /users/me/preferences/advanced_settings/name/sync_drafts': mmError(400, 'app.preference.get.app_error'),
      'GET /users/u1/teams/t1/drafts': mmError(501, 'api.drafts.disabled.app_error'),
      [`GET /posts/${ROOT}`]: () => ({ id: ROOT, channel_id: 'o'.repeat(26), root_id: '', user_id: 'u2', message: 'root', create_at: 1 }),
    };
    const r = await setup().call('save_draft', { channel: '@carol', message: 'hi', root_id: ROOT });
    expect(r.text).toContain(`The post for root_id ${ROOT} is not in the channel with channel_id: ${DM} (display name: @carol).`);
    expect(hits).not.toContain('GET /users/u1/teams/t1/drafts');
  });
});

describe('save_draft and send_message\'s draft cleanup for one draft target (user, channel, root_id) run one at a time across requests', () => {
  beforeEach(freezeCleanupClock);
  const CH = 'c'.repeat(26);
  const LIST = 'GET /users/u1/teams/t1/drafts';
  const DEL = `DELETE /users/u1/channels/${CH}/drafts`;
  const SAVE = 'POST /drafts';
  const FAILED = 'The draft with the same body could not be checked or deleted';
  const draft = (message: string) => ({ user_id: 'u1', channel_id: CH, root_id: '', message, create_at: 1, update_at: 1 });
  const count = (h: string) => hits.filter((x) => x === h).length;
  const tick = () => new Promise((r) => setTimeout(r, 20));
  // Not leaving a gate shut when a test fails before opening it: the lock stays held, and the later tests on the same draft wait to their limit.
  // Waiting for the calls too: the lock is released only when they finish, and until then their requests would land in the next test's routes and hits.
  const gates: (() => void)[] = [];
  const calls: Promise<unknown>[] = [];
  afterEach(async () => {
    for (const open of gates.splice(0)) open();
    await Promise.allSettled(calls.splice(0));
  });
  const tracked = () => {
    const s = setup();
    return { ...s, call: (name: string, args: Record<string, unknown>) => { const p = s.call(name, args); calls.push(p); return p; } };
  };
  const serve = (list: () => unknown) => {
    routes = {
      [`GET /channels/${CH}`]: () => ({ id: CH, name: 'town', display_name: 'Town', team_id: 't1', type: 'O' }),
      'GET /teams/t1': () => ({ id: 't1', name: 'team-a' }),
      'GET /users/me/preferences/advanced_settings/name/sync_drafts': mmError(400, 'app.preference.get.app_error'),
      [LIST]: list,
      [DEL]: () => ({ status: 'OK' }),
      [SAVE]: () => new Response('{}', { status: 201, headers: { 'content-type': 'application/json' } }),
      'POST /posts': () => ({ id: POST, user_id: 'u1', channel_id: CH, root_id: '', message: 'hello', create_at: 1 }),
    };
  };

  test('a draft saved while the cleanup is between its list and its DELETE is saved after the DELETE, so it is not the draft deleted', async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; gates.push(r); });
    let n = 0;
    serve(async () => (n++ === 0 ? (await gate, [draft('hello')]) : [draft('hello')]));
    const s = tracked();
    const sending = s.call('send_message', { channel: CH, message: 'hello' });
    await vi.waitFor(() => expect(count(LIST)).toBe(1), SLOW);
    const saving = s.call('save_draft', { channel: CH, message: 'newer', overwrite: true });
    await vi.waitFor(() => expect(count('GET /teams/t1')).toBe(2), SLOW);
    await tick();
    expect(count(LIST)).toBe(1);
    open();
    expect((await sending).text).toContain('Deleted the draft with the same body');
    expect((await saving).isError).toBe(false);
    expect(hits.indexOf(DEL)).toBeLessThan(hits.lastIndexOf(LIST));
    expect(hits.lastIndexOf(LIST)).toBeLessThan(hits.indexOf(SAVE));
  }, SLOW_TEST);

  test('a cleanup for a thread does not wait for a save_draft to the channel itself, since they touch different drafts', async () => {
    const ROOT = 'r'.repeat(26);
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; gates.push(r); });
    let n = 0;
    serve(async () => (n++ === 0 ? (await gate, []) : [{ ...draft('hello'), root_id: ROOT }]));
    routes[`GET /posts/${ROOT}`] = () => ({ id: ROOT, channel_id: CH, root_id: '', user_id: 'u2', message: 'root', create_at: 1 });
    routes[`DELETE /users/u1/channels/${CH}/drafts/${ROOT}`] = () => ({ status: 'OK' });
    const s = tracked();
    const saving = s.call('save_draft', { channel: CH, message: 'mine' });
    await vi.waitFor(() => expect(count(LIST)).toBe(1), SLOW);
    const r = await s.call('send_message', { channel: CH, message: 'hello', root_id: ROOT });
    expect(r.text).toContain('Deleted the draft with the same body');
    open();
    expect((await saving).isError).toBe(false);
  }, SLOW_TEST);

  test('a cleanup in one channel does not wait for a save_draft to another channel', async () => {
    const CH2 = 'e'.repeat(26);
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; gates.push(r); });
    serve(() => [draft('hello')]);
    routes[`GET /channels/${CH2}`] = () => ({ id: CH2, name: 'other', display_name: 'Other', team_id: 't1', type: 'O' });
    const list = routes[LIST];
    let n = 0;
    routes[LIST] = async (req) => (n++ === 0 ? (await gate, []) : list(req));
    const s = tracked();
    const saving = s.call('save_draft', { channel: CH2, message: 'mine' });
    await vi.waitFor(() => expect(count(LIST)).toBe(1), SLOW);
    const r = await s.call('send_message', { channel: CH, message: 'hello' });
    expect(r.text).toContain('Deleted the draft with the same body');
    open();
    expect((await saving).isError).toBe(false);
  }, SLOW_TEST);

  test('a save_draft that fails while holding the lock lets the cleanup behind it run', async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; gates.push(r); });
    let n = 0;
    serve(async () => (n++ === 0 ? (await gate, [draft('different')]) : [draft('hello')]));
    const s = tracked();
    const saving = s.call('save_draft', { channel: CH, message: 'mine' });
    await vi.waitFor(() => expect(count(LIST)).toBe(1), SLOW);
    const sending = s.call('send_message', { channel: CH, message: 'hello' });
    await vi.waitFor(() => expect(count('POST /posts')).toBe(1), SLOW);
    open();
    expect((await saving).text).toContain('A draft with a different body exists');
    expect((await sending).text).toContain('Deleted the draft with the same body');
    expect(count(DEL)).toBe(1);
  }, SLOW_TEST);

  test('a cleanup waiting past its deadline returns before the holder finishes, and never calls Mattermost when its turn comes', async () => {
    const ac = new AbortController();
    freezeCleanupDeadline(ac.signal);
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; gates.push(r); });
    serve(async () => (await gate, [draft('hello')]));
    const s = tracked();
    const saving = s.call('save_draft', { channel: CH, message: 'mine', overwrite: true });
    await vi.waitFor(() => expect(count(LIST)).toBe(1), SLOW);
    const sending = s.call('send_message', { channel: CH, message: 'hello' });
    await vi.waitFor(() => expect(count('POST /posts')).toBe(1), SLOW);
    ac.abort(new DOMException('timed out', 'TimeoutError'));
    const r = await sending;
    expect(r.isError).toBe(false);
    expect(r.text).toContain(FAILED);
    const logged = vi.mocked(process.stdout.write).mock.calls.map((c) => JSON.parse(String(c[0])));
    expect(logged).toContainEqual(expect.objectContaining({ event: 'draft_cleanup_failed', name: 'TimeoutError', channel_id: CH }));
    open();
    expect((await saving).isError).toBe(false);
    await tick();
    expect(count(LIST)).toBe(1);
    expect(count(DEL)).toBe(0);
  }, SLOW_TEST);
});
