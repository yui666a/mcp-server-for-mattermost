import type { McpServer, ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { msg } from '../i18n/index.ts';
import { log } from '../log.ts';
import { CallAborted, MmError, RateLimited, Reauthorize, UpstreamUnavailable } from '../mattermost/client.ts';
import { formatTime, indented, InputError, oneLine, unformat } from './format.ts';
import { myTeams, resolveChannel, type Mm, type MmChannelFull, type MmTeam } from './resolve.ts';
import { failure, failureText, guarded, text, type ToolContext } from './tool.ts';
import { channelError, channelLines } from './tools-read.ts';
import { worded, type Wording } from './tools-send.ts';

const TYPES = { public: 'O', private: 'P' } as const;
// Checked here rather than left to Mattermost: it answers 500 to a name over 64 characters, which would read as a passing failure to retry.
const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const EXISTS = 'store.sql_channel.save_channel.exists.app_error';

type Channel = MmChannelFull & { creator_id: string; create_at: number; delete_at: number };

const kindOf = (type: string) => msg().read.kinds[type] ?? type;
const linesOf = (c: Channel, team: MmTeam): string[] => [
  ...channelLines({ id: c.id, name: c.name, displayName: c.display_name, teamId: team.id, teamName: team.name, archived: !!c.delete_at }),
  msg().read.typeLine(kindOf(c.type)),
];

// Not counting the characters here: Mattermost counts code points and zod UTF-16 units, so a text with emoji that Mattermost accepts would be refused.
const tooLong = (): [number, string, string][] => [
  [400, 'model.channel.is_valid.display_name.app_error', msg().channels.displayNameTooLong],
  [400, 'model.channel.is_valid.purpose.app_error', msg().channels.purposeTooLong],
  [400, 'model.channel.is_valid.header.app_error', msg().channels.headerTooLong],
];

// A function rather than a constant: the descriptions follow the language at registration time.
const createSchema = () => ({
  type: z.enum(['public', 'private']).describe(msg().descriptions.createType),
  // Not a zod regex: the SDK's generic validation error would not say to put Japanese in display_name.
  name: z.string().describe(msg().descriptions.createName),
  display_name: z.string().describe(msg().descriptions.createDisplayName),
  team: z.string().optional().describe(msg().descriptions.createTeam),
  purpose: z.string().optional().describe(msg().descriptions.createPurpose),
  header: z.string().optional().describe(msg().descriptions.createHeader),
});
type CreateArgs = { type: keyof typeof TYPES; name: string; display_name: string; team?: string; purpose?: string; header?: string };

// Not every failure: after a refusal or before the request went out, nothing was done. Not an aborted call either: there is no one left to read the output.
const mayHaveRun = (e: unknown): boolean => (e instanceof RateLimited
  ? !!e.doubt
  : (e instanceof Reauthorize || (e instanceof UpstreamUnavailable && !(e instanceof CallAborted))) && e.sent);

// Not an InputError: tool_call would count an outage as input the tool refused.
function unsure(uid: string, tool: string, e: unknown, lines: string[]): CallToolResult {
  log('tool_interrupted', { mm_user_id: uid, tool, outcome: failure(e).outcome });
  return text([failureText(e), ...lines].join('\n'), true);
}

// Not taking the first of several teams: the channel would appear, without a word, to people the user did not mean.
async function pickTeam(mm: Mm, uid: string, spec: string | undefined): Promise<MmTeam> {
  const teams = await myTeams(mm, uid);
  if (!teams.length) throw new InputError(msg().channels.noTeams);
  if (spec === undefined && teams.length === 1) return teams[0];
  const s = spec === undefined ? undefined : unformat(spec).toLowerCase();
  const found = teams.find((t) => t.id === s || t.name === s);
  if (found) return found;
  throw new InputError([
    spec === undefined ? msg().channels.teamNeeded : msg().channels.teamNotFound(oneLine(spec)),
    ...teams.map((t) => msg().channels.team(t.name, t.id, oneLine(t.display_name || t.name))),
  ].join('\n'));
}

// Not returned as a success even when the caller created it: the same name may have been used earlier for another purpose, and a post meant for a new channel would go to its members.
async function existing(mm: Mm, uid: string, team: MmTeam, name: string, type: string): Promise<InputError> {
  const m = msg().channels;
  let detail: string[];
  try {
    const c = await mm.call<Channel>(uid, 'GET', `/teams/${team.id}/channels/name/${name}?include_deleted=true`);
    const same = c.type === type;
    detail = [
      ...linesOf(c, team),
      m.createdAt(formatTime(c.create_at)),
      ...(c.delete_at ? [m.existsArchived] : [
        ...(same ? [] : [m.existsOtherType]),
        c.creator_id !== uid ? m.existsOther : same ? m.existsMine : m.existsMineOtherType,
      ]),
    ];
  } catch (e) {
    if (e instanceof CallAborted) throw e;
    detail = e instanceof MmError && (e.status === 403 || e.status === 404) ? [m.existsHidden] : [m.existsUnchecked, failureText(e)];
  }
  return new InputError([m.exists(name, team.name), ...detail].join('\n'));
}

async function createChannel(mm: Mm, uid: string, args: CreateArgs): Promise<CallToolResult> {
  const name = unformat(args.name);
  if (!NAME.test(name)) throw new InputError(msg().channels.nameInvalid(oneLine(name)));
  // Not left to Mattermost: it accepts a display name of spaces and creates a channel without one.
  const displayName = unformat(args.display_name);
  if (!displayName) throw new InputError(msg().channels.displayNameEmpty);
  const team = await pickTeam(mm, uid, args.team);
  const type = TYPES[args.type];
  const wording: Wording = {
    id: [
      ...tooLong(),
      [400, 'model.channel.is_valid.name.app_error', msg().channels.nameInvalid(name)],
      [400, 'model.channel.is_valid.1_or_more.app_error', msg().channels.nameInvalid(name)],
    ],
    status: [[403, msg().channels.createForbidden(kindOf(type), team.name)]],
  };
  const created = mm.call<Channel>(uid, 'POST', '/channels', { team_id: team.id, type, name, display_name: displayName, purpose: args.purpose, header: args.header })
    .catch(async (e) => { throw e instanceof MmError && e.status === 400 && e.id === EXISTS ? await existing(mm, uid, team, name, type) : e; });
  let c: Channel;
  try {
    c = await worded(created, wording);
  } catch (e) {
    if (!mayHaveRun(e)) throw e;
    return unsure(uid, 'create_channel', e, [msg().channels.createUnknown]);
  }
  return text([msg().channels.created, ...linesOf(c, team)].join('\n'));
}

const updateSchema = () => ({
  channel: z.string().min(1),
  purpose: z.string().optional().describe(msg().descriptions.updatePurpose),
  header: z.string().optional().describe(msg().descriptions.updateHeader),
});
type UpdateArgs = { channel: string; purpose?: string; header?: string };

async function updateChannel(mm: Mm, uid: string, args: UpdateArgs): Promise<CallToolResult> {
  const m = msg().channels;
  const { none, purposeLabel, headerLabel } = msg().read;
  const fields = ([['purpose', purposeLabel], ['header', headerLabel]] as const).filter(([key]) => args[key] !== undefined);
  if (!fields.length) throw new InputError(m.nothingToUpdate);
  const ch = await resolveChannel(mm, uid, args.channel).catch((e) => channelError(e, args.channel));
  const old = ch.raw;
  const beforeLines = (list: typeof fields) => list.flatMap(([key, label]) => indented(m.before(label), old[key] || none));
  const noteFor = (list: typeof fields) => (list.some(([key]) => old[key]) ? [m.restoreNote] : []);
  const wording: Wording = {
    id: [
      ...tooLong(),
      [400, 'app.channel.update.bad_id', m.updateArchived],
      [400, 'api.channel.patch_update_channel.update_direct_or_group_messages_not_allowed.app_error', m.directPurpose],
    ],
    status: [[403, `${m.updateForbidden}${msg().common.retrySoon}${m.askAdminUpdate}`]],
  };
  let now: MmChannelFull;
  try {
    now = await worded(mm.call<MmChannelFull>(uid, 'PUT', `/channels/${ch.id}/patch`, { purpose: args.purpose, header: args.header }), wording);
  } catch (e) {
    if (!mayHaveRun(e)) throw e;
    return unsure(uid, 'update_channel', e, [m.updateUnknown, ...channelLines(ch), ...beforeLines(fields), ...noteFor(fields)]);
  }
  const changed = fields.filter(([key]) => now[key] !== old[key]);
  return text([
    changed.length ? m.updated : m.notUpdated,
    ...channelLines(ch),
    ...fields.flatMap((f) => {
      const [key, label] = f;
      return changed.includes(f)
        ? [...beforeLines([f]), ...indented(m.now(label), now[key] || none)]
        : indented(m.unchanged(label), now[key] || none);
    }),
    ...noteFor(changed),
  ].join('\n'));
}

export function registerChannelTools(server: McpServer, ctx: ToolContext): void {
  const mmOf = (signal: AbortSignal): Mm => ({ call: (u, m, p, b) => ctx.mm.call(u, m, p, b, signal) });
  server.registerTool('create_channel', {
    description: msg().descriptions.createChannel,
    inputSchema: createSchema(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  }, guarded(ctx, 'create_channel', async (args: CreateArgs, extra: { signal: AbortSignal }) => createChannel(mmOf(extra.signal), ctx.mmUserId, args),
  ) as unknown as ToolCallback<ReturnType<typeof createSchema>>);
  server.registerTool('update_channel', {
    description: msg().descriptions.updateChannel,
    inputSchema: updateSchema(),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  }, guarded(ctx, 'update_channel', async (args: UpdateArgs, extra: { signal: AbortSignal }) => updateChannel(mmOf(extra.signal), ctx.mmUserId, args),
  ) as unknown as ToolCallback<ReturnType<typeof updateSchema>>);
}
