import { type IncomingHttpHeaders, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { downloadHandler } from '../../src/download.ts';
import { ja } from '../../src/i18n/ja.ts';
import { safeFileName } from '../../src/mcp/tools-read.ts';
import { MmClient } from '../../src/mattermost/client.ts';
import { Limiter } from '../../src/mattermost/limiter.ts';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { makeApp, SLOW } from './helpers.ts';

const UID = 'u'.repeat(26);
const FILE = 'f'.repeat(26);
const PDF = Buffer.from('%PDF-1.7 original bytes');

let out: string[];
let fileCalls: { auth: string | null }[];
let onFile: (req: Request) => Response | Promise<Response>;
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
  const upstream: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const path = new URL(req.url).pathname.replace('/api/v4', '');
    if (req.method === 'GET' && path === `/files/${FILE}`) {
      fileCalls.push({ auth: req.headers.get('authorization') });
      return onFile(req);
    }
    if (req.method === 'GET' && path === `/files/${FILE}/info`) return Response.json(info);
    if (path === '/oauth/access_token') return Response.json({ id: 'api.oauth.get_access_token.refresh_token.app_error' }, { status: 404 });
    return Response.json({ id: 'app.file_info.get.app_error', message: 'not found' }, { status: 404 });
  };
  const ctx = makeApp({}, upstream);
  ctx.store.putMmCred(UID, 'mm-access', 'mm-refresh');
  const url = () => `/mcp/download/${ctx.store.createDownloadUrl({ mmUserId: UID, fileId: FILE })}`;
  return { ...ctx, upstream, url };
}

const events = (...names: string[]) => out.map((l) => JSON.parse(l)).filter((l) => names.includes(l.event));
const logged = () => events('download');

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

  test('a re-login answers 401 saying to reconnect and issue a new URL, as the re-login has removed the URL', async () => {
    const s = setup();
    const url = s.url();
    onFile = () => Response.json({ id: 'api.context.session_expired.app_error' }, { status: 401 });
    const r = await s.req.get(url);
    expect(r.status).toBe(401);
    expect(events('mm_api', 'mm_api_failed')).toEqual([expect.objectContaining({ event: 'mm_api', path: `/files/${FILE}`, status: 401 })]);
    expect(r.text).toContain('Reconnect the connector');
    expect(r.text).toContain('prepare_download');
    expect(r.text).not.toContain('same URL');
  });

  test('a file Mattermost cannot find answers 410, saying to retry the same URL, then issue a new one, then check the Mattermost screen, and the same URL can be used again', async () => {
    const s = setup();
    const url = s.url();
    onFile = () => Response.json({ id: 'app.file_info.get.app_error', message: 'gone' }, { status: 404 });
    const r = await s.req.get(url);
    expect(r.status).toBe(410);
    expect(r.text).toContain('deleted, or cannot be read from storage');
    expect(r.text).toMatch(/Wait a moment and retry the same URL.*still 410, issue a new URL with prepare_download.*new URL also answers 410, ask the user.*opens on the Mattermost screen/);
    onFile = () => new Response(PDF);
    expect((await get(s, url)).status).toBe(200);
  });

  test('passes no Content-Length for a compressed response, whose length fetch does not match to the bytes it decodes', async () => {
    const s = setup();
    onFile = () => new Response(PDF, { headers: { 'content-encoding': 'gzip', 'content-length': '5' } });
    const r = await get(s, s.url());
    expect(Buffer.from(r.body)).toEqual(PDF);
    expect(r.headers['content-length']).toBeUndefined();
  });

  test('logs the user, outcome, bytes and time, but not the file', async () => {
    const s = setup();
    await get(s, s.url());
    expect(logged()).toEqual([{ ts: expect.any(String), event: 'download', mm_user_id: UID, outcome: 'ok', bytes: PDF.length, ms: expect.any(Number) }]);
  });

  test('a status Mattermost refuses with is logged in the mm_api line of the file, which the download line does not have', async () => {
    const s = setup();
    onFile = () => Response.json({ id: 'api.context.permissions.app_error' }, { status: 403 });
    await s.req.get(s.url());
    expect(events('mm_api', 'mm_api_failed')).toEqual([expect.objectContaining({ event: 'mm_api', mm_user_id: UID, method: 'GET', path: `/files/${FILE}`, status: 403 })]);
    expect(logged()).toEqual([{ ts: expect.any(String), event: 'download', mm_user_id: UID, outcome: 'MmError', bytes: 0, ms: expect.any(Number) }]);
  });
});

type Got = { status?: number; headers?: IncomingHttpHeaders; bytes: number; error?: string };
function rawGet(port: number, path: string, opts: { leaveAfterData?: boolean; leaveOn?: Promise<unknown>; unread?: boolean } = {}) {
  return new Promise<Got>((resolve) => {
    const got: Got = { bytes: 0 };
    const req = httpRequest({ port, path }, (res) => {
      got.status = res.statusCode;
      got.headers = res.headers;
      res.on('data', (c: Buffer) => {
        got.bytes += c.length;
        if (opts.leaveAfterData) req.destroy();
      });
      res.on('error', (e) => { got.error = (e as NodeJS.ErrnoException).code ?? e.message; });
      res.on('close', () => resolve(got));
      if (opts.unread) res.pause();
    });
    req.on('error', (e) => { got.error = (e as NodeJS.ErrnoException).code; resolve(got); });
    void opts.leaveOn?.then(() => req.destroy());
    req.end();
  });
}

// Not the 200 ms of the stall tests where another end is expected: a busy machine can hold the event loop that long, and the stall would come first.
const IDLE_UNREACHED = 60_000;

describe('a download over a real connection', { timeout: 20_000 }, () => {
  let close: (() => void) | undefined;
  afterEach(() => close?.());
  async function listen(idleMs = 200, limiter?: Limiter) {
    const s = setup();
    const mm = limiter ? new MmClient(s.config, s.store, limiter, { fetch: s.upstream, now: Date.now }) : s.mm;
    const app = express().get('/mcp/download/:token', downloadHandler({ config: s.config, store: s.store, mm, deps: { fetch, now: Date.now } }, idleMs));
    const server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    close = () => server.close();
    return { ...s, port: (server.address() as AddressInfo).port };
  }

  test.each([
    ['after some bytes', [Uint8Array.from([1, 2, 3])], 3],
    ['before the first byte, once Mattermost has answered', [], 0],
  ])('a body is cut off once no data has moved for the idle limit %s, and the URL is not given back', async (_, chunks, bytes) => {
    const s = await listen();
    onFile = () => new Response(new ReadableStream({ start: (c) => { for (const x of chunks) c.enqueue(x); } }), { headers: { 'content-length': '100' } });
    const url = s.url();
    const started = Date.now();
    const r = await rawGet(s.port, url);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(r.status).toBe(200);
    expect(r.bytes).toBe(bytes);
    expect(r.error).toBeDefined();
    // Waited for: the server logs after cutting the connection, which the client may see first.
    await vi.waitFor(() => expect(logged()[0]).toMatchObject({ outcome: 'stalled', bytes }), SLOW);
    expect((await rawGet(s.port, url)).status).toBe(404);
  });

  test('a body is cut off as stalled when the client stops reading while Mattermost keeps sending, and the URL is not given back', async () => {
    const s = await listen();
    onFile = () => new Response(new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(64 * 1024)) }));
    const url = s.url();
    let leave!: () => void;
    // The client leaves only after the log: a paused socket may never see the server cut the connection.
    const got = rawGet(s.port, url, { unread: true, leaveOn: new Promise<void>((ok) => { leave = ok; }) });
    try {
      await vi.waitFor(() => expect(logged()[0]).toMatchObject({ outcome: 'stalled' }), SLOW);
    } finally {
      leave();
    }
    await got;
    expect(logged()[0].bytes).toBeGreaterThan(0);
    expect((await rawGet(s.port, url)).status).toBe(404);
  });

  test('a body that keeps moving is sent to its end however much longer than the idle limit it takes', async () => {
    const s = await listen(1_000);
    let n = 0;
    onFile = () => new Response(new ReadableStream({
      async pull(c) {
        await new Promise((ok) => setTimeout(ok, 100));
        if (n++ < 15) c.enqueue(new Uint8Array(10));
        else c.close();
      },
    }));
    const r = await rawGet(s.port, s.url());
    expect(r).toMatchObject({ status: 200, bytes: 150 });
    expect(r.error).toBeUndefined();
    await vi.waitFor(() => expect(logged()[0]).toMatchObject({ outcome: 'ok', bytes: 150 }), SLOW);
  });

  test('a body is sent in chunks to its end when Mattermost gives no Content-Length', async () => {
    const s = await listen(IDLE_UNREACHED);
    let n = 0;
    onFile = () => new Response(new ReadableStream({ pull: (c) => (n++ < 3 ? c.enqueue(new Uint8Array(1000)) : c.close()) }));
    const r = await rawGet(s.port, s.url());
    expect(r).toMatchObject({ status: 200, bytes: 3000 });
    expect(r.error).toBeUndefined();
    expect(r.headers).toMatchObject({ 'transfer-encoding': 'chunked' });
    expect(r.headers).not.toHaveProperty('content-length');
  });

  test.each([
    ['with a Content-Length', { 'content-length': '100' }],
    ['without a Content-Length', {}],
  ])('a body is cut off when Mattermost fails midway %s, logged as upstream_failed', async (_, headers) => {
    const s = await listen(IDLE_UNREACHED);
    let n = 0;
    onFile = () => new Response(new ReadableStream({ pull: (c) => (n++ === 0 ? c.enqueue(Uint8Array.from([1, 2])) : c.error(new Error('reset'))) }), { headers });
    const url = s.url();
    const r = await rawGet(s.port, url);
    expect(r.error).toBeDefined();
    await vi.waitFor(() => expect(logged()[0]).toMatchObject({ outcome: 'upstream_failed' }), SLOW);
    expect((await rawGet(s.port, url)).status).toBe(404);
  });

  test('stops reading from Mattermost when the client leaves midway, logged as client_gone', async () => {
    const s = await listen(IDLE_UNREACHED);
    const cancelled = vi.fn();
    onFile = () => new Response(new ReadableStream({ start: (c) => c.enqueue(Uint8Array.from([1, 2])), cancel: cancelled }), { headers: { 'content-length': '100' } });
    await rawGet(s.port, s.url(), { leaveAfterData: true });
    await vi.waitFor(() => expect(logged()[0]).toMatchObject({ outcome: 'client_gone' }), SLOW);
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalled(), SLOW);
  });

  test('gives the URL back when the client leaves before Mattermost answers, logged as client_gone and as mm_api_failed for the file', async () => {
    const s = await listen();
    let asked!: () => void;
    const asking = new Promise<void>((ok) => { asked = ok; });
    onFile = (req) => {
      asked();
      return new Promise((_ok, fail) => req.signal.addEventListener('abort', () => fail(req.signal.reason)));
    };
    const url = s.url();
    // Left once Mattermost is asked rather than after a fixed time: on a busy machine the time can run out before the request reaches the server.
    await rawGet(s.port, url, { leaveOn: asking });
    await vi.waitFor(() => expect(logged()[0]).toMatchObject({ outcome: 'client_gone', bytes: 0 }), SLOW);
    expect(events('mm_api', 'mm_api_failed')).toEqual([expect.objectContaining({ event: 'mm_api_failed', mm_user_id: UID, path: `/files/${FILE}` })]);
    onFile = () => new Response(PDF);
    expect((await rawGet(s.port, url)).status).toBe(200);
  });

  test.each([[403, 403], [404, 410]])('a %i from Mattermost whose body stops midway is answered with %i at the request timeout, and the same URL can be used again', async (status, answered) => {
    const s = await listen(IDLE_UNREACHED);
    let asked!: () => void;
    const asking = new Promise<void>((ok) => { asked = ok; });
    onFile = (req) => {
      asked();
      return new Response(new ReadableStream({ start: (c) => req.signal.addEventListener('abort', () => c.error(req.signal.reason)) }), { status });
    };
    const url = s.url();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const got = rawGet(s.port, url);
      await asking;
      await vi.advanceTimersByTimeAsync(20_000);
      expect((await got).status).toBe(answered);
    } finally {
      vi.useRealTimers();
    }
    onFile = () => new Response(PDF);
    expect((await rawGet(s.port, url)).status).toBe(200);
  });

  test('is refused with 429 without asking Mattermost while other users fill the overall concurrency limit, and the same URL can be used after', async () => {
    const limiter = new Limiter({ perUserConcurrency: 4, globalConcurrency: 1, perUserPerMin: 120, globalPerMin: 600 }, Date.now);
    const s = await listen(IDLE_UNREACHED, limiter);
    const url = s.url();
    const release = limiter.acquire('o'.repeat(26));
    const r = await rawGet(s.port, url);
    expect(r.status).toBe(429);
    expect(r.headers).toMatchObject({ 'retry-after': '1' });
    expect(fileCalls).toHaveLength(0);
    release();
    expect(await rawGet(s.port, url)).toMatchObject({ status: 200, bytes: PDF.length });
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

  test('explains 410 as curl -f hides its text: retry the same URL, then issue a new one, then check the Mattermost screen', async () => {
    const { text } = await call(setup(), { file_id: FILE });
    expect(text).toMatch(/410 means the file was deleted or cannot be read from storage[^;]*wait a moment and retry the same URL[^;]*still 410, issue a new URL; if the new URL also answers 410, ask the user[^;]*opens on the Mattermost screen;/);
  });

  test.each(['gone', 'statuses'] as const)('gives the same guidance on 410 in Japanese (%s)', (key) => {
    expect(ja.download[key]).toMatch(/少し待ってから同じ URL で再試行し、それでも 410 なら[^。]*発行し直してください。発行し直した URL でも 410 なら、Mattermost の画面でファイルを開けるか、利用者に確かめてもらってください。/);
  });

  const get = (s: ReturnType<typeof setup>, url: string) => s.req.get(url).buffer(true).parse((res, cb) => { res.on('data', () => {}); res.on('end', () => cb(null, null)); });

  // The whole name, not a prefix of the line: something left at its end would pass unnoticed.
  const suggested = (text: string) => text.match(/^Suggested file name: (.*) \(use this rather than/m)?.[1];

  test('suggests a file name in time that grows with its length, however many dots and spaces it has', async () => {
    const started = performance.now();
    safeFileName('a' + '. '.repeat(100_000) + 'b', FILE);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test.each([
    ['a name with path separators and a leading dot', '../../.ssh/authorized_keys', '_.._.ssh_authorized_keys'],
    ['a name with a leading dash', '-rf.pdf', 'rf.pdf'],
    ['a name with shell quotes and a dollar sign', "a'b\"c`d$e.pdf", 'a_b_c_d_e.pdf'],
    ['a name with typographic quotes', 'a‘b’c‚d‛e“f”g„h.pdf', 'a_b_c_d_e_f_g_h.pdf'],
    ['a leading dash behind a ZWNJ', '\u200C-rf.pdf', 'rf.pdf'],
    ['a leading dot behind a ZWJ', '\u200D.bashrc', 'bashrc'],
    ['a name with control characters', 'a\nb\tc.pdf', 'a_b_c.pdf'],
    ['a name with a right-to-left override and a line separator', 'invoice\u202Efdp.exe\u2028x', 'invoicefdp.exe_x'],
    ['a name with characters Windows refuses', 'a:b*c?d<e>f|g.pdf', 'a_b_c_d_e_f_g.pdf'],
    ['an emoji joined by a ZWJ, which is kept', '👨\u200D💻.png', '👨\u200D💻.png'],
    ['a Persian word with a ZWNJ, which is kept', 'می\u200Cخواهم.txt', 'می\u200Cخواهم.txt'],
    ['a zero-width space, a BOM and a tag character', 'a\u200Bb\uFEFFc\u{E0041}.txt', 'abc.txt'],
    ['a leading dot behind a variation selector', '\ufe00.bashrc', 'bashrc'],
    ['a leading dash behind a zero-width space', '\u200b-rf.pdf', 'rf.pdf'],
    ['a name Windows reserves', 'con.txt', '_con.txt'],
    ['a name Windows reserves with a variation selector in it', 'co\ufe00n\ufe00.txt', '_con.txt'],
    ['a name Windows reserves before the first of two dots', 'NUL.tar.gz', '_NUL.tar.gz'],
    ['a name Windows reserves with a superscript digit', 'COM¹.log', '_COM1.log'],
    ['a name Windows reserves and a trailing dot', 'AUX.', '_AUX'],
    ['a reserved word and a space before the extension, which becomes a longer word', 'lpt9 .pdf', 'lpt9_.pdf'],
    ['a name Windows reserves behind a dash and before a dot', '-con.txt.', '_con.txt'],
    ['COM0, which Windows does not reserve', 'COM0.txt', 'COM0.txt'],
    ['a longer word starting with a reserved name', 'console.txt', 'console.txt'],
    ['trailing dots and spaces', 'a.pdf. .', 'a.pdf'],
    ['a trailing full-width space', '報告書\u3000', '報告書'],
  ])('suggests a file name for %s', async (_, name, safe) => {
    const s = setup();
    info = { ...info, name };
    const r = await call(s, { file_id: FILE });
    expect(suggested(r.text)).toBe(safe);
  });

  test.each(['...', ' . ', '\u200D', '\u200C.\u200D', '\ufe00\u200b'])('suggests the file_id as the name when nothing of the name %j is left', async (name) => {
    const s = setup();
    info = { ...info, name };
    expect(suggested((await call(s, { file_id: FILE })).text)).toBe(FILE);
  });

  test.each([
    ['spaces of any width', 'a b\u00A0c\u2003d\u3000e.pdf', 'a_b_c_d_e.pdf'],
    ['full-width symbols', 'a＂b＇c＆d％e（f）.pdf', 'a_b_c_d_e_f_.pdf'],
    ['full-width letters and digits, which become ordinary ones', 'Ｑ１．ｐｄｆ', 'Q1.pdf'],
    ['a full-width reserved name', 'ｎｕｌ．txt', '_nul.txt'],
    ['a leading full-width dash', '－rf.pdf', 'rf.pdf'],
    ['leading dashes of other lengths', '–—―rf.pdf', '___rf.pdf'],
    ['modifier letters and clicks', 'a\u01C0b\u01C3cʹdʺeʼfˆgˇhˈiˋj\u02FFk.pdf', 'a_b_c_d_e_f_g_h_i_j_k.pdf'],
    ['other symbols, those shown as emoji only on request included', 'a¦b¥c→d★e〜f〈g〉h♥i♂j.pdf', 'a_b_c_d_e_f_g_h_i_j.pdf'],
    ['Japanese, a number and punctuation, which are kept', '【重要】売上❶、「確定」『最終』。.xlsx', '【重要】売上❶、「確定」『最終』。.xlsx'],
    ['an emoji, which is kept', '🎉.png', '🎉.png'],
    ['an accent written as a combining mark, which joins its letter', 'Cafe\u0301 a\u0300.txt', 'Caf\u00E9_\u00E0.txt'],
    ['Thai with combining marks, which are kept', 'ที่.txt', 'ที่.txt'],
    ['the combining marks that are replaced when they join no letter', 'q\u0300q\u0301q\u0302q\u0303q\u0304q\u0305q\u0306q\u0308q\u030Cq\u030Eq\u0327q\u20DD.txt', 'q_q_q_q_q_q_q_q_q_q_q_q_.txt'],
    ['the letters, the number and the middle dot that are replaced', 'aŠbšc〇d・e･f.txt', 'a_b_c_d_e_f.txt'],
    ['leading spaces of any width', ' \u00A0\u1680\u2003\u3000報告 書.pdf', '報告_書.pdf'],
    ['a leading dash and dot behind and between spaces', ' - \u3000.-rf.pdf', 'rf.pdf'],
    ['a leading prolonged sound mark, full-width or half-width', 'ーｰrf.pdf', 'rf.pdf'],
    ['a name of nothing but prolonged sound marks', 'ーｰ.', FILE],
    ['a prolonged sound mark after the first letter, which is kept', 'サーバー.txt', 'サーバー.txt'],
  ])('the suggested name for %s', (_, name, safe) => {
    expect(safeFileName(name, FILE)).toBe(safe);
  });

  test('of the printable ASCII characters, the suggested name keeps only letters, digits, ".", "_" and "-"', () => {
    const ascii = Array.from({ length: 0x7f - 0x20 }, (_, i) => String.fromCharCode(0x20 + i));
    expect(ascii.filter((c) => safeFileName(`a${c}b`, FILE) === `a${c}b`).join('')).toBe('-.0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz');
    expect(ascii.filter((c) => !/[\w.-]/.test(c)).map((c) => safeFileName(`a${c}b`, FILE))).toEqual(Array(30).fill('a_b'));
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

  test('is annotated as prepare_upload is, not as read-only: it issues a URL with which anyone can take the file', async () => {
    const t = (await rpc(setup(), 'tools/list')).tools.find((x: { name: string }) => x.name === 'prepare_download');
    expect(t.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
  });

  test('the description tells clients that cannot run commands to download from the Mattermost screen', async () => {
    const s = setup();
    const r = await rpc(s, 'tools/list');
    const t = r.tools.find((x: { name: string }) => x.name === 'prepare_download');
    expect(t.description).toContain('Mattermost screen');
  });
});
