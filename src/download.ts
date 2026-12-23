import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type express from 'express';
import type { AppContext } from './app.ts';
import { msg } from './i18n/index.ts';
import { log } from './log.ts';
import { MmError, RateLimited, Reauthorize } from './mattermost/client.ts';
import { failureText } from './mcp/tool.ts';
import { BODY_IDLE_MS, TOKEN } from './upload.ts';

class Stalled extends Error {
  name = 'Stalled';
}

// Not 502 for every refusal: curl -f shows only the status, so a lost permission or a file that cannot be read has to read as one.
const statusOf = (e: unknown): number => {
  if (e instanceof Reauthorize) return 401;
  if (e instanceof RateLimited) return 429;
  if (e instanceof MmError && e.status === 403) return 403;
  if (e instanceof MmError && e.status === 404) return 410;
  return 502;
};

// Not offering the same URL again after a re-login, which has removed it.
// Not the failure text for a 410 either: it only offers the same URL, while the file may be gone for good as well as unreadable for a moment.
const failedText = (e: unknown, status: number): string => {
  if (e instanceof Reauthorize) return msg().download.reauthorize;
  if (status === 410) return msg().download.gone;
  return msg().download.failed(failureText(e));
};

const reply = (res: express.Response, status: number, text: string) =>
  res.status(status).set({ 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' }).send(text + '\n');

export function downloadHandler(ctx: AppContext, idleMs = BODY_IDLE_MS): express.RequestHandler {
  return async (req, res) => {
    const started = Date.now();
    const token = req.params.token as string;
    const target = TOKEN.test(token) ? ctx.store.takeDownloadUrl(token) : undefined;
    if (!target) return void reply(res, 404, msg().download.urlUnusable);

    let outcome = 'ok';
    let bytes = 0;
    let upstreamFailed = false;
    const abort = new AbortController();
    res.on('close', () => { if (!res.writableFinished) abort.abort(); });
    try {
      await ctx.mm.callStream(target.mmUserId, `/files/${target.fileId}`, abort.signal, async (mm) => {
        // Not Mattermost's Content-Type: it guesses from the extension, and the bytes are only to be saved.
        res.status(200).set({ 'Cache-Control': 'no-store', 'Content-Type': 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' });
        const length = mm.headers.get('content-length');
        // Not for a compressed response: fetch decodes the body but keeps the length of the encoded one.
        if (length && !mm.headers.get('content-encoding')) res.set('Content-Length', length);
        if (!mm.body) return void res.end();
        // Sent now rather than with the first byte: once Mattermost has answered, any failure has to cut the connection for curl to notice, and a reply after it would not arrive.
        res.flushHeaders();
        // Counted on any chunk that moves, so a client reading slowly is cut as a stalled Mattermost is.
        const idle = new AbortController();
        const timer = setTimeout(() => idle.abort(new Stalled()), idleMs);
        const count = new Transform({
          transform(chunk: Buffer, _enc, done) {
            bytes += chunk.length;
            timer.refresh();
            done(null, chunk);
          },
        });
        const source = Readable.fromWeb(mm.body as import('node:stream/web').ReadableStream);
        // Told apart here: a failing source destroys res, whose close then aborts as a leaving client does.
        source.once('error', () => { if (!abort.signal.aborted) upstreamFailed = true; });
        try {
          await pipeline(source, count, res, { signal: idle.signal });
        } catch (e) {
          throw idle.signal.aborted ? idle.signal.reason : e;
        } finally {
          clearTimeout(timer);
        }
      });
    } catch (e) {
      if (!res.headersSent) {
        outcome = abort.signal.aborted ? 'client_gone' : (e as Error)?.name ?? 'error';
        ctx.store.releaseDownloadUrl(token);
        if (e instanceof RateLimited) res.set('Retry-After', String(e.retryAfterSec));
        const status = statusOf(e);
        reply(res, status, failedText(e, status));
      } else {
        outcome = e instanceof Stalled ? 'stalled' : upstreamFailed || !abort.signal.aborted ? 'upstream_failed' : 'client_gone';
        // Not ending the response: a cut connection is how curl learns the file is incomplete.
        res.destroy();
      }
    } finally {
      log('download', { mm_user_id: target.mmUserId, outcome, bytes, ms: Date.now() - started });
    }
  };
}
