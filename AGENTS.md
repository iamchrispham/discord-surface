# Discord Surface

## Repository boundaries

This adapter connects Discord channels to existing native agent sessions. Preserve
session identity, binding generations, durable message custody, and existing CLI
contracts. Do not create replacement sessions as a delivery recovery shortcut.

## Ownership and file growth

- `src/cli.js` is the command entrypoint. Keep argument parsing and orchestration
  here. Put domain behavior with its existing owner rather than adding it inline.
- `src/state.js` owns SQLite persistence and binding/message transitions.
  `src/discord.js` owns Gateway integration. `src/native.js` owns native delivery
  and transcript observation. `src/direct-post.js` owns outbound post orchestration.
- These are existing large modules, not templates for new files. When a change adds
  a distinct responsibility, use a nearby domain-named companion. Preserve the
  public facade and move only the behavior needed for that change. Do not perform
  an unrelated whole-file rewrite to satisfy this document.
- Around 300 lines or several independent reasons to change is a review trigger,
  not a hard cap. Split by ownership, not line count. Avoid catch-all utilities,
  speculative interfaces, and a new barrel for a single tiny helper.
- Keep new scenarios in focused test files. Do not grow `test/surface.test.js`
  with unrelated scenarios. Register new suites in the explicit `npm test` list.

## TypeScript migration

Keep the supported Node runtime and CommonJS command/import contracts. Extend the
existing strict TypeScript build one owner at a time, retaining compatibility
facades where needed. Include new TypeScript owners and type tests in the relevant
`tsconfig` file lists. Do not hand-edit generated `dist/` output. A language
migration is not authorization to redesign delivery or change persisted formats.

## Validation and delivery proof

- Start with the owner test, for example `node --test test/direct-post.test.js`.
  Run `npm run build` first when the test consumes generated TypeScript output.
- Run full commands through `python3 -I scripts/full-gate/supervisor.py -- <command>`
  from the repository root. It requires `NODE_OPTIONS` to be unset, tracks
  Linux descendants when subreaper and pidfd support are available, and compares
  the source fingerprint after they exit. Unsupported hosts return no verdict.
  Enable another host only after its supervisor accounts for every descendant
  before the final source fingerprint.
  The wrapped `npm test` builds, typechecks,
  and runs the registered suites serially. Use the wrapped `npm run package-smoke`
  for packaging or module-loading changes. Documentation-only changes need
  path/command and diff checks, not invented runtime assertions.
- Both full entries self-admit through `APERTURE_GATE_ADMISSION_COMMAND` after
  the external supervisor starts them.
  Configure a supported `--full-gate` executable and execution allowances that
  fit the caller's remaining timeout. Exit 98 with one
  `APERTURE-GATE-INDETERMINATE` line means no verdict. The `setup` and
  `queue-missing` reasons require admission setup recovery. The `cleanup` reason
  requires inspecting and cleaning the gate's owned process group or scratch
  directory. `capacity` means reschedule later with the same ticket so admission
  retains the queue arrival. `interrupted`, `stale` and `timeout` do not establish
  a pass or a test failure. Exit 98 without the line also means no verdict, with
  the reason unknown. It is never a pass and never a test failure, even when the
  body itself exited 98. The supervisor rewrites that token as
  `BODY-REPORTED-INDETERMINATE` everywhere in body output, except the one line it
  selects as its own declaration. When it rewrites or withholds output, it keeps
  the original and names the file: in its own declaration when it writes one,
  otherwise in one stderr line. A run cancelled with SIGINT, SIGTERM or SIGHUP
  relays no more body output. Once its processes are proven gone, it gets five
  seconds, counted from the later of the signal and that proof, to deliver its
  declaration. The scratch remover counts as one of those processes, and
  removing the receipt and saving the declaration's record also end before that
  proof, so slow cleanup never uses up the five seconds. The remover, and on
  macOS each `launchctl` and process-listing call, runs in its own session, so a
  terminal Ctrl-C does not stop it. Cancellation never shortens process retirement or cleanup,
  which keep the caller deadline. If the five seconds pass without delivery, or a second signal
  arrives after that proof or during one of those cleanup steps, the run exits
  98 without the line, keeps the declaration and the original output, and names
  those files on one stderr line. A second signal while processes are still
  being stopped does not end delivery. So a cancelled run can exit 98 without
  the line. When any other declaration cannot be delivered, one stderr line says
  so and names the retained files. A declaration line is
  at most 512 bytes, and longer detail stays in the retained declaration file
  that the line names, or that one stderr line names when its path is too long
  for the line. Never replace a held full gate with selected-suite proof.
  A run records the `origin/main` commit it starts with and names it on its
  `FULL_GATE_SOURCE` line, so a fetch after admission does not end it. If the
  run is then admitted, a fetch that moved `origin/main` while it waited ends
  it with `stale`. A run that is not admitted reports its admission outcome,
  as it would with no fetch.
  Worktrees share one git directory, so do not fetch in any of them while a gate
  runs or waits.
- Use disposable databases, temporary transcript roots, and simulated transport
  for automated tests. Never use live credentials, production databases, native
  sessions, or the shared Gateway as test fixtures.
- For custody changes, cover duplicate delivery, stale ownership, interruption,
  restart, and unknown outcomes where affected. A saved receipt, native owner
  acknowledgment, Discord acceptance, and user-visible delivery are separate facts.
- Prove regressions fail without the fix. Exercise the public lifecycle entrypoint
  when a mock would bypass the disputed behavior. Report the tested head and actual
  registered suite list. Local/package proof does not establish cross-OS or live
  Discord behavior.
- Use the repository's configured Aperture reviewer/fixer routing. Never push or
  edit a branch while its managed fixer is active. Merge only with current-head
  review and disposition of remaining findings, never because an iteration cap
  elapsed.

## Aperture command and reference resolution

In this document, `apt` means the Aperture CLI, never Debian's package manager.
Resolve its installed executable and check its help output for Aperture commands
before invoking it. If PATH resolves a different tool, use the `apt` executable
at the root of the actual Aperture checkout. Do not assume a checkout location.
If Aperture is unavailable, report that prerequisite rather than running the
system package manager or claiming the check passed.

The managed block's `docs/contracts/aperture-run-jobs/external-lane-registry-v0.md`
reference is relative to the Aperture checkout, not this repository. Read that
file there when evaluating a conflict override. If the checkout or contract is
unavailable, retain the conflict and report the missing prerequisite. Do not
copy that contract into this repository or bypass the conflict.

## Managed guidance

Keep repository-specific rules above this section. The block below belongs to
`apt setup` and can be replaced on reconciliation.

--- APERTURE BEGIN ---
## Aperture Agent Implementation Guidance

This block is managed by `apt setup`. Edit Aperture guidance in the Aperture runtime, then rerun setup instead of hand-editing this block.

- Keep implementation surfaces narrow enough that agents can read the owner module without reconstructing the whole subsystem.
- Split large mixed-responsibility files by real ownership, not by arbitrary line count.
- When a TypeScript file grows into several domains, split it into an owner directory with a barrel export instead of continuing to add unrelated contracts to one file.
- Prefer focused companion tests near the owner behavior; keep broad umbrella tests as final confirmation, not the default edit loop.
- Once an active finding, owner path, companion test, or exact failing command is known, avoid broad route/search/read work unless new evidence justifies expansion.
- Valid expansion evidence includes failing validation that points elsewhere, a type error pointing to a declaration, a review finding naming a secondary path, or a companion test/callsite needed to verify the owner change.
- Review findings do not redefine product scope. Before adding a new behavior guarantee, timer, retry or fallback, state transition, or repair for review-added code, map it to an original ticket or plan acceptance criterion or a concrete user harm.
- If neither exists, simplify or remove the unnecessary review-added mechanism, or stop for explicit operator disposition; do not mutate only to obtain a clean review. A lifecycle matrix enumerates risk but does not authorize new product guarantees.
- Use typed finite vocabularies for control-plane states, modes, policies, statuses, receipt kinds, and packet modes instead of scattered raw strings.
- In TypeScript, prefer exported `as const` value objects plus derived union types over hardcoded string unions or repeated raw string comparisons.
- Treat receipts as evidence, not success: context delivery, profile rendering, lesson retrieval, and Codemap facts do not by themselves prove behavior improved.
- Keep proof-boundary language precise. Selected, forced, rendered, exposed, adopted, helpful, and cost-saving are separate claims.
- Before launching alongside external agents, inspect the default `~/.codex/work-control/workers/*.json` lane registry with `apt doctor` or `apt --list-worktrees --json`; live conflicts warn and fresh gated conflicts refuse launch.
- Use `--allow-external-lane-conflict` only after operator review; see `docs/contracts/aperture-run-jobs/external-lane-registry-v0.md` for the read-only registry contract.
- Start validation with owner and companion checks. Run final gates after focused checks, and report broad-suite coverage only when that exact broad suite ran.
- When an agent pass needed broad context or broad validation, improve the repo shape, fix-card hint, companion test, typed vocabulary, or validation command that would make the next pass narrower.
--- APERTURE END ---
