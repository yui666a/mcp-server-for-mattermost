import type { McpServer, ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { msg } from '../i18n/index.ts';
import { idArg } from './args.ts';
import { formatTime, InputError } from './format.ts';
import type { Mm } from './resolve.ts';
import { guarded, text, type ToolContext } from './tool.ts';
import { mayHaveRun, unsure } from './tools-channels.ts';
import { POST_WORDING } from './tools-save-pin.ts';
import { worded } from './tools-send.ts';
import { parseWhen, whenForm } from './when.ts';

const MIN_AHEAD = 60_000;
// Not exactly a year: a later time on the same day next year has to pass too.
const MAX_AHEAD = 400 * 24 * 3600_000;

type Args = { post_id: string; at: string };

export async function setPostReminder(mm: Mm, uid: string, args: Args): Promise<CallToolResult> {
  const at = parseWhen(args.at);
  const now = Date.now();
  // Not leaving the range to Mattermost: it accepts any time, and sends a past one at its next check.
  if (at < now + MIN_AHEAD || at > now + MAX_AHEAD) throw new InputError(msg().reminder.outOfRange(formatTime(at)));
  // Not setting the reminder right away: Mattermost answers 200 for a deleted post, and one 403 for a post that does not exist and one the user cannot read.
  await worded(mm.call(uid, 'GET', `/posts/${args.post_id}`), POST_WORDING);
  try {
    await worded(mm.call(uid, 'POST', `/users/${uid}/posts/${args.post_id}/reminder`, { target_time: Math.floor(at / 1000) }), POST_WORDING);
  } catch (e) {
    if (!mayHaveRun(e)) throw e;
    return unsure(uid, 'set_post_reminder', e, [msg().reminder.unknown(args.post_id, formatTime(at))]);
  }
  return text(msg().reminder.set(args.post_id, formatTime(at)));
}

export function registerReminderTools(server: McpServer, ctx: ToolContext): void {
  const mmOf = (signal: AbortSignal): Mm => ({ call: (u, m, p, b) => ctx.mm.call(u, m, p, b, signal) });
  const schema = { post_id: idArg, at: z.string().describe(msg().descriptions.reminderAt(whenForm())) };
  // Cast for the same reason as in tools-read.ts: the SDK's callback type does not resolve for these shapes.
  server.registerTool('set_post_reminder', {
    description: msg().descriptions.setPostReminder,
    inputSchema: schema,
    // Destructive: it replaces the time of an earlier reminder, which no API returns.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  }, guarded(ctx, 'set_post_reminder', async (args: Args, extra: { signal: AbortSignal }) => setPostReminder(mmOf(extra.signal), ctx.mmUserId, args),
  ) as unknown as ToolCallback<typeof schema>);
}
