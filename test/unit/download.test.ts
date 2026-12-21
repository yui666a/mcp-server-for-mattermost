import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { downloadHandler } from '../../src/download.ts';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { makeApp } from './helpers.ts';

const UID = 'u'.repeat(26);
const FILE = 'f'.repeat(26);
const PDF = Buffer.from('%PDF-1.7 original bytes');

let out: string[];
let fileCalls: { auth: string | null }[];
let onFile: () => Response | Promise<Response>;
let info: Record<string, unknown>;

beforeEach(() => {
  out = [];
  fileCalls = [];
  onFile = () => new Response(PDF, { headers: { 'content-type': 'application/pdf', 'content-length': String(PDF.length) } });
  info = { id: FILE, name: '会員一覧.pdf', extension: 'pdf', size: PDF.length, mime_type: 'application/pdf' };
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => { out.push(String(s)); return true; });
});
afterEach(() => vi.restoreAllMocks());

function setup() {
  const ctx = makeApp({}, async (input, init) => {
    const req = new Request(input, init);
    const path = new URL(req.url).pathname.replace('/api/v4', '');
    if (req.method === 'GET' && path === `/files/${FILE}`) {
      fileCalls.push({ auth: req.headers.get('authorization') });
      return onFile();
    }
    if (req.method === 'GET' && path === `/files/${FILE}/info`) return Response.json(info);
    return Response.json({ id: 'app.file_info.get.app_error', message: 'not found' }, { status: 404 });
  });
  ctx.store.putMmCred(UID, 'mm-access', 'mm-refresh');
  const url = () => `/mcp/download/${ctx.store.createDownloadUrl({ mmUserId: UID, fileId: FILE })}`;
  return { ...ctx, url };
}

const logged = () => out.map((l) => JSON.parse(l)).filter((l) => l.event === 'download');

describe('GET /mcp/download/:token', () => {
  const get = (s: ReturnType<typeof setup>, url: string) =>
    s.req.get(url).buffer(true).parse((res, cb) => {
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('end', () => cb(null, Buffer.concat(parts)));
    });

  test('sends the original bytes of the file, fetched with the user\'s token, as an octet stream that is not cached', async () => {
    const s = setup();
    const r = await get(s, s.url());
    expect(r.status).toBe(200);
    expect(Buffer.from(r.body)).toEqual(PDF);
    expect(r.headers['content-type']).toBe('application/octet-stream');
    expect(r.headers['content-length']).toBe(String(PDF.length));
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(fileCalls).toEqual([{ auth: 'Bearer mm-access' }]);
  });

  test('a URL works once', async () => {
    const s = setup();
    const url = s.url();
    await get(s, url);
    const r = await s.req.get(url);
    expect(r.status).toBe(404);
    expect(r.text).toContain('prepare_download');
    expect(fileCalls).toHaveLength(1);
  });

  test.each([
    ['an unknown token', '/mcp/download/' + 'x'.repeat(43)],
    ['a malformed token', '/mcp/download/short'],
  ])('%s gets 404 without asking Mattermost', async (_, path) => {
    const s = setup();
    expect((await s.req.get(path)).status).toBe(404);
    expect(fileCalls).toHaveLength(0);
  });

  test('HEAD and other methods get 405 and leave the URL usable', async () => {
    const s = setup();
    const url = s.url();
    for (const r of [await s.req.head(url), await s.req.post(url)]) {
      expect(r.status).toBe(405);
      expect(r.headers.allow).toBe('GET');
    }
    expect((await get(s, url)).status).toBe(200);
  });

  test.each([
    ['Mattermost refuses the user', () => Response.json({ id: 'api.context.permissions.app_error', message: 'no permission' }, { status: 403 }), 403, 'no permission'],
    ['Mattermost limits the rate', () => new Response(null, { status: 429, headers: { 'x-ratelimit-reset': '7' } }), 429, 'Retry after 7 seconds'],
    ['Mattermost fails', () => new Response(null, { status: 503 }), 502, 'Mattermost'],
  ])('%s: answers with a status before any byte, and the same URL can be used again', async (_, refuse, status, message) => {
    const s = setup();
    const url = s.url();
    onFile = refuse;
    const r = await s.req.get(url);
    expect(r.status).toBe(status);
    expect(r.text).toContain(message);
    expect(r.text).toContain('same URL');
    if (status === 429) expect(r.headers['retry-after']).toBe('7');
    onFile = () => new Response(PDF);
    expect((await get(s, url)).status).toBe(200);
  });

  test('logs the user, outcome, bytes and time, but not the file', async () => {
    const s = setup();
    await get(s, s.url());
    expect(logged()).toEqual([{ ts: expect.any(String), event: 'download', mm_user_id: UID, outcome: 'ok', bytes: PDF.length, ms: expect.any(Number) }]);
  });
});

function rawGet(port: number, path: string) {
  return new Promise<{ status?: number; bytes: number; error?: string }>((resolve) => {
    const got: { status?: number; bytes: number; error?: string } = { bytes: 0 };
    const req = httpRequest({ port, path }, (res) => {
      got.status = res.statusCode;
      res.on('data', (c: Buffer) => { got.bytes += c.length; });
      res.on('error', (e) => { got.error = (e as NodeJS.ErrnoException).code ?? e.message; });
      res.on('close', () => resolve(got));
    });
    req.on('error', (e) => { got.error = (e as NodeJS.ErrnoException).code; resolve(got); });
    req.end();
  });
}

describe('a body that stops coming', { timeout: 20_000 }, () => {
  let close: (() => void) | undefined;
  afterEach(() => close?.());

  test('is cut off once no data has moved for the idle limit, and the URL is not given back', async () => {
    const s = setup();
    onFile = () => new Response(new ReadableStream({ start: (c) => c.enqueue(Uint8Array.from([1, 2, 3])) }), { headers: { 'content-length': '100' } });
    const app = express().get('/mcp/download/:token', downloadHandler({ config: s.config, store: s.store, mm: s.mm, deps: { fetch, now: Date.now } }, 200));
    const server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    close = () => server.close();
    const port = (server.address() as AddressInfo).port;
    const url = s.url();
    const started = Date.now();
    const r = await rawGet(port, url);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(r.status).toBe(200);
    expect(r.bytes).toBe(3);
    expect(r.error).toBeDefined();
    // Waited for: the server logs after cutting the connection, which the client may see first.
    await vi.waitFor(() => expect(logged()[0]).toMatchObject({ outcome: 'stalled', bytes: 3 }));
    expect((await rawGet(port, url)).status).toBe(404);
  });
});

describe('prepare_download', () => {
  async function rpc(s: ReturnType<typeof setup>, method: string, params?: object) {
    const code = s.store.createCode({ mmUserId: UID, clientId: 'c1', redirectUri: 'http://localhost:1/cb', codeChallenge: 'ch', resource: s.config.resource, scope: 'mattermost' });
    const rec = s.store.consumeCode(code);
    if (typeof rec !== 'object') throw new Error('code not consumed');
    const { accessToken } = s.store.createGrant({ mmUserId: UID, clientId: 'c1', scope: 'mattermost', resource: s.config.resource, fromCodeHash: rec.codeHash });
    const r = await s.req.post('/mcp').set({ authorization: `Bearer ${accessToken}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' })
      .send(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
    return r.body.result;
  }
  async function call(s: ReturnType<typeof setup>, args: Record<string, unknown>) {
    const r = await rpc(s, 'tools/call', { name: 'prepare_download', arguments: args });
    return { isError: r.isError ?? false, text: r.content[0].text as string };
  }

  test('issues a URL for the file and a curl command that fails on an error and leaves the save path to the caller', async () => {
    const s = setup();
    const r = await call(s, { file_id: FILE });
    expect(r.isError).toBe(false);
    expect(r.text).toContain('会員一覧.pdf');
    const m = r.text.match(/curl -fsS -o '<save path>' (https:\/\/mm\.example\/mcp\/download\/[A-Za-z0-9_-]{43})/);
    expect(m).not.toBeNull();
    const path = new URL(m![1]).pathname;
    expect((await get(s, path)).status).toBe(200);
  });

  const get = (s: ReturnType<typeof setup>, url: string) => s.req.get(url).buffer(true).parse((res, cb) => { res.on('data', () => {}); res.on('end', () => cb(null, null)); });

  test.each([
    ['a name with path separators and a leading dot', '../../.ssh/authorized_keys', '_.._.ssh_authorized_keys'],
    ['a name with a leading dash', '-rf.pdf', 'rf.pdf'],
    ['a name with shell quotes and a dollar sign', "a'b\"c`d$e.pdf", 'a_b_c_d_e.pdf'],
    ['a name with control characters', 'a\nb\tc.pdf', 'a_b_c.pdf'],
  ])('suggests a file name with %s made safe for a shell path', async (_, name, safe) => {
    const s = setup();
    info = { ...info, name };
    const r = await call(s, { file_id: FILE });
    expect(r.text).toContain(`file name: ${safe}`);
  });

  test('suggests the file_id as the name when nothing of the name is left', async () => {
    const s = setup();
    info = { ...info, name: '...' };
    expect((await call(s, { file_id: FILE })).text).toContain(`file name: ${FILE}`);
  });

  test('a file the user cannot see is refused without issuing a URL', async () => {
    const s = setup();
    const r = await call(s, { file_id: 'z'.repeat(26) });
    expect(r.isError).toBe(true);
    expect(r.text).not.toContain('/mcp/download/');
    expect(s.store.openDownloadUrlCount(UID)).toBe(0);
  });

  test('refuses a sixth unused URL', async () => {
    const s = setup();
    for (let i = 0; i < 5; i++) s.store.createDownloadUrl({ mmUserId: UID, fileId: FILE });
    const r = await call(s, { file_id: FILE });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('5 download URL(s) that are not used yet');
  });

  test('the description tells clients that cannot run commands to download from the Mattermost screen', async () => {
    const s = setup();
    const r = await rpc(s, 'tools/list');
    const t = r.tools.find((x: { name: string }) => x.name === 'prepare_download');
    expect(t.description).toContain('Mattermost screen');
    expect(t.annotations.readOnlyHint).toBe(true);
  });
});
