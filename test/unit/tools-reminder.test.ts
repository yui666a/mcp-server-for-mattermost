import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { formatTime } from '../../src/mcp/format.ts';
import { makeApp } from './helpers.ts';

type Route = (req: Request) => unknown;
let routes: Record<string, Route>;
let bodies: Record<string, unknown>;
let hits: string[];

// 2026-11-04T10:00 JST
const NOW = Date.parse('2026-11-04T01:00:00Z');

beforeEach(() => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  routes = {};
  bodies = {};
  hits = [];
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Rpc = { isError: boolean; text: string };
type Tool = { name: string; description: string; annotations: Record<string, boolean>; inputSchema: { properties: Record<string, { description?: string }> } };

function setup() {
  const ctx = makeApp({}, async (input, init) => {
    const req = new Request(input, init);
    const path = new URL(req.url).pathname.replace('/api/v4', '');
    if (req.method === 'POST') bodies[path] = await req.clone().json();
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
  const tools = async (): Promise<Tool[]> => (await rpc('tools/list', {})).result.tools;
  return { call, tools };
}

const POST = 'p'.repeat(26);
const READ = `GET /posts/${POST}`;
const SET = `/users/u1/posts/${POST}/reminder`;
const DAY = 24 * 3600_000;
const mmError = (status: number, id: string) => () => Response.json({ id, message: 'm', status_code: status }, { status });
const ok = () => ({ [READ]: () => ({ id: POST, channel_id: 'c'.repeat(26) }), [`POST ${SET}`]: () => ({ status: 'OK' }) });
const iso = (ms: number) => new Date(ms).toISOString();
const set = (at: string) => setup().call('set_post_reminder', { post_id: POST, at });
const GONE = 'The post was not found (it was deleted, or it does not exist).';
const FORBIDDEN = 'You do not have permission to view this post';

test('it is marked as destructive, since the time it replaces cannot be read back, and as idempotent', async () => {
  const tool = (await setup().tools()).find((t) => t.name === 'set_post_reminder');
  expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
});

test('the descriptions say, before the call, how it arrives, what cannot be undone and which times are accepted', async () => {
  const tool = (await setup().tools()).find((t) => t.name === 'set_post_reminder')!;
  expect(tool.description).toContain('at the given time, or up to about 5 minutes later, Mattermost sends you a DM from its system bot');
  expect(tool.description).toContain('Replaces the reminder already set on the post, if any.');
  expect(tool.description).toContain('cannot be listed or cancelled');
  expect(tool.inputSchema.properties.at.description).toContain('1 minute to 400 days from now');
});

test('reads the post, then sets the reminder in Unix seconds, and reports the time and what cannot be undone', async () => {
  routes = ok();
  const r = await set('2026-11-05T00:00:00.900Z');
  expect(r).toEqual({ isError: false, text: [
    'Reminder set. At that time or up to about 5 minutes later, Mattermost sends you a DM from its system bot with a link to the post.',
    `post_id: ${POST}`,
    'reminder time: 2026-11-05T00:00:00Z | 2026-11-05T09:00:00+09:00',
    'If the post already had a reminder, this one replaced it. Reminders cannot be listed or cancelled; to change the time, set it again.',
  ].join('\n') });
  expect(hits).toEqual([READ, `POST ${SET}`]);
  expect(bodies[SET]).toEqual({ target_time: Date.parse('2026-11-05T00:00:00Z') / 1000 });
});

test.each([['1 minute', 60_000], ['400 days', 400 * DAY]])('accepts a time exactly %s from now', async (_, ahead) => {
  routes = ok();
  expect((await set(iso(NOW + ahead))).isError).toBe(false);
  expect(bodies[SET]).toEqual({ target_time: (NOW + ahead) / 1000 });
});

test.each([
  ['in the past', -DAY],
  ['just under 1 minute from now', 60_000 - 1],
  ['just over 400 days from now', 400 * DAY + 1],
])('refuses a time %s without calling Mattermost', async (_, ahead) => {
  routes = ok();
  expect(await set(iso(NOW + ahead))).toEqual({
    isError: true, text: `A reminder can be set only from 1 minute to 400 days from now. Time given: ${formatTime(NOW + ahead)}`,
  });
  expect(hits).toEqual([]);
});

test('refuses a time it cannot read without calling Mattermost', async () => {
  const r = await set('tomorrow');
  expect(r.isError).toBe(true);
  expect(r.text).toContain('at "tomorrow" cannot be read as a date-time.');
  expect(hits).toEqual([]);
});

test.each(['p'.repeat(25), '../../users/me'])('rejects post_id %j without calling Mattermost', async (post_id) => {
  expect((await setup().call('set_post_reminder', { post_id, at: iso(NOW + DAY) })).isError).toBe(true);
  expect(hits).toEqual([]);
});

test.each([[404, 'app.post.get.app_error', GONE], [403, 'api.context.permissions.app_error', FORBIDDEN]])(
  'stops at a %i %s from reading the post, since Mattermost accepts a reminder on a deleted one', async (status, id, want) => {
    routes = { ...ok(), [READ]: mmError(status, id) };
    const r = await set(iso(NOW + DAY));
    expect(r.isError).toBe(true);
    expect(r.text).toContain(want);
    expect(hits).toEqual([READ]);
  });

test('words a 403 from setting the reminder', async () => {
  routes = { ...ok(), [`POST ${SET}`]: mmError(403, 'api.context.permissions.app_error') };
  const r = await set(iso(NOW + DAY));
  expect(r.isError).toBe(true);
  expect(r.text).toContain(FORBIDDEN);
});

describe('when it is not known whether Mattermost set the reminder', () => {
  const UNKNOWN = 'It is not known whether the reminder was set.';
  const logged = (event: string) => vi.mocked(process.stdout.write).mock.calls.map(([l]) => JSON.parse(String(l))).filter((l) => l.event === event);

  test.each([
    ['a 500, which Mattermost also answers after storing it', () => new Response('', { status: 500 })],
    ['a 200 whose body cannot be read', () => new Response('{', { status: 200 })],
    ['a connection cut after the request went out', () => { throw new Error('reset'); }],
  ])('%s says so, with the post and the time to repeat, and is not logged as refused input', async (_, reply) => {
    routes = { ...ok(), [`POST ${SET}`]: reply };
    const at = NOW + DAY;
    const r = await set(iso(at));
    expect(r.isError).toBe(true);
    for (const want of [UNKNOWN, 'it cannot be cancelled', `post_id: ${POST}`, `reminder time: ${formatTime(at)}`]) expect(r.text).toContain(want);
    expect(logged('tool_call')).toEqual([expect.objectContaining({ tool: 'set_post_reminder', outcome: 'tool_error' })]);
    expect(logged('tool_interrupted')).toEqual([expect.objectContaining({ mm_user_id: 'u1', tool: 'set_post_reminder', outcome: 'upstream_unavailable' })]);
  });

  test.each([
    ['a 500 from reading the post', READ, () => new Response('', { status: 500 }), 'Cannot connect to Mattermost for the moment.'],
    ['a 429 from setting the reminder', `POST ${SET}`, () => new Response('', { status: 429, headers: { 'retry-after': '3' } }), 'Too many calls. Retry after 3 seconds.'],
  ])('%s keeps its usual text, since nothing was set', async (_, path, reply, want) => {
    routes = { ...ok(), [path]: reply };
    const r = await set(iso(NOW + DAY));
    expect(r).toEqual({ isError: true, text: expect.stringContaining(want) });
    expect(r.text).not.toContain(UNKNOWN);
  });
});
