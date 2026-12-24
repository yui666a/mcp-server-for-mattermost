import type { McpServer, ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { msg } from '../i18n/index.ts';
import { log } from '../log.ts';
import { MmError } from '../mattermost/client.ts';
import { InputError, oneLine, unformat } from './format.ts';
import { itemError, mayHaveRun } from './mark-read.ts';
import { ChannelFetchError, resolveChannel, resolveUser, type Mm, type ResolvedChannel, type UserRef } from './resolve.ts';
import { failure, failureText, guarded, text, type ToolContext } from './tool.ts';
import { channelError, channelLines, kindOf } from './tools-read.ts';
import { worded, wordOf, type Wording } from './tools-send.ts';

const MAX_USERS = 20;
const PERMISSION = 'api.context.permissions.app_error';

const isPublic = (ch: ResolvedChannel) => ch.raw.type === 'O';
const head = (ch: ResolvedChannel) => [msg().read.typeLine(kindOf(ch.raw.type)), ...channelLines(ch)];
const named = (u: UserRef) => `@${u.username} (user_id: ${u.id})`;

async function openChannel(mm: Mm, uid: string, spec: string, forbidden?: string): Promise<ResolvedChannel> {
  // Not resolving it first: a DM that does not exist yet would be answered with "no DM yet", which reads as if one could be used.
  if (unformat(spec).startsWith('@')) throw new InputError(msg().members.direct);
  const ch = await resolveChannel(mm, uid, spec).catch((e) => {
    if (forbidden && e instanceof ChannelFetchError && e.status === 403) throw new InputError(forbidden);
    return channelError(e, spec);
  });
  if (ch.raw.type !== 'O' && ch.raw.type !== 'P') throw new InputError(msg().members.direct);
  // Not leaving it to Mattermost: it adds members to an archived channel without an error.
  if ((ch.raw as { delete_at?: number }).delete_at) throw new InputError(msg().members.archived);
  return ch;
}

const addWording = (): Wording => ({
  id: [
    [403, PERMISSION, msg().members.addForbidden],
    [403, 'app.channel.add_member.deleted_user.app_error', msg().members.deactivated],
    [403, 'api.channel.add_user.to.channel.rejected', msg().members.policy],
    [404, 'app.team.get_member.missing.app_error', msg().members.notInTeam],
    [400, 'api.channel.add_user.to.channel.failed.deleted.app_error', msg().members.notInTeam],
    [400, 'api.channel.add_members.user_denied', msg().members.groupManaged],
  ],
});

async function addMembers(mm: Mm, uid: string, args: { channel: string; users: string[] }): Promise<CallToolResult> {
  const ch = await openChannel(mm, uid, args.channel);
  const refused: string[] = [];
  const found = new Map<string, UserRef>();
  for (const spec of new Set(args.users.map((s) => unformat(s).toLowerCase()))) {
    try {
      const u = await resolveUser(mm, uid, spec);
      found.set(u.id, u);
    } catch (e) {
      if (!itemError(e)) throw e;
      const why = wordOf(e, { status: [400, 403, 404].map((s) => [s, msg().members.userNotFound]) }) ?? failureText(e);
      refused.push(msg().members.refused(`"${oneLine(spec)}"`, oneLine(why)));
    }
  }

  // Not telling members from the reply to the add: Mattermost answers 201 for someone who already was one.
  const members = found.size
    ? await worded(mm.call<{ user_id: string }[]>(uid, 'POST', `/channels/${ch.id}/members/ids`, [...found.keys()]), {
      id: [[403, PERMISSION, `${msg().members.cannotAdd}${isPublic(ch) ? msg().members.joinFirst : ''}${msg().common.retry}${msg().common.askAdmin}`]],
    })
    : [];
  const was = new Set(members.map((m) => m.user_id));
  const already = [...found.values()].filter((u) => was.has(u.id));
  // Not adding the caller: Mattermost lets a system administrator add themselves to a private channel they were never invited to.
  const self = found.get(uid);
  if (self && !was.has(uid)) refused.push(msg().members.refused(named(self), `${msg().members.notSelf}${isPublic(ch) ? msg().members.joinFirst : ''}`));
  const people = [...found.values()].filter((u) => !was.has(u.id) && u.id !== uid);

  const added: UserRef[] = [];
  let stopped: { unknown: UserRef[]; untried: UserRef[]; why: string } | undefined;
  for (const [i, u] of people.entries()) {
    try {
      // Not one request with user_ids: when someone gets in, Mattermost answers 201 without saying why the others did not.
      await mm.call(uid, 'POST', `/channels/${ch.id}/members`, { user_id: u.id });
      added.push(u);
    } catch (e) {
      if (itemError(e)) {
        refused.push(msg().members.refused(named(u), wordOf(e, addWording()) ?? oneLine(failureText(e))));
        continue;
      }
      const maybe = mayHaveRun(e);
      const f = failure(e);
      log('tool_interrupted', { mm_user_id: uid, tool: 'add_channel_members', outcome: f.outcome });
      stopped = { unknown: maybe ? [u] : [], untried: people.slice(maybe ? i + 1 : i), why: (f.result.content[0] as { text: string }).text };
      break;
    }
  }

  const group = (say: (n: number, list: string) => string, us: UserRef[]) => (us.length ? [say(us.length, msg().format.list(us.map(named)))] : []);
  const history = isPublic(ch) ? [] : [
    ...(added.length ? [msg().members.historyShown] : []),
    ...(stopped?.unknown.length ? [msg().members.historyMaybe] : []),
  ];
  return text([
    ...head(ch),
    ...group(msg().members.added, added),
    ...group(msg().members.already, already),
    ...(refused.length ? [msg().members.refusedHead(refused.length), ...refused] : []),
    ...(stopped ? [...group(msg().members.unknown, stopped.unknown), ...group(msg().members.untried, stopped.untried)] : []),
    ...history,
    ...(stopped ? [msg().members.stopped(stopped.why)] : []),
  ].join('\n'), !!stopped || !(added.length || already.length));
}

const joinWording = (): Wording => ({
  id: [
    [403, PERMISSION, msg().members.joinForbidden],
    [404, 'app.team.get_member.missing.app_error', msg().members.joinNotInTeam],
    [400, 'api.channel.add_user.to.channel.failed.deleted.app_error', msg().members.joinNotInTeam],
    [400, 'api.channel.add_members.user_denied', msg().members.joinGroupManaged],
  ],
});

async function joinChannel(mm: Mm, uid: string, args: { channel: string }): Promise<CallToolResult> {
  const ch = await openChannel(mm, uid, args.channel, `${msg().members.joinCannotView}${msg().common.retry}`);
  const refusal = await mm.call(uid, 'GET', `/channels/${ch.id}/members/me`).then(() => undefined, (e) => {
    if (e instanceof MmError && (e.status === 403 || e.status === 404)) return e.status;
    throw e;
  });
  if (!refusal) return text([...head(ch), msg().members.alreadyJoined].join('\n'));
  // Not leaving a private channel to Mattermost: it lets a system administrator into one they were never invited to.
  if (!isPublic(ch)) {
    throw new InputError(refusal === 404 ? msg().members.joinPrivate : `${msg().common.joinCheckFailed}${msg().members.joinPublicOnly}${msg().common.retrySoon}${msg().common.askAdmin}`);
  }
  // Not stopping at a 403 as the other tools do: for a public channel it is what Mattermost answers to a user who has not joined.
  await worded(mm.call(uid, 'POST', `/channels/${ch.id}/members`, { user_id: uid }).catch((e) => {
    // Not left as it is: a plugin that rejects the join writes the message, line breaks included.
    throw e instanceof MmError ? new MmError(e.status, e.id, oneLine(e.message)) : e;
  }), joinWording());
  return text([...head(ch), msg().members.joined].join('\n'));
}

export function registerMemberTools(server: McpServer, ctx: ToolContext): void {
  const mmOf = (signal: AbortSignal): Mm => ({ call: (u, m, p, b) => ctx.mm.call(u, m, p, b, signal) });
  const addSchema = {
    channel: z.string().min(1).describe(msg().descriptions.memberChannel),
    users: z.array(z.string().min(1).max(100)).min(1).max(MAX_USERS).describe(msg().descriptions.memberUsers(MAX_USERS)),
  };
  // Cast for the same reason as in tools-read.ts: the SDK's callback type does not resolve for these shapes.
  server.registerTool('add_channel_members', {
    description: msg().descriptions.addChannelMembers,
    inputSchema: addSchema,
    // Not destructiveHint: false although a member can be removed again: the past posts they have read cannot be taken back.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  }, guarded(ctx, 'add_channel_members', async (args: { channel: string; users: string[] }, extra: { signal: AbortSignal }) =>
    addMembers(mmOf(extra.signal), ctx.mmUserId, args),
  ) as unknown as ToolCallback<typeof addSchema>);
  const joinSchema = { channel: z.string().min(1).describe(msg().descriptions.memberChannel) };
  server.registerTool('join_channel', {
    description: msg().descriptions.joinChannel,
    inputSchema: joinSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, guarded(ctx, 'join_channel', async (args: { channel: string }, extra: { signal: AbortSignal }) =>
    joinChannel(mmOf(extra.signal), ctx.mmUserId, args),
  ) as unknown as ToolCallback<typeof joinSchema>);
}
