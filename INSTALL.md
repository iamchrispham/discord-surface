# Install on a new host

This guide is for the agent performing installation. Preserve the host's existing native sessions. Installing the package does not bind a session or prove delivery.

## Release and prerequisites

Use the exact release commit or package supplied by the release owner. Record its full commit and package SHA-256. Do not substitute the latest branch while following a frozen handoff. This guide has no default release.

Required: Git, npm, Node >=26.8.1 and <27, access to this private repository or its release package, and an existing authenticated native Codex or Claude session. Runtime dependencies are pinned by `package-lock.json`. No globally installed compiler is needed at runtime.

Before runtime setup obtain the intended guild, operator, category and channel IDs from the release owner, plus a securely provisioned bot secret file. Never copy another host's state database, native UUID, binding generation, transcript or token into a report. Coordinate with the existing Gateway owner before connecting another host to the same guild. Local singleton locks do not coordinate across hosts.

## Build and inspect the package

Before either full gate, obtain the host's supported admission executable from
its owner and set `APERTURE_GATE_ADMISSION_COMMAND` to its absolute path. It
must support `--full-gate`, `--holder`, `--max-wait` and `--ticket`. Set
`APERTURE_GATE_TIME_LEFT_S` to the caller's remaining seconds and
`APERTURE_GATE_SLOWEST_RUN_S` to the measured full execution allowance. The
defaults are 7200 and 3600 seconds. Both wait and execution must fit the caller.
Exit 98 with one `APERTURE-GATE-INDETERMINATE` line means no verdict. The
`setup` and `queue-missing` reasons require admission setup repair before retry.
The `cleanup` reason requires the gate's owned process group or scratch directory
to be inspected and cleaned before retry. `capacity` means reschedule later with
the same ticket so admission retains the queue arrival. `interrupted`, `stale`
and `timeout` do not establish a package or test pass. Exit 98 without the line
also means no verdict, with the reason unknown. It is never a pass and never a
test failure, even when the command itself exited 98. The supervisor rewrites
that token as `BODY-REPORTED-INDETERMINATE` everywhere in the command's output,
except the one line it selects as its own declaration. When it rewrites or
withholds output, it keeps the original and names the file: in its own
declaration when it writes one, otherwise in one stderr line. A run cancelled
with SIGINT, SIGTERM or SIGHUP relays no more of the command's output. Once its
processes are proven gone, it gets five seconds, counted from the later of the
signal and that proof, to deliver its declaration. The scratch remover counts as
one of those processes, and removing the receipt and saving the declaration's
record also end before that proof, so slow cleanup never uses up the five
seconds. The remover, and on macOS each `launchctl` and process-listing call,
runs in its own session, so a terminal Ctrl-C does not stop it. Cancellation never shortens
process retirement or cleanup, which keep the caller's deadline. If the five seconds pass
without delivery, or a second signal arrives after that proof or during one of
those cleanup steps, the run exits 98 without the line, keeps the declaration and
the command's original output, and names those files on one stderr line. A
second signal while processes are still being stopped does not end delivery. So
a cancelled run can exit 98 without the line. When any other declaration cannot
be delivered, one stderr line says so and names the retained files. A
declaration line is at most 512 bytes, and longer detail stays in
the retained declaration file that the line names, or that one stderr line
names when its path is too long for the line.

In a new checkout, replace `RELEASE_COMMIT` with the full commit supplied by the release owner, then select it:

```sh
git clone https://github.com/iamchrispham/discord-surface.git
cd discord-surface
git checkout --detach RELEASE_COMMIT
node --version
npm ci
python3 -I scripts/full-gate/supervisor.py -- npm test
python3 -I scripts/full-gate/supervisor.py -- npm run package-smoke
npm pack
```

These commands can be entered separately from the repository root. Stop on the first nonzero exit and save the exact command and redacted error. The supervisor requires `NODE_OPTIONS` to be unset, tracks Linux descendants when subreaper and pidfd support are available, and compares the source fingerprint after they exit. Unsupported hosts return no verdict. Add support for another host only when its supervisor accounts for every descendant before the final fingerprint. `npm test` runs the registered build, typecheck and test suite after admission. `package-smoke` creates an isolated installation and imports the package without starting the Gateway. Passing it proves packaging on that host, not native transport support.

The successor handoff tests use the lock fixture bundled with the checkout. Decision tests use a separate fixture, with the installed-module contract checks reporting a skip when that module is absent.

### Decision presentation

`decision-present` works with a configured store and the question module included in the package. After an upgrade, start the current release to migrate an older store before presenting a question.

For a new question, the command uses the module named by `--canonical-cli /path/to/question.mjs`, then the separate installation at `~/.claude/skills/phone-notify/scripts/tg-canonical.mjs` if present, then the packaged module. The packaged module keeps its files in `decision-questions/` under the adapter state directory. Pass `--canonical-state-root /path/to/state` to put that folder under another root.

If the selected module is unavailable, the command exits with status 1 and names the path to restore or override. The Gateway keeps clicks pending if their saved module is unavailable. Installing a separate module later applies to new questions, and existing buttons keep using the module and root saved with their presentation.

On a test failure, stop before packaging or installing. Save the failing test names and redacted output with the release commit, OS and Node version so the failure can be reproduced. For exit 98, use the admission and supervisor recovery steps above.

Install the resulting tarball into a dedicated prefix with `npm install --prefix <absolute-prefix> <absolute-tarball>`. The CLI is `<absolute-prefix>/node_modules/discord-surface/src/cli.js`. Resolve that absolute path and use it consistently for all callers on this host. Compare the installed package with the frozen artifact before configuring it.

## OS boundary

- macOS: the existing runtime uses `lockf`, POSIX process inspection, signals and Unix sockets. Follow the configuration and attachment steps below after verifying these prerequisites.
- Linux: build/package checks are a useful starting point, but runtime qualification is not established. The CLI invokes BSD-style `lockf -t ... -k` for binding and Gateway singleton locks. A Linux `flock` executable is not a drop-in replacement. Stop before bind/start if the required command and semantics are absent. Do not rename a binary or call internal unlocked commands to bypass this.
- macOS: full-gate execution uses one temporary user-session launchd job. It requires an isolated resource coalition, readable task counters, and process-identity-safe signaling. Missing capabilities return no verdict before test or package work starts.
- Windows: full-gate execution needs a supported process-ownership supervisor and otherwise returns no verdict. Standalone build and typecheck can report compiler compatibility. Native runtime installation is not qualified. POSIX locking, process identity, permissions, signals and socket behavior need a supported implementation before live setup. PowerShell syntax changes alone do not resolve those dependencies. WSL is a separate Linux environment and cannot be treated as proof of delivery to a Windows-native session.

The receiving agent should report the first concrete missing prerequisite with OS, architecture, Node version and exact error. Do not create replacement executors or weaken identity/locking checks to get past it.

## Configure on a compatible host

Use a fresh private state directory. On POSIX systems:

```sh
mkdir -m 700 -p "$HOME/.config/discord-surface"
chmod 600 /absolute/path/to/discord.env
node /absolute-prefix/node_modules/discord-surface/src/cli.js configure \
  --state-dir "$HOME/.config/discord-surface" \
  --guild-id DISCORD_GUILD_ID --operator-id DISCORD_USER_ID \
  --secret-file /absolute/path/to/discord.env \
  --codex-category-id CODEX_CATEGORY_ID --claude-category-id CLAUDE_CATEGORY_ID
```

The secret file contains `DISCORD_TOKEN=...`. Provision it securely, never echo it or include it in a transcript. The placeholders above must come from the intended deployment, not from an example host.

### Voice messages (optional speech engine)

Without a speech engine, a voice message the operator sends gets a short reply asking for text, and no session receives it. To have voice messages turned into text on this machine, install two programs, run the setup command, and name the engine in the configuration. The setup and measurement commands below run from the root of the checkout built above. They are not part of the installed package.

1. Install the decoder, `ffmpeg`, which turns Discord's Ogg Opus recording into 16 kHz mono WAV, and the speech program, `whisper-cli` from whisper.cpp. On macOS: `brew install ffmpeg whisper.cpp`. Elsewhere, install the system's ffmpeg package and a build of whisper.cpp.

2. Run the setup command with the folder that should hold the model and the installed command line, the same `src/cli.js` used for `configure` above:

   ```sh
   node scripts/speech-setup.js --folder "$HOME/.local/share/discord-surface/speech" \
     --cli /absolute-prefix/node_modules/discord-surface/src/cli.js
   ```

   It looks for `ffmpeg` and `whisper-cli` on the search path (`--decoder FILE` and `--program FILE` name them instead). If either is missing it says which one and how it is usually installed, and downloads nothing. It then downloads the model `ggml-large-v3-turbo.bin` (1,624,555,275 bytes) from the whisper.cpp model list into the folder under a temporary name. It stops reading at that size, and gives the file its real name only when its size and SHA-256 match the values pinned in `scripts/speech-setup.js`. A download that fails, does not match or takes longer than 60 minutes is removed, so nothing is left under the model's name. For a file that does not match, the command prints the size and SHA-256 it expected and the ones it got. A matching model already in the folder is kept and not downloaded again. Anything else under that name, a different file, a link or a folder, even one that appears during the download, is refused and left as it is, and so is a temporary file left by another run. The command writes a starter names file, `names.txt`, when the folder has none, and never overwrites one. It changes no setting and starts nothing: it ends by printing the `configure` call with the command line and the absolute paths it used.

   Add `--vad` to also download the voice detection model `ggml-silero-v5.1.2.bin` (885,098 bytes), pinned, checked and refused the same way. The printed call then ends with `--speech-vad-model` and that model's absolute path, and the speech program runs with `--vad -vm FILE -vt 0.2 -vp 400`: it drops the parts of a recording with no speech before it makes the text, counting a part as speech from a threshold of 0.2 (the program's default is 0.5) and widening each part by 400 ms, so silence and noise give no text. Very quiet speech pays for it, as described under `--speech-vad-model` below. To turn voice detection off again, run `configure` with the speech flags and without `--speech-vad-model`: naming the engine again without it drops the model. Without `--vad` the command downloads only the speech model and prints the call as before.

3. Edit `names.txt`: the names and terms the operator says that are hard to hear, separated by commas. The whole file is handed to the speech program as its prompt (its first 4096 bytes are read for each recording), so put no notes in it.

4. Fill in the guild, the operator and the secret file in the printed call and run it. `configure` needs those three on every call. The call has this shape:

   ```sh
   node /absolute-prefix/node_modules/discord-surface/src/cli.js configure \
     --state-dir "$HOME/.config/discord-surface" \
     --guild-id DISCORD_GUILD_ID --operator-id DISCORD_USER_ID --secret-file /absolute/path/to/discord.env \
     --speech-decoder /absolute/path/to/ffmpeg --speech-program /absolute/path/to/whisper-cli \
     --speech-model /absolute/path/to/ggml-large-v3-turbo.bin \
     --speech-prompt-file /absolute/path/to/names.txt
   ```

5. Restart the Gateway.

6. Measure the engine on this machine before relying on it, with the speech flags of the same call, `--speech-vad-model` included when the call has it:

   ```sh
   node scripts/speech-measure.js \
     --speech-decoder /absolute/path/to/ffmpeg --speech-program /absolute/path/to/whisper-cli \
     --speech-model /absolute/path/to/ggml-large-v3-turbo.bin \
     --speech-prompt-file /absolute/path/to/names.txt
   ```

   It runs both programs with the argument lists the Gateway uses and prints how long each took on a short, a medium and a long clip, the first run apart from the warm ones (the first includes reading the model, which is slow only when the system has not cached it). It also prints a sentence naming the first names from the names file (with `--clip`, each recording) as heard with and without that file, and what 10 seconds of silence gives and whether the Gateway would take it as speech. On macOS it generates the speech with the system voice. On another system it needs recordings: save a few voice notes, one of them saying names from the names file, and pass each with `--clip FILE`. `--clip` works on macOS too, and notes in the operator's own voice, with the names and numbers they use, show more than generated speech. Compare the times with the time limit below.

To turn voice messages off again, run `configure` with the guild, the operator, the secret file and `--speech-engine none`, then restart the Gateway. `none` is the only value `--speech-engine` takes: any other is refused and the section stays as it is. A later `configure` without any speech flag keeps the section as it is.

`--speech-prompt-file` is optional. `--speech-time-limit SECONDS` (default 45) covers the wait behind another recording, the download, both programs and the wait for the first try of the quote, and a text ready inside the limit stops waiting for the quote when it passes. Saving the result comes after that: a save that fails because the store is busy is tried three times, two seconds apart, so a text can be saved a few seconds past the limit. If every try fails, a text is kept and saved by a later check once the store takes writes again, so it is not recorded as out of time while the Gateway runs. A stop drops a text kept that way, and the next start transcribes the note again in the time left or records it as out of time. `--speech-max-seconds SECONDS` (default 300) is the longest recording taken, and a recording whose text is too long to hand to the session whole gets the plain reply instead of a quote. `status` shows the saved section under `config.speechEngine`.

The Gateway checks the three paths (and the prompt file, when named) when it starts. If one is missing, it logs `Speech engine is not set up: its <name> file does not exist` and answers every voice message as if no engine were set up. Restart the Gateway after changing the section.

`--speech-vad-model FILE` is optional and turns on the speech program's own voice detection: the parts of a recording with no speech are dropped before the text is made, so a silent or noisy note comes back as silence and a long pause adds no words. The file is one of the whisper.cpp project's voice detection models, `ggml-silero-v5.1.2.bin` (885,098 bytes). It is checked when the Gateway starts, as the prompt file is, and like the prompt file it is kept by a `configure` with no speech flags and dropped by one that names the engine again without it. It has a cost: speech recorded very quietly, more than about 50 dB below full level, can lose its first word or come back as no speech, where the engine alone reads speech down to about 69 dB below full level. Normal speech was unchanged in the measurement.

Recordings are read from Discord's own file hosts into a private temporary folder that is removed after each recording. They are never sent anywhere else. The text they become does leave the machine: it is posted in Discord as the quote and handed to the session, and so to the model that answers it. Measure the engine on the host before relying on it: names and numbers in the operator's voice, a silent clip, and how long a typical note takes against the time limit.

## Attach the existing native owner

Use the provider-specific ordinary-session sections in [README.md](README.md). Run binding commands inside the existing session's own native command context. Do not manufacture caller environment variables.

Codex uses `ordinary-bind --state-dir <state> --channel-id <existing-channel>`. It verifies the native caller against its transcript. Active-turn Discord steering additionally requires a qualified route and native hook approval. A binding alone does not provide that capability.

Claude uses `ordinary-claude-bind` with the exact current transcript and a short owner-only socket path, followed by `claude-monitor` in that session's native Monitor tool. Ordinary Claude binding also depends on the local caller-identity integration at `~/.claude/hooks/session-chat-binding.mjs`, which this package does not install. If absent, obtain the supported integration from its owner instead of fabricating caller identity. Channels are an alternative only for a session already launched with the native opt-in, the flags named in [Claude Channels configuration](docs/runtime-reference.md#claude-channels-configuration).

For a previously bound session, see [Resume a bound Claude session](docs/runtime-reference.md#resume-a-bound-claude-session) for launcher requirements, explicit attachment, and a delivery check.

After the Gateway owner authorizes this host to consume the intended guild, use the public `start --state-dir <state>` entrypoint and inspect `status --state-dir <state>`. Do not start a second consumer as a workaround. Keep all Gateway-aware CLI paths on the same installed release.

The peer MCP requires native caller identity on every invocation. A generic `codex mcp add` only saves server configuration; it does not prove that an already-running session loads the tools or passes its session identity to the MCP process. Do not add a static session UUID to that configuration. Use the installed `mcp --provider codex|claude --state-dir <state>` command only through a native integration that supplies the current caller identity and reloads the tools into that same session. If either capability is unavailable, leave peer MCP unregistered on that host.

After a qualified integration loads the tools, call `peer_list()` in the bound native session. Every `peer_send` needs a ready caller with exactly one ready enrolled child. A new request also needs one ready child at its recipient; a result using `reply_to` follows the recorded return route. Registration and a transport `sent` receipt do not prove native pickup or a correlated result. See [README.md](README.md#authenticated-peer-mcp) for tool arguments and result evidence.

Verify peer adoption in the bound native session. Updating a launcher does not refresh an existing MCP server set, and a long-lived shell may retain an old launcher function. Before the next normal resume, open a fresh shell or reload the launcher's documented initialization. Do not restart solely to pass an adoption check or hand-edit generated configuration as a durable fix.

At that attachment, verify the generated configuration uses the intended installed peer CLI. Confirm `peer_list`, `peer_send` and `peer_result` are exposed in the same session. Record the native session UUID from the qualified native integration's caller-identity evidence described above, and record the generation and child route from `peer_list()`. Then prove a signed request and correlated result through an existing recipient. A ready listener or working ad-hoc CLI does not prove peer adoption.

Peer MCP registration does not steer an active Codex turn. The adapter's Codex intake queues a follow-up with `thread/queue/add`, the method behind `codex queue --thread`, which delivers it on a later turn. Active-turn steering needs a separately qualified route to the owning native app-server.

Before a planned release cutover boots out the Gateway, inspect the active state with the same release's `status --state-dir <state>` entrypoint. Check `readiness.intakeWatermarks` and `readiness.threadEnrollments` for every state other than `ready`, including `pending`, `gap`, and `unavailable`. Record each affected channel or thread ID with its boundary detail and bounds, and distinguish retryable holds from terminal permission or identity failures. A non-ready route remains held and non-dispatchable after startup; do not clear it to make the cutover appear ready.

## Move an existing install to Node 26

An install of an earlier release runs the Gateway from a launchd job. The job's first `ProgramArguments` entry is the absolute path of a Node 22 binary, and the second is that release's `src/cli.js`. A release that requires Node 26 replaces both in one cutover. A release running on a Node line it does not name is untested, in either direction.

The state database needs no conversion. A store written under Node 26.8.1 opens and migrates under Node 22.23.2, and a store written under Node 22.23.2 opens under Node 26.8.1. The move can therefore be undone with the saved job file, provided the earlier release reads the store's schema version. A release refuses a store whose schema is newer than its own.

`status` reports the Gateway as `running` only when `status` itself runs from the same Node binary and `src/cli.js` as the Gateway. From another Node or release, a live Gateway shows as `unknown`, so a check that it is no longer `running` passes while the old process is still alive. Each step below names which Node and release run `status`.

On macOS, access to the Documents, Desktop and Downloads folders is granted to each program separately, and the Node 26 binary does not have the access the old Node binary had. The Gateway starts the Codex app server in the session's workspace, and macOS counts that file access against the job's program, the Node binary. The first delivery to a Codex session whose workspace is under one of those folders makes macOS ask whether "node" may access files in that folder, and macOS blocks the access until someone answers at the Mac. The delivery attempt fails after 30 seconds. On a Mac nobody is sitting at, the prompt stays open and every delivery to such a session times out. The message gets the inbox reaction and one reply that starts `A delivery attempt for this message got no answer`, and the session gets no turn. The Gateway keeps trying the message by itself. Each attempt waits up to 30 seconds and the pause after it doubles from one second to at most a minute, so attempts start up to 90 seconds apart, and an attempt after the access is allowed can deliver it. In `status`, the message is listed under `held` with the error `Codex app server did not reply within 30000 ms` and the time it was first held, and between attempts it is back in `accepted`, while the Gateway and its routes still look healthy and the job's stderr file shows no error. macOS lists this access in System Settings, Privacy and Security, Files and Folders. Be at the Mac for step 6 and click Allow when the prompt appears.

1. Install Node 26.8.1 or a later 26.x release. Record the absolute path of its `node` binary and check it with `<that path> --version`.
2. With that Node first on `PATH`, build, check and install the new release as described above. Record its `src/cli.js` path.
3. With the Node and release the job runs now, inspect `status --state-dir <state>` as described for a planned release cutover above.
4. Find the job file in `~/Library/LaunchAgents/`. Its `Label` is the job name. Copy the file to a backup outside that folder. Stop the Gateway with `launchctl bootout gui/$(id -u)/<label>`. Then check that `<old node path> <old src/cli.js path> status --state-dir <state>` no longer shows `gateway.state` as `running`. Those two paths are the first two `ProgramArguments` entries in the backup, the same Node and release as step 3.
5. In the job file, replace the first `ProgramArguments` entry with the Node 26 path and the second with the new `src/cli.js` path. `PlistBuddy`'s `Set` replaces an entry in place:

   ```sh
   /usr/libexec/PlistBuddy -c "Set :ProgramArguments:0 '<Node 26 path>'" <job file>
   /usr/libexec/PlistBuddy -c "Set :ProgramArguments:1 '<new src/cli.js path>'" <job file>
   ```

   Do not use `plutil -replace ProgramArguments.0`. On a list entry it inserts the new value ahead of the old one, and `plutil -lint` still passes. If the job's `EnvironmentVariables` set `PATH`, put the Node 26 `bin` directory first. Check the file with `plutil -lint <job file>`. Print the entries with `plutil -p <job file>`: only the first two may differ from the backup. Then check that `plutil -extract ProgramArguments raw -o - <job file>` prints the same entry count as the same command on the backup.
6. Start the job with `launchctl bootstrap gui/$(id -u) <job file>`. With the Node 26 path and the new `src/cli.js`, check that `status --state-dir <state>` shows the Gateway running and its routes ready, and that the job's stderr file shows no new error. If a Codex session is bound from a workspace under Documents, Desktop or Downloads, send one message to its channel and confirm the session receives it as a turn. A message that gets a reply saying the delivery attempt got no answer, with the error `Codex app server did not reply within 30000 ms`, is the missing folder access described above.
7. Move every other caller of the CLI to the same Node and release at the same time, including native hooks, MCP launchers and the courier guard. The guard takes its Node from fixed paths unless `DISCORD_SURFACE_NODE` names one, so set that variable in its hook when the first of those paths holds another release line. See [Gateway and courier routes](docs/runtime-reference.md#gateway-and-courier-routes).

To go back, stop the Gateway as in step 4, but run that `status` check with the Node 26 path and the new `src/cli.js`, which the job ran until then. Put the backup job file back in place and start it as in step 6, checking `status` with the earlier Node and release. Return the callers from step 7 to the earlier Node and release.

## Check the store

Commands open the store with checks that cost the same on any store. SQLite's full integrity and foreign key checks run only when the Gateway starts, before a migration from an older schema version, in `compact-store`, and in `verify-store`. Damage that appears while the Gateway runs, to an index, a free page or a foreign key, stays unnoticed until one of those runs, and meanwhile a lookup can miss a row. Run `verify-store` after a crash or a power loss, before you trust a backup, and regularly where the Gateway runs for weeks without a restart:

```sh
node src/cli.js verify-store --state-dir "$HOME/.config/discord-surface"
```

Pass `--db <path>` instead to check a backup copy. The command opens the store read-only and changes nothing, but the Gateway cannot commit a write while it scans, so a button click that arrives then waits for the scan. That wait grows with the store: about 0.7 seconds on a 620 MB test store. It exits 0 and prints `"integrityCheck": "ok"` and `"foreignKeyCheck": "ok"` for a sound store. An intact store of an older schema version, such as an old backup, passes both checks but still exits 1 and is left unchanged. Its error line, which starts `discord-surface: state database is not usable:`, ends with `state schema is incomplete` when the store lacks a table this release uses, and with `unsupported state schema` when every table is there but the version is older. For a damaged one it exits 1 with a line that starts `discord-surface: state database is not usable:` and names the failed check, `state integrity check failed` or `state foreign key check failed`, or gives SQLite's own error, such as `database disk image is malformed`, when a damaged page stops the scan itself. The Gateway also refuses to start on such a store, before it writes anything.

## Gateway log files

The Gateway writes its diagnostics to stdout and stderr and never rotates, truncates or reopens them. A launchd job that sets `StandardOutPath` and `StandardErrorPath` sends them to plain files that grow until the host bounds them. A drain that keeps failing logs at most once a minute once its backoff reaches 60 seconds, but other lines still accumulate.

launchd opens both files for appending, so truncating a file in place is safe while the Gateway runs: the next line lands at the new end of the file. Do not rename, compress or delete a live log file, which is what a default `newsyslog` rotation does. The Gateway keeps writing to the old file until it restarts, so the disk space is not freed. Do not send the Gateway `SIGHUP` either: it has no handler for it, and the signal stops the process.

One way to bound a file is a size check run every hour from a separate launchd job or cron entry. Replace the path with the job's `StandardErrorPath` and repeat for `StandardOutPath`:

```sh
f=/absolute/path/to/gateway.stderr.log
if [ "$(stat -f %z "$f")" -gt 52428800 ]; then tail -c 5242880 "$f" > "$f.1" && : > "$f"; fi
```

This keeps the last 5 MB in `gateway.stderr.log.1` once the live file passes 50 MB. Lines written between the copy and the truncation are lost.

## Essential live check and return receipt

1. Send one real instruction to the bound channel. Record its Discord ID, actual native pickup and acknowledgment. A transport receipt alone does not prove pickup.
2. Reply through the received wrapper's exact reply path. Verify the reply in Discord and its source-message correlation.
3. Post one requested milestone from that same native owner using a stable dedupe key. Verify the visible message and receipt.

Return OS/architecture, Node version, full source commit, package hash, installed CLI path, prerequisite results and these three outcomes. Identify implementation, package checks and live proof separately. Keep credentials and transcript contents out of the report. On failure retain the existing session and accepted custody, and report the exact failed boundary. No replay, rebind or executor restart is implied by this guide.
