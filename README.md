# Discord Surface

Use Discord to send instructions to an existing Codex or Claude Code session and receive its
replies.

Discord Surface runs locally. One Gateway receives Discord events, SQLite stores bindings and
message progress, and the native session does the work. A binding connects a channel to one
session UUID and generation. Installing or restarting the adapter does not create a replacement
session or change native approval settings.

## What it supports

| Use | How |
| --- | --- |
| Talk to an existing session | Bind a channel to that session and use its native delivery integration. |
| Keep ticket discussions separate | Open or enroll a public thread under a bound channel. Messages waiting for an unready thread stay in that thread's queue. |
| Publish a milestone or file | Post from the bound session with a stable dedupe key. |
| Ask for a decision | Ask a question with buttons and retain its answer. |
| Exchange work between sessions | Send signed requests and correlated results through the CLI or peer MCP tools. |

## How the parts connect

Each arrow names the flow it carries, numbered in the table below. Where a check guards the
crossing, the label states what must match before the receiving side trusts it.

```mermaid
flowchart TB
  operator(["Operator"])
  discord["Discord<br/>bot account"]

  subgraph host["This host, one OS user"]
    secret[("Secret file with DISCORD_TOKEN<br/>Gateway, CLI and mcp read it<br/>only if owner-only")]
    store[("State directory 0700<br/>SQLite store 0600")]
    gateway["Gateway"]
    question["Decision question service"]
    cli["CLI callers<br/>run by a bound session"]
    mcp["mcp peer tools<br/>stdio server run by a bound session"]
    subgraph sessions["Bound native sessions"]
      codex["Codex session"]
      listener["Claude listener<br/>claude-monitor or claude-channel"]
      claude["Claude Code session"]
    end
  end

  operator -->|"1, 3b: message or button click"| discord
  discord -->|"1, 4b: configured guild and operator, or a packet signed for this binding"| gateway
  discord -->|"3b: click by the configured operator on the presented message and key, binding unchanged"| gateway
  gateway -->|"1, 3b, 4b: queued for the bound session UUID on a codex app-server stdin"| codex
  gateway -->|"1, 3b, 4b: owner-only socket, session UUID, generation and saved message must match"| listener
  listener -->|"payload file 0600 or channel notification"| claude
  sessions ~~~ cli
  sessions ~~~ mcp
  codex -.->|"2: transcript read by the Gateway, same reply check"| gateway
  cli -->|"2: reply must match the message ID, session UUID and generation"| store
  listener -->|"2: claude-channel reply tool, same reply check"| store
  store -->|"2: saved reply"| gateway
  gateway -->|"2: reply, rechecked against the current binding"| discord
  cli -->|"2, 3a, 4a: post, question or signed request for an active binding's session UUID and generation"| discord
  cli -->|"3a: register the question"| question
  gateway -->|"3b: settle and read the answer"| question
  mcp -->|"4a: caller maps to one active binding, packet signed with a key from the bot token"| discord
```

| Flow | Path |
| --- | --- |
| 1 | An instruction from Discord is saved, then delivered to the bound session. |
| 2 | A reply goes back through the Gateway. A post goes to Discord from the CLI process. |
| 3a, 3b | A session asks a question with buttons, then the operator's click is settled and returned to that session. |
| 4a, 4b | One session posts a signed request through its peer tools or `agent-send`, and the recipient's Gateway delivers it to the recipient session. |

The bot token stays in the secret file and in the memory of the processes that read it. The store
records the secret file's path, not the token. Replies to instructions go out through the
Gateway. Posts, questions and peer packets go to Discord from the CLI or `mcp` process itself,
using the bot token.

The main local commands take these values:

| Command | Caller supplies | Also checked |
| --- | --- | --- |
| `native-reply`, `claude-reply` | Message ID, session UUID and generation | They must match the saved message and the current binding. |
| `post`, `claude-post` | Session UUID and generation | An active binding in the configured guild must match. |
| `ordinary-post`, `ordinary-claude-post` | Channel ID, session UUID and generation | The caller's own session identity must match that binding. |
| `decision-present` | A request file naming the channel, session UUID and generation | On an ordinary binding, the caller's own session identity must match. |
| `agent-address` | Channel ID, session UUID and generation | Returns that binding's address, signed with a key from the bot token. On an ordinary binding, the caller's own session identity must match. |
| `agent-send` | Channel ID, session UUID, generation, and for a request the signed address of the recipient | The address signature must verify. A result follows the recorded request. On an ordinary binding, the caller's own session identity must match. |
| `mcp` tools | No identity in the call | The caller's own session identity must map to exactly one active binding. |

The diagram does not show these limits:

- Local callers are not authenticated beyond the OS user. A session UUID and generation are
  not secrets. `native-reply` and `claude-reply` on any binding, and `post`, `claude-post`,
  `decision-present`, `agent-address` and `agent-send` on a conductor binding, accept any caller
  that can open the state directory and name a matching session UUID and generation. The
  owner-only modes on the state directory and secret file stop other OS users from opening
  them. They do not separate processes that run as the same user, and they do not hide the
  message text described below from other users.
- "Owner-only" means the group and other permission bits are clear. The adapter does not check
  access control lists, so an ACL entry that grants another user read access passes the check.
- Instruction text reaches Codex on the standard input of a `codex app-server --listen stdio://`
  process that the adapter starts for each send: each instruction prompt on the default route,
  and each forwarding prompt on a courier route. That command line is fixed and carries no
  message text, so other local accounts cannot read the prompt with `ps`. Decision question text
  and menu labels also reach the decision question service on standard input, not on its command
  line.
- A caller's own session identity is not a signed credential. For Codex it comes from the calling
  process's `CODEX_SESSION_ID` and `CODEX_THREAD_ID` environment. For Claude Code it comes from
  the local caller-identity integration described under the Claude binding below.
- Packets are signed with a key derived from the bot token, so any process that can read the
  token can sign a packet. The receiving Gateway also requires the packet's target to equal its
  current binding, including the generation.
- Discord authenticates the operator. The adapter compares the user and guild IDs that Discord
  reports with the configured IDs.
- The Claude listener does not identify the process that connects to its socket. The socket's
  0600 mode and its owner-only directory decide who can connect.
- The `codex app-server` process reaches the session with Codex's own access. The adapter adds
  no credential to that call.
- The diagram shows the default Codex route. When `start` selects a courier route, the Gateway
  queues Codex instructions for that route's channel to the registered courier session instead.
  The package does not install the courier session's native hook. The operator must configure
  that hook to run the courier guard. Without it, forwarding has no guard. See [Gateway and
  courier routes](docs/runtime-reference.md#gateway-and-courier-routes).
- The decision question service is an external command. The adapter trusts the question
  identity, answer keys and settled answer that it returns.
- The adapter creates the state directory with mode 0700 and resets it to 0700 when it opens the
  store, but continues if that reset fails. It sets the database file to 0600 on every writable
  open and refuses the open if it cannot.
- `peer_list` shows every active binding in the configured guild to any caller that has a binding.

## Message notifications

Milestones stay silent. Add `--page` to `post`, `claude-post`, `ordinary-post`, or
`ordinary-claude-post` when the operator must act elsewhere. The page mentions only the
configured operator. A decision ask always mentions the operator and takes no flag.

A choice or approval is always a decision ask. Use `decision-present` so the operator can answer
with its buttons. If the response needs a name, identifier, or URL that buttons cannot carry, send
a page that says where to reply.

The [runtime
reference](docs/runtime-reference.md)
covers these commands, their required identities, and recovery after interrupted operations.

## Install and configure

The package is private. Use the release commit or tarball supplied for your installation and
follow [INSTALL.md](INSTALL.md). That guide covers building, installing into a dedicated prefix,
configuring credentials, and checking the host.

You need Node **26.8.1 or later in the 26.x line**, Git, npm, a Discord bot, and an existing
authenticated native session. The runtime uses SQLite, Unix sockets, process inspection, and
BSD-style `lockf`. Linux and Windows runtime support require separate qualification. A passing
build or package import does not establish native delivery on another OS.

The bot must be able to view the intended channels, read their history, send messages, and add
receipt reactions. Enable its [Message Content
intent](https://docs.discord.com/developers/events/gateway#enabling-privileged-intents) in the
Developer Portal. The client requests `Guilds`, `GuildMessages`, and `MessageContent`.

Configuration needs the guild ID, the operator's user ID and the path to the secret file. Provider
category IDs are optional. `provision` and `handoff` use them, or take `--category-id` instead.
Keep the state directory private and the bot's `DISCORD_TOKEN` in an owner-only dotenv file. Every
command that reads the token refuses the file if any group or other permission bit is set. The
[configuration example](INSTALL.md#configure-on-a-compatible-host) shows the exact command.

Examples below use a built source checkout. For an installed package, replace `src/cli.js` with
that release's absolute installed CLI path. Use the same release and state directory for every
caller.

## Run the Gateway

Run the long-lived Gateway in its own terminal or through the installation's existing service:

```sh
node src/cli.js start --state-dir "$HOME/.config/discord-surface"
```

Inspect it from another terminal:

```sh
node src/cli.js status --state-dir "$HOME/.config/discord-surface"
```

Use `stop --state-dir <directory>` for a normal shutdown. Keep one Gateway consumer for the
installation. Coordinate a shared deployment before starting another host against the same
guild, since local locks do not coordinate hosts.

### Shrink a large store

A binding readiness receipt is written only when the binding's readiness or its detail changes,
and every such change is kept. A store written by an earlier release can hold long runs of
identical readiness receipts. To remove them, stop the Gateway and every other process that
uses the store, then run:

```sh
node src/cli.js compact-store --state-dir "$HOME/.config/discord-surface"
```

The command copies the store and removes each readiness receipt that repeats the previous
receipt for its channel exactly. The first receipt of each run stays. It writes a compacted
copy and checks it: the SQLite integrity and foreign key checks, the same readiness answers for
every agent result and every receipt position, unchanged receipt ids and id counter, and an open
by this release. It then prints the sizes and leaves the store unchanged. Add `--swap` to replace the
store with the checked copy. The original stays beside it as
`surface.sqlite.before-compact-<time>`.

While it runs it needs free disk of about twice the store's size: a full copy, the journal
SQLite keeps while it deletes from that copy, and the compacted file. It refuses while the
Gateway or any other process has the store open, and every other command refuses while it runs.

To undo a swap, stop the Gateway and every other process that uses the store, then rename
`surface.sqlite.before-compact-<time>` over `surface.sqlite`.

If the swap ends with `the swap is done but not yet durable`, the compacted store is in place
and the original is kept at the path it names, but the directory could not be synced. The
command exits 1. Do not run the swap again. Start the Gateway as usual and check `status` after
the next restart.

A store, journal or write-ahead log that is not a regular file, a FIFO for example, is refused at
once with a line that names it, and nothing is changed. The five opens of the store, of its copy
and of the compacted copy, each with its first read, have a 15 second limit. A run that reaches it
prints `discord-surface: compact-store database read timed out after 15000 ms` and ends the way a
killed run does. The two steps that write the copy and the compacted copy have no limit, because
each opens its file and copies into it in one step, and that time grows with the store. The
command makes each of those files itself first and fails at once, changing nothing, when anything
is already at that name. If a step still waits, as it can when its file is swapped for a FIFO you
cannot write after the command made it, the command prints nothing and does not end. Stop it with
Ctrl-C. The store is unchanged, and the stopped run leaves `surface.sqlite.maintenance` and
`surface.sqlite.compact-*` files, the FIFO among them, so clear them as for a killed run.

If it is killed, other commands open the store again, and the next run refuses until you remove
`surface.sqlite.maintenance`. The next run does not use any `surface.sqlite.compact-*` files a
killed run left, and they can be deleted. A run killed after it
names the original `surface.sqlite.before-compact-<time>` and before it replaces the store
leaves that name pointing at the live store, not at a copy. `ls -i surface.sqlite
surface.sqlite.before-compact-*` then prints the same inode number for both, and the extra name
can be removed.

## Ordinary Codex session binding

Run this from the **existing Codex session's own command context**:

```sh
node src/cli.js ordinary-bind \
  --state-dir "$HOME/.config/discord-surface" \
  --channel-id EXISTING_CHANNEL_ID
```

The command verifies the caller against its transcript and binds an existing channel. A quoted
`--channel '#channel-name'` can select an unambiguous channel name. Do not copy another
session's identity into the environment.

Standard Codex intake queues a follow-up turn with `thread/queue/add`, the method behind
`codex queue --thread`. Delivery during an
active turn needs a separately qualified courier route and a trusted native hook. Selecting a
route or installing its guard does not establish that delivery works. See [Gateway and courier
routes](docs/runtime-reference.md#gateway-and-courier-routes).

## Ordinary Claude session binding

Run this from the **existing Claude Code session's own command context**:

```sh
node src/cli.js ordinary-claude-bind \
  --state-dir "$HOME/.config/discord-surface" \
  --channel-id EXISTING_CHANNEL_ID \
  --endpoint SHORT_OWNER_ONLY_SOCKET_PATH \
  --transcript /absolute/path/to/the/current/session.jsonl
```

This requires the local caller-identity integration at
`~/.claude/hooks/session-chat-binding.mjs`, which the package does not install. The transcript
must belong to the caller. Choose a short absolute socket path in a directory you own. The
listener refuses a directory you do not own or that has any group or other permission bit set,
and sets the socket to 0600.
The command verifies that identity and cannot select a different session.

After binding, use the returned native ID and endpoint to start `claude-monitor` through that
same session's native **Monitor** tool. A session already launched with the [Channels
flags](docs/runtime-reference.md#claude-channels-configuration) may use `claude-channel` instead.
Run one listener per socket.

[Claude attachment
details](docs/runtime-reference.md#ordinary-claude-session-binding)
include the Monitor command, acknowledgment handling, and listener recovery.

See [Resume a bound Claude session](docs/runtime-reference.md#resume-a-bound-claude-session)
for automatic Channels attachment and how to verify it after resume.

## Verify delivery

Send one real instruction to the bound channel. Confirm that it reaches the intended native
session, receives its acknowledgment, and produces a reply in Discord correlated with the source
message. Then verify one explicit milestone post from that session. The [installation
checklist](INSTALL.md#essential-live-check-and-return-receipt) records the evidence to keep.

These observations mean different things:

| Observation | What it establishes |
| --- | --- |
| `status.gateway.state: running` | The recorded process identity matches. Discord connectivity is still unverified. |
| A receipt reaction or saved-message receipt | The input was saved. |
| A native acknowledgment | The native owner recorded pickup. |
| A correlated reply visible in Discord | The reply reached Discord for that source message. |
| A saved button answer | The question handler recorded the answer. Native return still needs verification. |

If a route is pending, unavailable, or has a history gap, retain its session and saved messages.
Inspect the reported boundary before using a scoped recovery command. Uncertain submissions or
sends must not be replayed on the strength of a timeout. See [delivery and
recovery](docs/runtime-reference.md#delivery-and-recovery).

## Authenticated peer MCP

The `mcp --provider codex|claude` command exposes `peer_list`, `peer_send`, `peer_result`, and
`post` over stdio. It reads the bot token from the secret file and signs each packet itself.
Every tool call resolves the caller's own session identity to exactly one active binding.
Register it through a native integration that supplies the current caller identity and loads the
tools into that same session. Saving server configuration alone does not do either.

A new peer request needs a ready caller and recipient, each with one ready enrolled child.
Results follow the request's recorded return route. A sent packet does not establish native
pickup or completion.

See [peer MCP setup and tool
arguments](docs/runtime-reference.md#authenticated-peer-mcp).

## Development

From a clean checkout:

```sh
npm ci
npm run build
npm run typecheck
```

Use the repository's supervised entries for the full suite and package check:

```sh
python3 -I scripts/full-gate/supervisor.py -- npm test
python3 -I scripts/full-gate/supervisor.py -- npm run package-smoke
```

Unset `NODE_OPTIONS` and configure the host's admission command and time allowances as described
in [INSTALL.md](INSTALL.md#build-and-inspect-the-package). The test entry builds, typechecks,
and runs the explicitly registered files serially. New suites must be added to `scripts.test` in
`package.json`, and the runner runs only `.js` and `.cjs` files under `test/`. A test file left
out on purpose goes in the exclusion list in `test/test-registration.test.js` with its reason.
That test fails on any `.test.js` or `.test.cjs` file under `test/` that is in neither list, and
on any `.test.mjs`, `.test.ts`, `.test.cts` or `.test.mts` file there that is not excluded, since
the runner cannot run it.

Exit 98 with one `APERTURE-GATE-INDETERMINATE` line means no verdict, and the line's reason
says what to do. Exit 98 without the line also means no verdict, with the reason unknown. It is
never a pass and never a test failure, even when the command itself exited 98. The supervisor
rewrites that token as `BODY-REPORTED-INDETERMINATE` everywhere in the command's output, except
the one line it selects as its own declaration. When it rewrites or withholds output, it keeps
the original and names the file: in its own declaration when it writes one, otherwise in one
stderr line.

A run cancelled with SIGINT, SIGTERM or SIGHUP relays no more of the command's output. Once its
processes are proven gone, it gets five seconds, counted from the later of the signal and that
proof, to deliver its declaration. The scratch remover counts as one of those processes, and removing
the receipt and saving the declaration's record also end before that proof, so slow cleanup never uses
up the five seconds. The remover, and on macOS each `launchctl` and process-listing call, runs in its
own session, so a terminal Ctrl-C does not stop it. Cancellation never shortens process retirement or cleanup, which
keep the caller's deadline. If the five seconds pass without delivery, or a second signal arrives after
that proof or during one of those cleanup steps, the run exits 98 without the line, keeps the declaration
and the command's original output, and names those files on one stderr line. A second signal while
processes are still being stopped does not end delivery. So a cancelled run can exit 98 without the
line. When any other declaration cannot be delivered, one stderr line says so and names the retained
files. A declaration line is at most 512 bytes, and longer detail stays in the retained
declaration file that the line names, or that one stderr line names when its path is too long
for the line.

- `setup` or `queue-missing`: repair admission before retrying.
- `capacity`: reschedule with the same ticket to keep your place in the queue.
- `cleanup`: inspect and clean the gate's owned process group or scratch directory
  before retrying.
- `interrupted`, `stale` or `timeout`: fix the reported cause before rescheduling.

A run records the `origin/main` commit it starts with and names it on its `FULL_GATE_SOURCE`
line, so a fetch after admission does not end it. If the run is then admitted, a fetch that
moved `origin/main` while it waited ends it with `stale` before any test runs. A run that is
not admitted reports its
admission outcome, as it would with no fetch. Worktrees of one repository share one git
directory, so do not fetch in any of them while a gate runs or waits.

Packaging checks use an isolated installation and do not start the Gateway.

Documentation-only changes need command, path, link, and diff checks. Runtime tests use
disposable databases and simulated transport. Keep live credentials, native sessions, and the
shared Gateway out of test fixtures.

## Documentation

| Document | Read it for |
| --- | --- |
| [Installation](INSTALL.md) | Release selection, host requirements, credentials, attachment, and live checks. |
| [Runtime reference](docs/runtime-reference.md) | CLI examples, threads, handoff, files, decisions, peer tools, and recovery rules. |
| [Conductor post proof](https://github.com/iamchrispham/discord-surface/blob/main/docs/conductor-post-proof.md) | The recorded milestone-publication proof and its limits. |
| [Repository guidance](https://github.com/iamchrispham/discord-surface/blob/main/AGENTS.md) | Code ownership, validation, and contribution rules. |
