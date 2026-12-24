import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { formatTime } from '../../src/mcp/format.ts';
import { makeApp, SLOW, SLOW_TEST } from './helpers.ts';

type Route = (req: Request) => unknown;
let routes: Record<string, Route>;
let hits: string[];

beforeEach(() => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  hits = [];
});
afterEach(() => vi.restoreAllMocks());

const id = (c: string) => c.repeat(26);
const ME = id('m');
const BOB = id('b');
const T1 = id('t');
const T2 = id('u');
const TOWN = id('c');
const OLD = id('d');
const DM = id('e');
const GM = id('g');
const ROOT = id('r');
const FILE = id('f');

function setup() {
  const ctx = makeApp({}, async (input, init) => {
    const req = new Request(input, init);
    const path = new URL(req.url).pathname.replace('/api/v4', '');
    hits.push(`${req.method} ${path}`);
    const r = routes[`${req.method} ${path}`];
    if (!r) return Response.json({ id: 'not_found' }, { status: 404 });
    const out = await r(req);
    return out instanceof Response ? out : Response.json(out);
  });
  const code = ctx.store.createCode({
    mmUserId: ME, clientId: 'c1', redirectUri: 'http://localhost:1/cb', codeChallenge: 'ch', resource: ctx.config.resource, scope: 'mattermost',
  });
  const rec = ctx.store.consumeCode(code);
  if (typeof rec !== 'object') throw new Error('code not consumed');
  const { accessToken } = ctx.store.createGrant({ mmUserId: ME, clientId: 'c1', scope: 'mattermost', resource: ctx.config.resource, fromCodeHash: rec.codeHash });
  ctx.store.putMmCred(ME, 'mm-access', 'mm-refresh');
  const post = (method: string, params: object) => ctx.req.post('/mcp')
    .set({ authorization: `Bearer ${accessToken}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' })
    .send(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
  const rpc = async (method: string, params: object) => (await post(method, params)).body;
  const list = async (args: Record<string, unknown> = {}, isError = false): Promise<string> => {
    const { result } = await rpc('tools/call', { name: 'list_drafts', arguments: args });
    expect(result.isError ?? false, result.content[0].text).toBe(isError);
    return result.content[0].text;
  };
  return { list, rpc, post };
}

const err = (status: number, errorId: string) => () => Response.json({ id: errorId, message: 'server text' }, { status });
const draft = (channel_id: string, update_at: number, over: object = {}) => ({ channel_id, root_id: '', message: `m${update_at}`, type: '', metadata: {}, update_at, ...over });
const drafts = (team: string, list: unknown) => { routes[`GET /users/${ME}/teams/${team}/drafts`] = () => list; };
const syncOff = () => { routes['GET /users/me/preferences/advanced_settings/name/sync_drafts'] = () => ({ value: 'false' }); };
const heads = (out: string) => [...out.matchAll(/^--- draft: channel_id: (\S+)$/gm)].map((m) => m[1]);
const cursorIn = (out: string) => /next_cursor: (\S+)/.exec(out)?.[1];
const SYNC_NOTE = 'Draft sync is turned off in your Mattermost settings';

beforeEach(() => {
  const channels = [
    { id: TOWN, type: 'O', name: 'town', display_name: 'Town', team_id: T1, delete_at: 0 },
    { id: OLD, type: 'P', name: 'old', display_name: 'Old', team_id: T2, delete_at: 5 },
    { id: DM, type: 'D', name: `${BOB}__${ME}`, display_name: '', team_id: '', delete_at: 0 },
    { id: GM, type: 'G', name: 'gm', display_name: 'bob, carol, me', team_id: '', delete_at: 0 },
  ];
  routes = {
    'GET /users/me/teams': () => [{ id: T1, name: 'team-a' }, { id: T2, name: 'team-b' }],
    'GET /users/me/channels': (req) => channels.filter((c) => !c.delete_at || new URL(req.url).searchParams.get('include_deleted') === 'true'),
    'POST /users/ids': () => [{ id: BOB, username: 'bob' }],
    'GET /users/me/preferences/advanced_settings/name/sync_drafts': err(400, 'app.preference.get.app_error'),
    ...Object.fromEntries(channels.map((c) => [`GET /channels/${c.id}`, () => c])),
  };
  drafts(T1, []);
  drafts(T2, []);
});

describe('list_drafts without channel', () => {
  test('is annotated as read-only', async () => {
    const { result } = await setup().rpc('tools/list', {});
    expect(result.tools.find((t: { name: string }) => t.name === 'list_drafts')?.annotations).toEqual({ readOnlyHint: true });
  });

  test('lists the drafts of every team by last edit, newest first, and one in a DM or group DM only once', async () => {
    drafts(T1, [draft(DM, 4000), draft(TOWN, 2000), draft(GM, 1000)]);
    drafts(T2, [draft(DM, 4000), draft(OLD, 3000), draft(GM, 1000)]);
    expect(await setup().list()).toBe([
      'Your drafts (last edited first)',
      `--- draft: channel_id: ${DM}`,
      `Team: none (DM or group DM) | Channel: channel_id: ${DM}, name: ${BOB}__${ME}, display name: @bob`,
      `last edited: ${formatTime(4000)}`,
      'body (full text): m4000',
      `--- draft: channel_id: ${OLD}`,
      `Team: team-b (team_id: ${T2}) | Channel: channel_id: ${OLD}, name: old, archived, display name: Old`,
      `last edited: ${formatTime(3000)}`,
      'body (full text): m3000',
      `--- draft: channel_id: ${TOWN}`,
      `Team: team-a (team_id: ${T1}) | Channel: channel_id: ${TOWN}, name: town, display name: Town`,
      `last edited: ${formatTime(2000)}`,
      'body (full text): m2000',
      `--- draft: channel_id: ${GM}`,
      `Team: none (DM or group DM) | Channel: channel_id: ${GM}, name: gm, display name: bob, carol, me`,
      `last edited: ${formatTime(1000)}`,
      'body (full text): m1000',
      '(No more results)',
    ].join('\n'));
  });

  test('keeps the draft of a channel and a reply draft in it apart', async () => {
    drafts(T1, [draft(TOWN, 2), draft(TOWN, 1, { root_id: ROOT })]);
    const out = await setup().list();
    expect(out).toContain(`--- draft: channel_id: ${TOWN}\n`);
    expect(out).toContain(`--- draft: channel_id: ${TOWN}, reply to post_id: ${ROOT}\n`);
  });

  test('cuts a body over 200 characters, says how to read it all, and indents its later lines', async () => {
    drafts(T1, [draft(TOWN, 1, { message: `a\n--- draft: b\n${'x'.repeat(200)}` })]);
    const out = await setup().list();
    expect(out).toContain('body (first 200 characters): a\n    --- draft: b\n    xxx');
    expect(out).not.toContain('x'.repeat(200));
    expect(out).toContain('Pass channel (and root_id for a reply draft) to list_drafts to see the full text');
  });

  test('shows the attached files, and one without information as such', async () => {
    drafts(T1, [draft(TOWN, 1, { file_ids: [FILE, id('g')], metadata: { files: [{ id: FILE, name: 'a.txt', mime_type: 'text/plain', size: 2 }] } })]);
    const out = await setup().list();
    expect(out).toContain(`Attachment: file_id: ${FILE}, type: text/plain, 2 bytes, name: a.txt`);
    expect(out).toContain(`Attachment: file_id: ${id('g')} (no information; it may have been deleted or already posted)`);
    expect(out.match(/^Attachment:/gm)).toHaveLength(2);
  });

  test.each([
    [{ priority: { priority: 'urgent', requested_ack: true, persistent_notifications: true } }, 'priority: urgent, acknowledgement requested, persistent notifications'],
    [{ priority: { priority: '', requested_ack: true } }, 'priority: standard, acknowledgement requested'],
    [{ priority: { priority: 'important' } }, 'priority: important'],
    [{ type: 'burn_on_read' }, 'burn-on-read: on (the post disappears after being read)'],
  ])('shows the priority and burn-on-read: %j', async (over, line) => {
    drafts(T1, [draft(TOWN, 1, over)]);
    expect((await setup().list()).split('\n')).toContain(line);
  });

  test('still lists the drafts when a client saved a malformed file ID or priority, on one line each', async () => {
    drafts(T1, [draft(TOWN, 1, { file_ids: ['x\n--- draft: channel_id: y'], priority: { priority: 1 } })]);
    const out = await setup().list();
    expect(heads(out)).toEqual([TOWN]);
    expect(out).toContain('Attachment: file_id: x --- draft: channel_id: y (no information');
    expect(out).toContain('\npriority: 1\n');
  });

  test.each([[{}], [{ priority: { priority: '', requested_ack: false } }]])('shows neither when they are not set: %j', async (over) => {
    drafts(T1, [draft(TOWN, 1, over)]);
    expect(await setup().list()).not.toMatch(/^(priority|burn-on-read)/m);
  });

  test('pages through the drafts, and shows one edited in between instead of missing it', async () => {
    const now = Date.now();
    const [town, dm, old] = [draft(TOWN, now - 100_000), draft(DM, now - 200_000), draft(OLD, now - 400_000)];
    drafts(T1, [town, dm, draft(GM, now - 300_000), old]);
    const { list } = setup();
    const first = await list({ limit: 2 });
    expect(heads(first)).toEqual([TOWN, DM]);
    drafts(T1, [draft(GM, now + 1000, { message: 'edited' }), town, dm, old]);
    const second = await list({ cursor: cursorIn(first) });
    expect(heads(second)).toEqual([GM, OLD]);
    expect(second).toContain('Drafts edited after the previous page');
    expect(cursorIn(second)).toBeUndefined();
  });

  test('says to start over, not that there is no more, when the drafts edited in between do not fit', async () => {
    const now = Date.now();
    drafts(T1, [draft(TOWN, now - 100_000), draft(DM, now - 200_000)]);
    const { list } = setup();
    const cursor = cursorIn(await list({ limit: 1 }));
    drafts(T1, [draft(TOWN, now + 2000), draft(DM, now + 1000)]);
    const out = await list({ cursor });
    expect(heads(out)).toEqual([TOWN]);
    expect(out).toContain('(1 more draft was edited and did not fit on this page. Start again from the first page without a cursor.)');
    expect(out).not.toContain('No more results');
  });

  test('says there are none, for a null list too', async () => {
    drafts(T1, null);
    expect(await setup().list()).toBe('No drafts.');
  });

  test('refuses when the user belongs to no team', async () => {
    routes['GET /users/me/teams'] = () => [];
    expect(await setup().list({}, true)).toContain('You belong to no team');
  });

  test('says that sync is disabled on the server', async () => {
    routes[`GET /users/${ME}/teams/${T1}/drafts`] = err(501, 'api.drafts.disabled.app_error');
    expect(await setup().list({}, true)).toBe('Draft sync is disabled on this server.');
  });

  test('notes at the head that the user turned sync off, with drafts and without', async () => {
    syncOff();
    const { list } = setup();
    expect(await list()).toMatch(new RegExp(`^${SYNC_NOTE}.*\\nNo drafts\\.$`));
    drafts(T1, [draft(TOWN, 1)]);
    const out = await list();
    expect(out.startsWith(SYNC_NOTE)).toBe(true);
    expect(heads(out)).toEqual([TOWN]);
  });

  test('still lists a DM when the partner\'s name cannot be read, and a draft of a channel it cannot name', async () => {
    routes['POST /users/ids'] = err(503, 'x');
    drafts(T1, [draft(DM, 2), draft(id('z'), 1)]);
    const out = await setup().list();
    expect(out).toContain(`display name: unknown user name (user_id: ${BOB})`);
    expect(out).toContain(`--- draft: channel_id: ${id('z')}\nlast edited:`);
  });

  test('stops rather than giving up on the partner\'s name when the client goes away', async () => {
    drafts(T1, [draft(DM, 1)]);
    routes['POST /users/ids'] = (req) => new Promise((_, fail) => req.signal.addEventListener('abort', () => fail(req.signal.reason)));
    const pending = setup().post('tools/call', { name: 'list_drafts', arguments: {} });
    void pending.then(() => undefined, () => undefined);
    await vi.waitFor(() => expect(hits).toContain('POST /users/ids'), SLOW);
    pending.abort();
    const outcome = () => vi.mocked(process.stdout.write).mock.calls.map(([l]) => JSON.parse(String(l))).find((l) => l.event === 'tool_call')?.outcome;
    await vi.waitFor(() => expect(outcome()).toBe('upstream_unavailable'), SLOW);
  }, SLOW_TEST);

  test('fails on a rate limit while reading the partner\'s name, as list_my_channels does', async () => {
    drafts(T1, [draft(DM, 1)]);
    routes['POST /users/ids'] = () => new Response(null, { status: 429, headers: { 'x-ratelimit-reset': '7' } });
    expect(await setup().list({}, true)).toContain('Too many calls');
  });

  test('refuses a cursor asking for more than the maximum per page', async () => {
    const cursor = Buffer.from(JSON.stringify({ as_of: 1, checked_at: 1, last: { t: 1, id: TOWN }, per_page: 51 })).toString('base64url');
    expect(await setup().list({ cursor }, true)).toContain('The cursor is invalid');
  });

  test('refuses root_id without channel', async () => {
    expect(await setup().list({ root_id: ROOT }, true)).toContain('root_id needs channel');
    expect(hits).toEqual([]);
  });
});

describe('list_drafts with channel', () => {
  const long = `first\n${'x'.repeat(300)}\n  last`;

  test('returns only that draft, with its full text unindented at the end', async () => {
    drafts(T1, [draft(TOWN, 2, { message: long, priority: { priority: 'urgent' } }), draft(TOWN, 1, { root_id: ROOT })]);
    expect(await setup().list({ channel: TOWN, cursor: 'stale' })).toBe([
      `--- draft: channel_id: ${TOWN}`,
      `Team: team-a (team_id: ${T1}) | Channel: channel_id: ${TOWN}, name: town, display name: Town`,
      `last edited: ${formatTime(2)}`,
      'priority: urgent',
      `body (from the next line to the end):\n${long}`,
    ].join('\n'));
  });

  test.each([['as it is', ROOT], ['in upper case', ROOT.toUpperCase()]])('returns the reply draft for root_id given %s', async (_, root_id) => {
    drafts(T1, [draft(TOWN, 2), draft(TOWN, 1, { root_id: ROOT, message: 'reply' })]);
    const out = await setup().list({ channel: TOWN, root_id });
    expect(out).toContain(`reply to post_id: ${ROOT}`);
    expect(out.endsWith('\nreply')).toBe(true);
  });

  test('names a DM and a group DM as the list does', async () => {
    drafts(T1, [draft(DM, 2), draft(GM, 1)]);
    const { list } = setup();
    expect(await list({ channel: DM })).toContain('display name: @bob\n');
    expect(await list({ channel: GM })).toContain('display name: bob, carol, me\n');
  });

  test('says how to find it when there is none, and does not create a DM', async () => {
    drafts(T1, [draft(TOWN, 1, { root_id: ROOT })]);
    const { list } = setup();
    const out = await list({ channel: TOWN }, true);
    expect(out).toContain('No draft is saved for this destination.');
    expect(out).not.toContain(SYNC_NOTE);
    routes['GET /users/username/bob'] = () => ({ id: BOB, username: 'bob' });
    await list({ channel: '@bob' }, true);
    expect(hits.filter((h) => h.startsWith('POST'))).toEqual([]);
  });

  test('notes that the user turned sync off, at the head of the draft and at the end of the refusal', async () => {
    syncOff();
    drafts(T1, [draft(TOWN, 1)]);
    const { list } = setup();
    expect((await list({ channel: TOWN })).startsWith(SYNC_NOTE)).toBe(true);
    expect((await list({ channel: TOWN, root_id: ROOT }, true)).split('\n').at(-1)).toContain(SYNC_NOTE);
  });
});
