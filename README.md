# mcp-server-for-mattermost

[日本語](README-ja.md)

A remote [MCP](https://modelcontextprotocol.io/) server that lets AI clients (claude.ai, Claude Code, Codex CLI, and other MCP clients) read and post to Mattermost **as each user**.
Users add one URL as a connector and sign in with their own Mattermost account; the server only ever sees and does what that user can.

> The language of tool descriptions, tool output, and the consent page is chosen with the `LOCALE` environment variable (`en` or `ja`, default `en`).
> The documents under `docs/` exist in both English and Japanese (the Japanese versions end in `-ja.md`).

## Why this exists

Mattermost ships an official MCP server inside the [Mattermost Agents plugin](https://mattermost.com/blog/mattermost-mcp-server/).
Its documentation lists Mattermost Server v12.0 or later, and an Enterprise license or higher to turn on the HTTP endpoint that external clients connect to.
It offers a much larger tool catalog (about 120 tools).
If you have that license and version, it is the natural choice.

This project targets the other case:

- **Standalone.** It runs as its own container beside an existing Mattermost and needs no plugin. It talks to Mattermost only through the REST API and its OAuth 2.0 service provider.
- **Works with Team Edition.** It is developed and tested against Mattermost Team Edition 11.7.15.
- **Per-user OAuth with its own authorization server.** MCP clients register themselves (Dynamic Client Registration) and receive tokens that are valid only for this server. The user's Mattermost tokens are kept server-side, encrypted, and are never handed to the MCP client (no token passthrough). Every authorization shows a consent page that displays the client's redirect URI.
- **Scheduled posts on Team Edition.** Mattermost's scheduled-post API is not available on Team Edition, so the server stores scheduled posts itself and posts them with the user's token when they are due.
- **Guard rails for an LLM caller.** It suppresses duplicate posts when a client retries, edits and deletes only the user's own posts, refuses to delete a thread root that has replies, does not overwrite a different draft unless asked, and clears a draft with the same text in the same place once that text is posted with `send_message` (a draft with attachments is kept, and scheduled posts leave it).

## Tools

| Tool | Purpose |
|---|---|
| `search_posts` | Search messages in the user's teams with Mattermost search syntax (`from:`, `in:`, `before:`, ...). `in:` accepts channel names, `@username` and `@a,b` (group DM) too, without creating a DM |
| `read_channel` | Read a channel's posts, newest first, or oldest first from the first unread post or over a date and time range |
| `read_thread` | Read a thread's root and replies, oldest first |
| `get_post` | Read one post by post ID or permalink URL |
| `get_file` | Read an attached file; images are returned as a preview image, and text (UTF-8, or Shift_JIS or EUC-JP for csv/tsv/txt/log) as up to its first 10,000 characters |
| `prepare_download` | Issue a one-time URL for downloading the original bytes of an attached file with `curl`, to a save path the AI chooses; for clients that can run commands on the PC, such as Claude Code and Codex CLI |
| `search_files` | Find attached files by name with Mattermost search syntax (`from:`, `in:`, `ext:`, ...) |
| `list_saved_posts` | List the user's saved (flagged) posts, newest first |
| `search_channels` | Find channels (public, joined private, DMs, group DMs) by name |
| `list_my_channels` | List joined channels by most recent post |
| `list_my_teams` | List joined teams with their names, display names, IDs, and descriptions |
| `get_channel` | Channel type, purpose, header, member count, and pinned posts |
| `list_channel_members` | List the members of a channel the user can read (usually a joined one), ordered by username |
| `get_unreads` | Unread channels and, with collapsed reply threads, unread threads |
| `get_mentions` | Posts that mention the user, optionally only the unread ones |
| `list_followed_threads` | List followed threads, newest reply first, with collapsed reply threads |
| `follow_thread` / `unfollow_thread` | Follow or unfollow a thread |
| `mark_as_read` | Mark channels and threads read, skipping channels with posts by anyone else after the newest post read |
| `search_users` | Find users by name or username |
| `get_user` | A user's profile with time zone, local time, and status |
| `send_message` | Post to a channel, a thread, or a DM (creates the DM for `@username` or the group DM for `@a,b` if it does not exist yet), optionally with small inline files or files uploaded through `prepare_upload`; clears a draft with the same text afterwards unless the draft has attachments |
| `prepare_upload` | Issue a one-time URL for uploading local files (screenshots, PDFs, photos) with `curl` (creates the DM for `@username` or the group DM for `@a,b` if it does not exist yet); for clients that can run commands on the user's machine, such as Claude Code and Codex CLI |
| `add_reaction` / `remove_reaction` | Add or remove the user's own reaction |
| `save_post` / `unsave_post` | Save (flag) a post in a joined channel, or remove it from the saved posts |
| `pin_post` / `unpin_post` | Pin or unpin a post in a joined channel (unpinning also removes pins made by others) |
| `create_channel` | Create a public or private channel; if the name is taken, the error shows the existing channel when the user can see it |
| `update_channel` | Change a channel's purpose or header (for a DM or group DM, only the header), returning the previous values |
| `edit_message` / `delete_message` | Edit or delete the user's own post |
| `save_draft` | Save a Mattermost draft for the user to send from the UI (creates the DM for `@username` or the group DM for `@a,b` if it does not exist yet); sending the same text with `send_message` clears it unless the user added attachments in the UI |
| `list_drafts` | List the user's saved drafts in all teams, last edited first; given a `channel` (and `root_id` for a reply draft), return that one with its full text |
| `schedule_message` | Schedule a post for a later time (1 minute to 30 days ahead), creating the DM for `@username` or the group DM for `@a,b` if it does not exist yet, optionally with files uploaded through `prepare_upload` |
| `list_scheduled_messages` | List the user's scheduled posts with status, attached files, and permalink; given an `id`, return that one with its full text |
| `update_scheduled_message` / `cancel_scheduled_message` | Change or cancel a pending scheduled post |
| `search_emoji` | Find custom emoji by part of their name, for `add_reaction` and `set_custom_status` (standard emoji are not included) |
| `set_status` | Set the user's own status (online, away, do not disturb with an optional end time, offline) |
| `set_custom_status` / `clear_custom_status` | Set or clear the user's own custom status (emoji, text, expiry) |
| `add_channel_members` | Add up to 20 users to a public or private channel, reporting who was added, who already was a member, and who was not added and why (users added to a private channel, and guests added to a public one, can read its past posts) |
| `join_channel` | Join a public channel |
| `set_post_reminder` | Set a reminder for the user about a post (1 minute to 400 days ahead); Mattermost sends it as a DM from its system bot, up to about 5 minutes late. Setting it again replaces the time, and Mattermost has no way to list or cancel reminders |

Times are handled in the time zone set by `TIME_ZONE` (an IANA time zone name, default `UTC`): a time for `schedule_message`, `set_status` (`dnd_until`), `set_custom_status` (`until`), or `set_post_reminder` written without an offset (`YYYY-MM-DDTHH:mm[:ss[.sss]]`) is read as a `TIME_ZONE` time, so append `Z` or `+hh:mm` (`-hh:mm`) for another zone. In a `TIME_ZONE` with daylight saving time, a time without an offset that the clocks skip is an error, and one that occurs twice is read as the earlier one (give an offset to mean the later one). Search dates (`on:`, `before:`, `after:`) are days in `TIME_ZONE`, and output shows each time in both UTC and `TIME_ZONE` (UTC only when `TIME_ZONE` is UTC).

Each post in the output of the read tools also shows its message attachments (the formatted content bots and webhooks post, which Mattermost's default database search does not cover), its reactions with who reacted, when it was edited, and whether it is a system message. For the threads listed by `get_unreads` and `list_followed_threads`, each post shows only that there are reactions, because Mattermost's thread list usually does not return them (who reacted is shown when it does). `get_post` shows who reacted.

Read-only tools carry the MCP `readOnlyHint` annotation so clients can ask before writes.

## Architecture

```text
MCP client ──(MCP token)──> mcp-server-for-mattermost ──(user's Mattermost token)──> Mattermost REST API
     │                                │
     └─ sign-in: /mcp/oauth/authorize ─> consent page ─> Mattermost /oauth/authorize (login)
```

- Streamable HTTP at `<PUBLIC_URL>/mcp`, stateless, POST only.
- OAuth metadata at `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-authorization-server/mcp` (path-inserted form, so it can share an origin with Mattermost's own metadata).
- One confidential OAuth app registered in Mattermost; one process; state in a SQLite file.
- Per-user and global limits on Mattermost API calls (300 and 600 per minute), plus timeouts and concurrency caps.

The full design is in [docs/superpowers/specs/2026-11-01-mattermost-mcp-design.md](docs/superpowers/specs/2026-11-01-mattermost-mcp-design.md).

## Requirements

- Mattermost with the OAuth 2.0 service provider enabled. Tested with Team Edition 11.7.15; run the integration tests before using another version.
- Node.js 26 or later and pnpm 11 (pinned through `packageManager`) for development; Docker for running the server and the local Mattermost.
- An HTTPS origin for the server and a reverse proxy in front of it.

## Quick start (local)

```bash
pnpm install
pnpm dev:up    # starts Mattermost 11.7.15 on http://localhost:8065 and writes dev/.state.json
```

`pnpm dev:up` creates the users `admin`, `alice`, and `bob` (password `Passw0rd!dev123`), two teams, the load-test users `load1` to `load6`, and an OAuth app whose callback is `http://localhost:3000/mcp/oauth/callback`.
Set `MATTERMOST_IMAGE_TAG` to try another Mattermost version.

Start the server against it:

```bash
export PUBLIC_URL=http://localhost:3000 MM_URL=http://localhost:8065
export MM_OAUTH_CLIENT_ID=$(node -p "require('./dev/.state.json').oauth.clientId")
export MM_OAUTH_CLIENT_SECRET=$(node -p "require('./dev/.state.json').oauth.clientSecret")
export TOKEN_ENC_KEY=$(openssl rand -base64 32) DB_PATH=/tmp/mcp-dev.sqlite
pnpm start
curl -s http://localhost:3000/.well-known/oauth-protected-resource/mcp
```

The consent page sets a `__Host-` cookie with `Secure`, so to sign in from a real MCP client, put the server behind an HTTPS tunnel, set `PUBLIC_URL` to the tunnel's origin, and point the OAuth app at it with `node dev/setup.ts --callback https://<tunnel>/mcp/oauth/callback`.

Tests:

```bash
pnpm test        # unit tests
pnpm typecheck
pnpm test:int    # integration tests against the local Mattermost (needs pnpm dev:up)
pnpm dev:down    # stop the local Mattermost and delete its data
```

## Deploying

See [docs/deployment.md](docs/deployment.md) for the Mattermost settings to check, creating the OAuth app, environment variables, a `compose.yml` example, and the reverse-proxy requirements with an nginx example.
The server can share Mattermost's origin (under `/mcp`) or run on its own host.

## Connecting a client

Use `<PUBLIC_URL>/mcp`, for example `https://mcp.example.com/mcp`.

- **Claude Code**: `claude mcp add --transport http mattermost https://mcp.example.com/mcp`, then sign in from `/mcp`.
- **claude.ai**: add a custom connector with the URL.
- **Codex CLI**: `codex mcp add mattermost --url https://mcp.example.com/mcp`, then `codex mcp login mattermost`.

Measured client behavior is in [docs/measurements.md](docs/measurements.md).

## Documentation

- [docs/deployment.md](docs/deployment.md): deploying on your own infrastructure
- [docs/operations.md](docs/operations.md): post-deploy checks, logs, admin commands, upgrading Mattermost and this server, backup and restore, troubleshooting
- [docs/measurements.md](docs/measurements.md): measured Mattermost OAuth behavior, client compatibility, load test
- [docs/superpowers/specs/2026-11-01-mattermost-mcp-design.md](docs/superpowers/specs/2026-11-01-mattermost-mcp-design.md): design

## License

[MIT](LICENSE)

Mattermost is a trademark of Mattermost, Inc. This project is not affiliated with, sponsored by, or endorsed by Mattermost, Inc.
