import type { McpServer, ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { msg } from '../i18n/index.ts';
import { CallAborted, MmError, UpstreamUnavailable } from '../mattermost/client.ts';
import { idArg } from './args.ts';
import { fileLine, formatTime, indented, InputError, oneLine, truncate } from './format.ts';
import { pageCursor, paginate } from './paging.ts';
import { dmPartnerId, myTeams, resolveChannel, type Mm, type MmChannel, type MmTeam } from './resolve.ts';
import { guarded, text, type ToolContext } from './tool.ts';
import { channelError, channelInline, cursorArg, cursorOf, dmPartner, limitArg, perPage, render, usernamesOf } from './tools-read.ts';
import { listDrafts, syncDraftsOff, type Draft } from './tools-send.ts';

type Args = { channel?: string; root_id?: string; limit?: number; cursor?: string };
type Key = { t: number; id: string };

const draftCursor = pageCursor(z.object({ t: z.number().int(), id: z.string() }).strict()).extend({ per_page: perPage(50) }).strict();
const newestFirst = (a: Key, b: Key) => b.t - a.t || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const keyOf = (d: Draft) => `${d.channel_id}${d.root_id || ''}`;

async function placesOf(mm: Mm, uid: string, teams: MmTeam[], drafts: Draft[]): Promise<(channelId: string) => string[]> {
  const teamName = new Map(teams.map((t) => [t.id, t.name]));
  // Not the default listing: it leaves out archived channels, whose drafts Mattermost still returns.
  const channels = new Map((await mm.call<(MmChannel & { delete_at: number })[]>(uid, 'GET', '/users/me/channels?include_deleted=true')).map((c) => [c.id, c]));
  const partnerOf = (c: MmChannel | undefined) => (c?.type === 'D' ? dmPartnerId(uid, c.name) : undefined);
  // Not failing when the partners' names cannot be read: they only label the DMs, as in list_my_channels.
  const names = await usernamesOf(mm, uid, drafts.flatMap((d) => partnerOf(channels.get(d.channel_id)) ?? [])).catch((e) => {
    if (!(e instanceof CallAborted) && (e instanceof MmError || e instanceof UpstreamUnavailable)) return new Map<string, string>();
    throw e;
  });
  return (channelId) => {
    const c = channels.get(channelId);
    if (!c) return [];
    const partner = partnerOf(c);
    const displayName = partner ? dmPartner(names.get(partner), partner) : c.display_name || c.name;
    return [channelInline({ id: c.id, name: c.name, displayName, teamId: c.team_id, teamName: teamName.get(c.team_id) ?? '', archived: !!c.delete_at })];
  };
}

function draftLines(d: Draft, place: string[], full: boolean): string[] {
  const t = msg().drafts;
  const head = truncate(d.message, 200);
  const infos = new Map((d.metadata?.files ?? []).map((f) => [f.id, f]));
  const p = d.priority;
  return [
    t.head(d.channel_id, d.root_id),
    ...place,
    t.edited(formatTime(d.update_at)),
    // Not leaving the body's later lines at the margin: one could pass for the heading of another draft.
    ...(full ? [] : indented(head.truncated ? msg().schedule.bodyFirst : msg().schedule.bodyFull, head.text)),
    ...(!full && head.truncated ? [t.bodyCut] : []),
    // Not trusting the IDs and the priority to be well formed: Mattermost saves whatever a client sent for them.
    // Not metadata.files alone: Mattermost leaves out the files it has no information for, though the draft still names them.
    ...(d.file_ids ?? []).map((id) => {
      const f = infos.get(id);
      return msg().format.attachment(f ? fileLine(f) : t.fileUnknown(oneLine(id)));
    }),
    // Not only when a priority is named: with the standard one, which is empty, the user can still request acknowledgement.
    ...(p?.priority || p?.requested_ack || p?.persistent_notifications ? [t.priority(oneLine(String(p.priority ?? '')), !!p.requested_ack, !!p.persistent_notifications)] : []),
    ...(d.type === 'burn_on_read' ? [t.burnOnRead] : []),
    // Not in the middle as in the list: the body may span lines, and last is the only place where it ends unambiguously.
    ...(full ? [msg().schedule.bodyToEnd(d.message)] : []),
  ];
}

async function oneDraft(mm: Mm, uid: string, channel: string, rootId: string): Promise<string> {
  const ch = await resolveChannel(mm, uid, channel, { names: false }).catch((e) => channelError(e, channel));
  const d = (await listDrafts(mm, uid, ch)).find((x) => x.channel_id === ch.id && (x.root_id || '') === rootId);
  const note = await syncDraftsOff(mm, uid) ? [msg().drafts.syncOff] : [];
  if (!d) throw new InputError([msg().drafts.notFound, ...note].join('\n'));
  const placeOf = await placesOf(mm, uid, await myTeams(mm, uid), [d]);
  return [...note, ...draftLines(d, placeOf(d.channel_id), true)].join('\n');
}

async function allDrafts(mm: Mm, uid: string, { limit, cursor }: Args): Promise<string> {
  const startedAt = Date.now();
  const c = cursorOf(draftCursor, cursor);
  const per = c?.per_page ?? limit ?? 20;
  const teams = await myTeams(mm, uid);
  if (!teams.length) throw new InputError(msg().send.noTeamForDrafts);
  // Not a plain concatenation: each team's list repeats the drafts of DMs and group DMs.
  const found = new Map<string, Draft>();
  // Sequential rather than Promise.all: parallel lookups would exceed the per-user concurrency limit.
  for (const t of teams) for (const d of await listDrafts(mm, uid, { teamId: t.id })) found.set(keyOf(d), d);
  const note = await syncDraftsOff(mm, uid) ? [msg().drafts.syncOff] : [];
  if (!found.size && !c) return [...note, msg().drafts.none].join('\n');
  const rows = [...found].map(([id, d]) => ({ d, updatedAt: d.update_at, key: { t: d.update_at, id } }));
  const p = paginate(rows, newestFirst, c, per, startedAt);
  const placeOf = await placesOf(mm, uid, teams, [...p.updated, ...p.body].map((r) => r.d));
  const linesOf = ({ d }: (typeof rows)[number]) => draftLines(d, placeOf(d.channel_id), false);
  const lines = [
    ...note,
    msg().drafts.listHead,
    ...(p.updated.length ? [msg().drafts.updatedHead, ...p.updated.flatMap(linesOf)] : []),
    ...(p.updated.length && p.body.length ? [msg().read.myChannelsMore] : []),
    ...p.body.flatMap(linesOf),
  ];
  // Not ending with render()'s "no more results": the listing is not finished, it has to start over.
  if (p.rest) return [...lines, msg().drafts.rest(p.rest)].join('\n');
  return render({ lines, next: p.next && { ...p.next, per_page: per } });
}

async function listMyDrafts(mm: Mm, uid: string, args: Args): Promise<CallToolResult> {
  if (args.channel === undefined && args.root_id !== undefined) throw new InputError(msg().drafts.rootNeedsChannel);
  return text(args.channel === undefined ? await allDrafts(mm, uid, args) : await oneDraft(mm, uid, args.channel, args.root_id?.toLowerCase() ?? ''));
}

export function registerDraftTools(server: McpServer, ctx: ToolContext): void {
  const schema = {
    channel: z.string().min(1).optional().describe(msg().descriptions.listDraftsChannel),
    root_id: idArg.optional().describe(msg().descriptions.listDraftsRootId),
    limit: limitArg(20, 50),
    cursor: cursorArg(),
  };
  // Cast for the same reason as in tools-read.ts: the SDK's callback type does not resolve for this shape.
  server.registerTool('list_drafts', {
    description: msg().descriptions.listDrafts,
    inputSchema: schema,
    annotations: { readOnlyHint: true },
  }, guarded(ctx, 'list_drafts', async (args: Args, extra: { signal: AbortSignal }) =>
    listMyDrafts({ call: (u, m, p, b) => ctx.mm.call(u, m, p, b, extra.signal) }, ctx.mmUserId, args),
  ) as unknown as ToolCallback<typeof schema>);
}
