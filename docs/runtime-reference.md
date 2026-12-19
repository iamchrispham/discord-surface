# Runtime and CLI reference

Use this reference for an installation that has been configured through
[INSTALL.md](../INSTALL.md). Start with the [README](../README.md) for setup and session
attachment.

Commands use a built source checkout. For a package installation, substitute its absolute
installed CLI path for `src/cli.js`. Keep the release and state directory consistent across
callers. IDs and generations in examples must come from the active binding.

## Idle Gateway work

With a steady connection and no work due, the Gateway's 100 ms recovery timer runs one
prepared SQLite change check per tick. One additional query per minute checks for held
town hall messages. An injected hour with no active native observers recorded 36,000
callbacks, 36,060 executions and 60 preparations. Before discovery reads were cached,
that hour executed and prepared 108,060 statements with an empty store and 144,060
with a pending binding.

The change check detects writes from the Gateway and other store connections. A change
refreshes discovery reads on the next poll. A write from another connection also wakes the
acknowledgment watcher to read receipts, so a pickup or an approval written by another
process is found without the store folder event. That read is the one a folder event starts:
the pickup overdue check lists listener messages still waiting for pickup and reads the
offer history of each one, then the watcher reads the newest receipt ID twice and the
receipts after its cursor. With no listener message waiting and nothing new, that is four
statements, and it sends and writes nothing. Binding enumeration grows with the number of
bindings. Ordinary handoff discovery grows with the number of `ordinary-handoff` receipts
it examines, and refused-thread discovery grows with the number of refusal keys.
Pending bindings also need an ordinary identity lookup when the store changes. The
periodic change check does not walk these tables.

At startup, submitted messages can still need native observation even when their binding
is unavailable. On a scratch store with 68 submitted and 3 accepted messages, 17 active
observers ran at 250 ms intervals. They accounted for 54,222 of 61,331 SQLite executions
in 65 seconds on main. Each Claude observer repeatedly loaded the message and its reply
context before checking custody. Each Codex observer reloaded custody to check the
transcript root and ownership.

Observers due in the same event-loop turn now share a prepared query. It checks the store
version and reads the waiting rows together when the store changes. A missing transcript
still checks its root in the same wake so an old search retires promptly. Re-offer discovery
also reuses candidates until the store changes. The same simulation fell from 944 to 38 SQL
executions per second. With a failing delivery retried during startup backoff, the comparison
went from 955 to 99. The observer cadence, acknowledgment watch, and
delivery and retry deadlines stay in place. Transcript searches, changed custody,
acknowledgment drains, and work due for delivery still add reads. These counts describe
the simulation. CPU use depends on the host, the work due, and the store's contents.

## Issue and ticket threads

Create a public Discord thread under an already bound text channel, then enroll its exact ID:

```sh
node src/cli.js thread-enroll --state-dir "$HOME/.config/discord-surface" \
  --channel-id BOUND_PARENT_CHANNEL_ID --thread-id EXISTING_PUBLIC_THREAD_ID
```

Enrollment keeps the parent's native session and generation. Messages, receipt reactions, read
acknowledgments and replies stay in the enrolled thread. Each thread has a separate history
cursor. Repeating an active enrollment preserves that cursor. The command records each new
enrollment as pending and requests recovery from a Gateway that supports threads. `status` shows
the enrollment's readiness. A requested wake does not prove recovery or delivery.

A public thread the operator creates under an active bound text channel enrolls automatically,
with no command. It joins the parent's native session and generation. The first time a Gateway
with automatic enrollment runs for a binding, at its start or when the binding turns ready while
it runs, it records a marker for that binding, never older than the binding's adoption boundary.
A thread created after the marker is read from its creation or the current binding's Discord
fence, whichever came later. The first eligible message is kept whether it arrives before or
after the thread-created event. At startup, the Gateway requests one active thread listing per
server with an active bound parent. It scans each active bound text channel for active public threads the operator created
after the marker. After a fenced transition, an earlier recorded marker still qualifies a
thread for discovery. The current fence limits which messages it can take in.
Archived threads are excluded. A failed startup listing skips discovery for the bound channels on
that server during the startup scan. Ordinary recovery still runs. A failed parent lookup affects
only that parent.
The next Gateway start retries failed scans and scans parents skipped for a handoff
if the handoff has ended. The startup scan uses the full recovery timeout and can add up to 30 seconds
before normal recovery begins if Discord does not respond. A scan deadline in the log followed
by a fast recovery pass is a reason to revisit that scan budget. For a thread older than the
marker, an eligible live message starts enrollment at the earliest eligible held message.
The Gateway saves one restart record per held thread before attempting enrollment. It records
up to 100 exact Discord message IDs and their binding generations, the same limit as the
in-memory queue. Further arrivals extend an inclusive range for their receiving generation.
The record holds up to 100 ranges and 15,666 UTF-8 bytes of JSON. If a new generation needs a
range at capacity, the two oldest ranges merge with unknown provenance. The merged range
is dropped after an unfenced change. A range applies its generation's outcome to every ID
it covers, including messages that were missed on arrival. A dropped range leaves one
receipt with its first and last IDs, and history skips messages covered by that receipt.
Eligible overflow is read from thread history when enrollment succeeds. Repeated arrivals
in the same generation update the range endpoints without growing the list.
If the Gateway stops before enrollment,
the next successful active-thread scan uses the record to read forward from the first eligible
held message. A later live message also uses the saved boundary. Missing or archived threads can
keep their records until they are found again or the store needs the slot. The Gateway discards
records for confirmed deletions, disqualified threads, and unbound parents. It also discards
unreadable records, including invalid JSON, invalid fields and empty thread IDs, and logs the
record key without its contents. The current binding fence still excludes older messages.
A binding change without a recorded fence drops messages held under the previous generation
while the Gateway runs. After a restart the same rule applies to messages with a saved hold.
An older restart record with no generation cannot authorize delivery across an unfenced change.
Older records that contain only the first and last held IDs can record a discarded range.

Rebind and handoff post a short-lived Discord message as a fence. The command has 30 seconds
from Discord login to read the channel, post the fence and check any required history.
If the post fails or the deadline expires before commit, the binding stays in place and
the error names the command to retry. A refused ordinary handoff retains receipts for the
intake pause and restore that took place. A refused transition can also advance the
previous binding's history cursor over messages already accounted for in the store.
For each request, the command waits out one Discord rate limit if the retry time fits
within the remaining deadline. A second rate limit, a longer wait, or a server or connection
failure ends the request with its reason.
Fence deletion has its own 30-second limit.
If deletion fails or times out, the command reports that the fence may still be in Discord.
A post that times out can also leave a zero-width message in the channel.

For a thread waiting to enroll,
messages posted after the fence belong to the new binding, including those posted before
the change is saved. This applies to held messages, late arrivals and history. A legacy
transition without a recorded fence uses the marker and the first eligible live message.
The Gateway drops each held message at or before the fence, including on a same-session
rebind. A drop leaves a log entry and a `thread-held-drop` receipt with the message, parent
channel, thread, held and current generations, and reason. History recovery and
repeated events use that receipt to exclude the message without recording another rejection.
The Gateway reads the parent's held-drop receipts once per reconciliation. The existing
parent and receipt-kind index excludes ordinary refusals from that lookup.
The message stays in Discord, and the operator can send
it again. The Gateway sends no notice to the thread. If
eligible messages belong to a discoverable thread, the binding change wakes the Gateway and
it reads that parent's active threads and their history without waiting for another Discord
event. This covers reactivation after unbind and handoff, even if the Gateway never held the
message. The Gateway's intake poll detects a missed wake. Discovery runs in a pass of its own
that reads the parent, makes one active thread listing request for its server, and reads newly enrolled threads. It leaves
previously enrolled threads to their own recovery. A full recovery pass reads enrolled threads
before discovery and leaves the scan due if the pass runs out of time. If a listing fails or times
out, discovery retries on the existing backoff. A successful scan completes discovery for that
generation unless another thread exceeds the hold limit. When the Gateway cannot scan a parent
with an outstanding overflow, it logs the reason and clears that request.

After a reconnect that starts a new Discord session, the Gateway lists active threads again
([#691](https://github.com/iamchrispham/discord-surface/issues/691)).
The first ready connection uses the startup listing, even if earlier login attempts failed.
Discord replays missed events when it resumes a session, so a resume adds zero listings.
A new session adds one listing request per server with bound parents. Reconnect discovery
reads a parent at most once per scan when a listed thread has no enrollment and qualifies by its own
metadata, even if the permission check then refuses access. A scan that joins a listing already in
progress, such as overflow recovery during a reconnect, reads the parent for itself as it does
without a reconnect. While access stays refused, each
new session repeats one read for each such parent, bounded by the number of bound parents.
When every listed thread is already enrolled or excluded by its metadata, reconnect discovery
adds zero parent or history reads. This held with 0, 1, 50, or 500 enrolled threads in one server
and no other listed threads. Ordinary recovery still reads previously enrolled routes. Discovery
recovers the history of each new enrollment within the existing limits. A single new thread in one server
added one listing, one parent read, two thread lookups, and one history read in the comparison
fixture.

An enrolled thread with a saved access refusal keeps its retry schedule and shares the return
budget after a reconnect. The listing leaves that record and its kept copies alone, so a
successful return delivers the copies once in Discord message order.

Each server has at most one reconnect listing in flight. New sessions that arrive during a
scan coalesce into one repeat after it. A binding scan can share a listing still in flight.
After a listing finishes or fails, a later scan makes a fresh request. Failed reconnect listings
log the server and retry independently of enrolled intake. Retries start at one second and
double up to one minute. A Discord rate-limit response can postpone the next request.

Stopping the Gateway drops queued repeats and aborts the listing wait and its request signal.
Stop does not wait for an outstanding parent or history read. The client can complete those
requests after stop returns. Their replies do not enroll a thread, deliver a message, or write
to the store. The next startup recovers from saved state and Discord history.

After discovery enrolls a thread, HTTP 500, 503, or 429, a timeout, a connection reset, or an
expired read deadline leaves its first lookup or history read pending. The thread retries on
its own backoff, which starts at one second and doubles up to one minute. HTTP 403 with
Discord code 50001 or 50013, a failed permission check or a lock leaves an enrolled thread
unavailable and schedules an automatic retry. Messages remain in Discord history. The Gateway
reads them in order from the existing cursor after access returns. It also saves a qualifying
live message while the thread is refused and includes it once in that order, even if Discord
omits it from history. The kept copy uses the text the Gateway first saw. An edit during the
refusal does not replace that text, and a deletion does not withdraw the copy.

The Gateway applies the limits to live arrivals when a thread is unavailable and no automatic
return holds it. The limits are 1,000 kept messages per thread across binding generations and
5,000 across the store. The thread limit matches the automatic return's history bound of ten
pages of 100 messages. The store limit has room
for five full threads. An arrival past either limit leaves an `intake-rejected` receipt with
`refusedMessageLimit` set to `thread` or `store`. The Gateway logs the first limit hit during
each refusal. A later return can still deliver that arrival from Discord history. If Discord
deletes it first, the receipt is the remaining trace.

Refused-thread intake writes one `intake-rejected` receipt per rejected arrival, including
repeats and arrivals past the kept-message limit, except when the message was already
dropped from the kept copies or its stored row is set aside as unreadable.
Return, retirement and unbind clear kept copies as described below. The adapter has no command
or automatic rule to remove these receipts. In a scratch store, 1,000 short-message overflow
receipts with 18-digit message IDs added about 280 KB of SQLite pages, including indexes and
excluding the WAL.

Once an automatic return takes up a thread or another return sets it pending, the Gateway
keeps fetched history and qualifying live arrivals for replay in ID order, including live
copies that Discord deletes. Failed returns can each leave more kept messages, and a thread
that stays pending continues to keep arrivals. Either can push the thread and store counts
past the limits. See [issue 773](https://github.com/iamchrispham/discord-surface/issues/773).

Both `status` and `status --all` report each thread's count, the store total and both limits
under `readiness.keptRefusedMessages`. A short message of ten characters used about 182
bytes for the key and value in a fixture, or roughly 182 KB per full thread and 910 KB per full
store. The largest measured normalized value with escaped content and maximal attachment
metadata was 125,737 bytes, or about 126 MB per full thread and 629 MB per full store at that
size, plus keys. SQLite pages, indexes and receipts also take space.

With 5,000 ten-character copies and their intake receipts, the test store used 2,445,312
bytes including the WAL. One intake at either cap ran 26 SQLite statements and returned
14 result rows to the application. Reopening and starting ran 158 statements and returned
309 result rows.

A return clears the copies it processes, including messages that no longer qualify. An
interrupted return or a history gap keeps the remaining copies for recovery. Discord reporting
the thread deleted, an unbind, or a binding change discards the copies. A mismatched parent,
server or channel type also discards them and logs how many were removed. If the thread
qualifies again later, a manual recovery reads the messages still in Discord history from the
same cursor. An unreadable refusal record is discarded along with copies that no active
recovery owns. An archived thread can still be read.

A failed return preserves the refusal schedule and any copies that still need to be delivered.
The Gateway logs an unreadable kept copy by thread and storage key, skips it, and clears it
with the copies processed in that return.

The first try is after one minute. Later waits are two, four, eight, 16 and 32 minutes, then
60 minutes indefinitely. The thread that has been due longest goes first. If due times tie,
a thread that has never been tried goes first. A qualifying live message can bring its thread's
next try forward while preserving the place of threads that have been due longer. At ten turns
per minute, a due thread among N refused threads gets a turn within N divided by ten minutes,
rounded up. Time spent offline, waiting for a Discord response, or honoring a 429 can extend the wait.

One thread gets at most one try at a time across Gateways sharing a store, including during the
history read. The Gateway reserves capacity before sending and resumes the schedule on startup.
It counts every HTTP refusal and every 429 toward the limit of ten in any rolling minute. A
successful try releases its reservation. A 429 preserves the refusal reason and try count.
The saved retry time survives restart. A global 429 pauses all automatic thread returns.
If Discord supplies no retry time, the Gateway waits one minute. An attempt interrupted before
its outcome is known keeps its reservation until the request deadline and rolling window have passed.

If an automatic return reaches its 30-second deadline after making the thread pending, its
next try uses the existing refusal schedule, which advances for each refused or timed-out
attempt. If the first scheduled attempt times out, the next try is due two minutes
after it started (90 seconds after expiry). If a return times out after five earlier refused
attempts, the next try is due one hour after it started (59 minutes 30 seconds after expiry).
Each deadline is logged with the next scheduled try while deadline retries remain.

The deadline count belongs to the refusal record. Another refusal before the thread becomes ready
keeps the count. A ready return or thread retirement ends the record. A refusal after the thread
became ready starts a new record with no deadlines counted.
After the tenth deadline, automatic retries of the pending return stop and the thread holds its
messages. A thread that becomes unavailable again follows the ordinary refusal schedule with its
saved deadline count. Both `status` and `status --all` list the pending return under `readiness.refusedThreads`
with the deadline count and the recovery command. When retries end, the entry shows
`returnRetriesExhausted: true` with no next try. A Gateway start, a reconnect, or
`recover --intake-channel-id <thread-id>` with the Gateway's state directory picks up the
thread. Successful recovery removes the refusal entry and its count.

| Threads continuously refused at lookup | Requests and refusals in 10 minutes | Requests and refusals in 24 hours |
| ---: | ---: | ---: |
| 1 | 3 | 28 |
| 50 | 100 | 1,400 |
| 500 | 100 | 12,500 |

These simulated counts start at the first refusal and count only the scheduled thread requests
that follow it. In the same simulation, starting the Gateway 20 times during the first ten
minutes produced the same retry counts. The rolling ceiling is 100 in ten minutes and 14,400
in 24 hours. Other Gateway traffic uses its own paths.

A try refused at the thread lookup makes one request. A fresh lock answer ends the try after
that lookup, and a live message already known to be in a locked thread starts no request. With
access to the thread, the Gateway checks the parent, server roles and bot membership before
reading history. A successful one-page return makes five requests. A longer return can use all
ten history pages in the usual recovery bound. Before marking the thread ready, a successful
return refreshes the cached permissions used by live messages. The next qualifying live message
can be delivered immediately. A Discord permission update or a parent lookup that changes the
cache during the return takes precedence over the return's reads. If the cache still denies
access, the Gateway keeps the message for recovery. The first retry is about a minute later.
Later messages can be delayed while the cache still denies access. A permission update or a
successful refresh ends that delay.
If the read cannot establish complete coverage, the thread shows a gap and follows the existing
gap recovery procedure.

A thread that predates the discovery marker needs a held-message record or an eligible live message
to enroll. If the Gateway misses the event on a connection that never drops, or the event is
missing from a resumed session's replay, the message can wait for the next listing or live event.
Post another message to trigger enrollment, or restart the Gateway to list active threads again.
The discovery marker still applies. If the thread is too old for discovery, resend the missed
message after `thread-enroll` has made the route ready.
An unbind on its own leaves the held messages without a destination. The store records
the drops and clears the saved holds. The receipts also keep the messages from reaching
a later binding through memory or history.

A thread holds at most 100 messages in memory. The Gateway logs messages past that limit and
can read them from Discord history. The store holds at most 100 restart records. When a 101st
thread needs a record, its record replaces the one whose latest message has the oldest ID.
The Gateway logs the eviction or any failed save and keeps messages already held in memory
with their original generation. Updating an existing record leaves the other records in place.
When 100 outstanding threads hold memory slots, an additional thread's message schedules a
discovery scan for that parent.

After a restart, a message whose record was evicted or never saved follows the ordinary
thread history rules. Its previous generation is unavailable unless a drop was already
recorded. An older thread can miss the message if the later enrollment cutoff excludes it.
Otherwise, the history read can deliver it to the successor after a binding change without
a recorded fence, while a Gateway that kept running would drop it. No command makes such a
change. This difference requires a restart, an evicted or failed save, and a binding change
without a recorded fence. A recorded fence still limits history.

Once enrollment commits, the thread's history cursor takes over and repeated Discord
events for messages already taken in are deduplicated. Recovery after a restart depends on Discord
history returning the held message. Threads created by anyone
else or by a bot, private threads, forum posts, and threads under an unbound or inactive channel
are not enrolled automatically. A thread that was enrolled before, including one whose enrollment
ended, comes back only through `thread-enroll` or, for a recorded ticket thread, `thread-open`.

A recovery pass that leaves a thread enrollment pending, for example because its parent channel
is not ready, hands the thread to a retry of its own that runs until the thread is ready. While
it stays pending, the Gateway log names the thread and what it waits for, such as its parent's
readiness. The retry reads a parent that is waiting for recovery together with the thread, and
leaves a parent held as unavailable or gap to that parent's own recovery.

Deleting an enrolled thread retires its enrollment, from Discord's thread-delete event or, when the
Gateway did not see that event, at the next recovery read or reply lookup that Discord answers
with an unknown channel. No later message is routed for that thread. A reply or reaction still
owed for one of its messages is not retried and never moves to the parent channel. The message
ends as `reply_failed` with an error naming the deleted thread, and a `thread-deleted-outcome`
receipt records it. Archiving is not deletion: an archived thread stays enrolled.

Unbinding the parent retires its thread enrollments. After rebinding the parent, explicitly
enroll the same thread again to establish a fresh adoption boundary. Messages posted while the
parent was unbound are excluded from the new enrollment.

The first history read establishes the adoption boundary. Existing backlog is excluded, while
messages already accepted during recovery retain custody. Restart recovery backfills newer
messages from that thread's own cursor. An unlocked archived thread can be read without
unarchiving it. A normal authorized reply can reactivate it through Discord's send operation.
Locked or inaccessible threads stay unavailable until recovery can read them. The parent
binding can keep serving its own messages. `status` lists each automatically retried thread's
reason, first refusal time, attempts, next scheduled try and `recover --intake-channel-id`
command. To force recovery now, run `recover --state-dir <directory> --intake-channel-id
<thread-id>`. Threads already unavailable before this change, and threads unavailable for
other reasons, still need the command once. The command keeps the existing cursor and custody,
marks the thread pending and requests a Gateway wake. Discord receives no status notice.

Enroll an existing public thread explicitly. Private threads, forum posts, direct posts, and
slash interactions are outside this path. Ordinary text instructions in enrolled threads use the
existing queue and native session. Only ordinary messages and replies are instructions. Discord
system messages, such as the thread-created and pin notices, are skipped in every channel.

### One thread per ticket

A bound session opens one public thread per ticket under its bound text channel:

```sh
node src/cli.js thread-open --state-dir "$HOME/.config/discord-surface" \
  --channel-id BOUND_CHANNEL_ID --native-id BOUND_NATIVE_UUID --generation CURRENT_GENERATION \
  --ticket MOB-632
```

The ticket is the thread name, so it must be 1 to 100 characters with no control characters or
surrounding spaces. The thread is created with Discord's longest auto-archive setting, 7 days
without activity. A thread nobody uses closes on its own, and the adapter runs no timer of its
own. The command enrolls the thread under the caller's binding and generation before it returns,
then requests a Gateway wake. As with `thread-enroll`, the enrollment starts pending until the
Gateway recovers it. A post into the thread does not wait for that, the same as a post into the
bound channel.

Discord lists a thread in a person's channel list only when they are a member of it, so once the
thread is recorded and enrolled the command adds the operator as a member. It first asks Discord
whether the operator already is one and skips the add when Discord confirms membership.
If the first read fails temporarily and the thread is active, the command sends the add.
If Discord refuses the read, the command sends no add. The command posts nothing
itself. Discord writes one notice in the thread for the add, and intake refuses it like any other
bot message, so it never reaches the session. The printed result carries `operatorMembership`,
whose `status` is `added`, `add-sent`, `already-member` or `not-added`. The `reason` for
`add-sent` explains that Discord confirmed the add request and membership before it is unknown.
The `reason` for `not-added` explains what prevented a confirmed add. Its
`reopen` is `not-attempted`, `confirmed` when Discord reports the thread active, or `unknown`
when a reopen was attempted without that confirmation. An add failure keeps the thread recorded
and enrolled. The next open checks again before attempting another add.

To bring a ticket thread opened earlier into line, open its ticket again. If the thread is
archived and Discord confirms the operator is missing, the command reopens it, checks membership
again and adds the operator if they are still missing or the second read fails temporarily.
If Discord refuses the second read, the command sends no add. An archived thread stays archived when
the operator is already a member or the first membership read fails. If that first read fails,
the operator is not added until the ticket is opened again. An open typically comes just
before a post that would reactivate the thread, so the operator can join before that first post.
Reopening moves the ticket out of the archived list and keeps it active even if the add fails or
the session stops before posting. It stays active until archived again. A successful repair
adds the operator once and writes one join notice. This affects threads opened before PR 658 and
threads whose add failed. If a post reopens the thread first, the operator stays out until the
next open of that ticket, which adds them without reopening it again.

Opening the same ticket again in the same binding returns its thread, archived or not, and creates
nothing. Opens of one ticket run one at a time: a second open while the first is still running
exits with an error naming the running process. If an earlier open stopped after Discord created the thread but before the adapter
recorded it, the next open adopts that thread: the active thread the bot owns under the bound
channel with the ticket's name. If Discord reports the recorded thread deleted, the next open
creates a new one. After an unbind and a new bind, opening the ticket enrolls its thread again
with a fresh adoption boundary. Automatic enrollment never adopts a thread the bot created, so a
ticket thread is connected only by this command.

Post into the thread with the existing post commands and `--thread-id THREAD_ID`. A post with
`--in-reply-to` follows the replied message, so a reply to a message received in an enrolled
thread is sent into that thread. An explicit `--thread-id` that disagrees with the replied
message's channel is refused. A resumed file post goes to the thread it was prepared for. Native
replies to messages in the thread already stay in it.

When the work is merged and tested, as each project defines tested, the session asks the operator
with `decision-present` (see Decision presentations), using `close` and `keep-open` answers and a
question that names the thread. The close question belongs in the ticket's thread, so set the
request's `threadId` to that thread and keep it out of the bound channel. The answer returns to
the session. Merging never closes a thread by itself. On `close`, the session archives the thread:

```sh
node src/cli.js thread-archive --state-dir "$HOME/.config/discord-surface" \
  --channel-id BOUND_CHANNEL_ID --native-id BOUND_NATIVE_UUID --generation CURRENT_GENERATION \
  --thread-id TICKET_THREAD_ID
```

Only the session that opened the thread, under the same binding and generation, can archive it.
After a rebind, open the ticket again to take its thread over. A thread opened under another
binding, a thread enrolled any other way, and a thread another session opened are refused. Archiving never deletes or locks the thread. It stays enrolled, so the operator's next
message there reopens it and reaches the same session, read after the thread's own cursor with no
replay. Archiving a thread that is already archived and has no delivery pending changes nothing
on Discord. If the binding changes while either command waits on Discord, the command exits with
an error before its next change.

To close after answering, record the native reply or start the post before running
`thread-archive`. Five seconds bounds the wait for owed delivery. The command
allows up to 30 seconds for Discord login, reads, and writes combined. It verifies that the
thread is archived in Discord before confirming the close. `delivery.waited` says whether the
command paused for delivery. A delivery or readback refusal exits with status 1 and
`archived: null`. Its `reason` and `message` explain why the close could not be confirmed and
what to do next, including when a send finished during the close.
`delivery.replies` lists outstanding replies by their original message ID and state, and
`delivery.postPending` indicates an unresolved post. Check the delivery and retry the archive
when it settles. New messages or posts after the close can reopen the thread.

Use `status --message-id ORIGINAL_MESSAGE_ID` with the same state directory to check a native
reply. `delivered: true` confirms a completed reply with a Discord `replyMessageId`. A queued
reply or a reply completed without posting reports `delivered: false`.

An uncertain reply stays in `reply_unknown` until a late Discord receipt or evidence-backed
recovery resolves it. When you find the posted part, use
`recover --message-id ORIGINAL_MESSAGE_ID --resolution reply_sent --part-index N --reply-message-id MESSAGE_ID`.
When you have evidence Discord created no message for the uncertain part, use
`recover --message-id ORIGINAL_MESSAGE_ID --resolution reply_not_sent` to queue the reply for
delivery again. Deletion recovery retires replies owed to a deleted thread. If you have no
delivery evidence, ask the operator to check Discord before retrying the close.

When recovery asks for a posted message ID for a reply, direct post, or town hall post, give
the ID of the message the bot sent. Once the Gateway has connected, the store can refuse IDs
that it already holds as inbound messages from someone else. A town hall message from the
same bot can also appear in the recipient's intake and still qualify. A store without a usable
saved bot ID keeps the previous checks. The next connection with a different bot updates the
saved identity. An ID absent from intake still needs the usual recovery evidence.

The bot needs the Create Public Threads permission on the bound channel to open a ticket thread
and Manage Threads to archive one. Without Create Public Threads, `thread-open` exits with an
error naming the permission and creates nothing. Without Manage Threads, `thread-archive` exits
with an error naming the permission and the thread stays open. Opening also needs the view,
history and send-in-thread permissions that enrollment checks. Adding the operator needs
Send Messages in Threads on the thread and an active thread, since Discord adds no member to an
archived one. Reopening a locked thread also needs Manage Threads. If the command cannot add the
operator, the result says `not-added` and names the reason. A server error on the reopen can leave
the archive state uncertain. A server error on the add can leave membership uncertain. Open the
ticket again to check.

## Conductor channels and handoff

Bind an existing conductor channel to its exact conductor identity and current native session
UUID. The conductor ID comes from the existing conductor claim, not a session UUID, PID,
account, or display name. Repository metadata comes from that same claim. A Claude binding
also needs the short absolute Unix socket path served by its existing opted-in listener.

```sh
node src/cli.js bind --state-dir "$HOME/.config/discord-surface" \
  --channel-id CODEX_CHANNEL_ID --guild-id DISCORD_GUILD_ID \
  --provider codex --native-id CODEX_SESSION_UUID --workspace /absolute/workspace \
  --conductor-id CONDUCTOR_ID --repo-key CANONICAL_REPOSITORY_KEY

node src/cli.js bind --state-dir "$HOME/.config/discord-surface" \
  --channel-id CLAUDE_CHANNEL_ID --guild-id DISCORD_GUILD_ID \
  --provider claude --native-id CLAUDE_SESSION_UUID \
  --workspace /absolute/workspace --endpoint /absolute/private/probe.sock \
  --conductor-id CONDUCTOR_ID --repo-key CANONICAL_REPOSITORY_KEY
```

`provision` creates or reuses one text channel for the stable conductor under its configured
vendor category. Its topic is a fixed address marker. Local SQLite stores the provider,
canonical repository key, native UUID, generation, readiness, history coverage, and custody. It
never creates a native executor or resumes a session. The category comes from configuration, so
a Codex command cannot choose the Claude category.

```sh
node src/cli.js provision --state-dir "$HOME/.config/discord-surface" \
  --provider codex --conductor-id CONDUCTOR_ID \
  --repo-key CANONICAL_REPOSITORY_KEY --task-name optional-presentation-name \
  --native-id CODEX_SESSION_UUID --workspace /absolute/workspace
```

Repeated setup with the same conductor ID verifies the existing category, fixed marker, binding,
URL, and generation before returning the same channel. It does not rewrite the topic. A fresh
invocation that sees a remote marker must carry `--channel-id` before it can adopt that channel.
An existing setup channel can be adopted explicitly after category and legacy native metadata
validation:

```sh
node src/cli.js provision --state-dir "$HOME/.config/discord-surface" \
  --provider codex --conductor-id CONDUCTOR_ID \
  --repo-key CANONICAL_REPOSITORY_KEY --native-id CODEX_SESSION_UUID \
  --workspace /absolute/workspace --channel-id EXISTING_CHANNEL_ID
```

Legacy v1 or v2 topics are read-only evidence. Ordinary setup and handoff reject them. A
one-time migration requires the explicit channel ID and flag below. It validates the local
conductor, repository, provider, native UUID, generation, guild, and category before one bounded
topic update:

```sh
node src/cli.js provision --state-dir "$HOME/.config/discord-surface" \
  --provider codex --conductor-id CONDUCTOR_ID \
  --repo-key CANONICAL_REPOSITORY_KEY --native-id CODEX_SESSION_UUID \
  --workspace /absolute/workspace --channel-id EXISTING_CHANNEL_ID \
  --migrate-legacy-topic
```

A definite Discord response records migration success or rejection. A lost response stays
unresolved and blocks migration, rebind, handoff, and readiness until the existing
evidence-based reconciliation command proves its outcome. Migration never recreates a channel,
retries a request, or restores execution readiness by itself.

A successor native session keeps the same channel only through an explicit drained or reconciled
handoff. Account rotation does not change the binding. The manual handoff path below retains
caller-supplied channel, predecessor UUID, generation, and handoff ID values:

```sh
node src/cli.js handoff --state-dir "$HOME/.config/discord-surface" \
  --provider codex --conductor-id CONDUCTOR_ID \
  --repo-key CANONICAL_REPOSITORY_KEY --channel-id CHANNEL_ID \
  --from-native-id OLD_SESSION_UUID --from-generation 1 \
  --native-id NEW_SESSION_UUID --workspace /absolute/workspace \
  --handoff-id AUTHORITY_HANDOFF_ID
```

Canonical conductor pickup can derive those values from the active binding and lock history.
Supply the authoritative remote, vendor, stable conductor ID, exact successor UUID, workspace,
transcript, and worker manifest:

```sh
node src/cli.js handoff --state-dir "$HOME/.config/discord-surface" \
  --from-lock --repo FULL_AUTHORITATIVE_REMOTE --provider VENDOR \
  --conductor-id STABLE_ID --repo-key CANONICAL_KEY \
  --native-id SUCCESSOR_UUID --workspace FULL_WORKSPACE \
  --session-file EXACT_TRANSCRIPT --worker-file EXACT_MANIFEST
```

For Claude, also pass `--endpoint FULL_ENDPOINT`. Normal pickup requires the canonical lock to
show the predecessor release followed by the successor claim, with no intervening owner-changing
verb. Forced takeover or missing history fails closed. The exact transcript and worker manifest
must identify the full successor UUID and live process generation. Unresolved intake or
publication custody still blocks the handoff and remains unchanged on refusal.

Handoff changes the local native binding and generation after explicit authority and drained or
reconciled custody. It does not edit the topic. Legacy topic publication custody, when present,
must be explicitly reconciled before migration or handoff. A late legacy publication settles
only its own audit record and cannot change local readiness or history coverage.

An interrupted channel create leaves a durable intent. A later invocation may reconcile an exact
topic marker or use explicit `--channel-id` adoption. If the create outcome is unknown and no
channel evidence exists, the adapter stops rather than creating a possible duplicate. Discord
permissions still need to allow channel creation under the selected category. `--task-name`
changes presentation only. Ordinary workers and forks have no provisioning path.

The bind and rebind commands reject a malformed UUID. Rebind and unbind wait until all accepted,
dispatching, submitted, uncertain, and reply custody states have been reconciled. Unbind leaves
an inactive tombstone so replied history remains readable. Each binding generation is persisted
and stale native replies are rejected. Provider identity is checked with the UUID at every
native reply boundary, so the same UUID under another provider cannot populate custody.

## Gateway and courier routes

Start and stop the one Gateway consumer with the local macOS `lockf` singleton.

```sh
node src/cli.js start --state-dir "$HOME/.config/discord-surface"
node src/cli.js status --state-dir "$HOME/.config/discord-surface"
node src/cli.js stop --state-dir "$HOME/.config/discord-surface"
```

To select one already registered courier route for a Gateway run, pass its exact route ID to
`start`:

```sh
node src/cli.js start --state-dir "$HOME/.config/discord-surface" \
  --courier-route-id ROUTE_ID
```

The CLI resolves the ID from existing state before starting the Gateway. A present option
without a value or an unknown ID fails closed. Omitting the option keeps courier selection
disabled. This exposes route selection only. It does not register a route, intercept a Desktop
session, or prove live Discord and native qualification. Those checks remain required before
operator activation.

The courier's trusted native `PreToolUse` hook must run the installed guard before
`mcp__codex_app__send_message_to_thread`:

```sh
/bin/sh /absolute/path/to/discord-surface/src/courier-guard.sh \
  --disable-warning=ExperimentalWarning \
  --db /absolute/path/to/surface.sqlite --courier-route-id ROUTE_ID
```

The wrapper runs Node from a fixed absolute path rather than resolving `node` from the inherited
`PATH`, so an earlier PATH entry cannot shim the guard. It tries `/usr/local/bin/node`,
`/opt/homebrew/bin/node`, then `/usr/bin/node`, and runs the first one present whatever its
version. Set `DISCORD_SURFACE_NODE` to the absolute path of a supported `node` executable when
that first one is another release line or none of them exists, such as nvm-only installs.

The guard reads the native hook event from stdin. It requires the registered courier session and
workspace, the fixed recipient and exact prompt from one persisted attempt, current binding
ownership and an unacknowledged message. It atomically records one forwarding claim before
allowing the tool. Refusal writes the blocking reason to stderr and exits 2. Success leaves
stdout empty. Startup failures also exit 2. The registered transcript root is checked before
authorization. A refusal before any forwarding claim leaves the original message accepted and
records definite non-forwarding, even if the courier queue already accepted it. A later queue
result cannot override that refusal. The existing attempt stays held without automatic replay.
Refusal after a forwarding claim cannot undo it. The database must already have the current
schema. The guard never creates, migrates or repairs it. A claim survives restart or an unknown
host-call outcome and cannot be retried. It neither acknowledges the message nor completes its
reply obligation. Installing this command does not trust a project hook or activate a route.

A courier attempt that ends without queuing the message is recorded as not submitted with the
reason it ended: `courier dispatch stopped before queue submission`, `courier dispatch ended before
queue submission` (the courier's app server failed to start, timed out or refused at `initialize`
before the queue request was written, or the courier's own checks stopped it first), `courier queue
submission refused`, `courier authorization stale`, `courier authorization held`, `courier
authorization conflict`, or `courier provider has no fixed queue boundary`. The attempt is retired
as the message returns to `accepted`. A retired attempt can never get a forwarding claim, so the
message cannot arrive twice. A running Gateway then delivers the message through the parent session
in the same piece of work, after the parent's current turn. When the Gateway stopped first, the next
start retires the attempt and delivers it the same way. The sender sees the parent session's
outcome, not the courier attempt's. If the cause repeats on the parent route, that route's own rules
apply: a launch that fails for good holds the message, an attempt with no answer gets the timed
retry, and a refusal ends the message with one notice. A signed watcher notice is retired the same
way and then waits for explicit courier recovery, which opens a new courier attempt. A guard refusal
also waits for explicit recovery. An `uncertain` attempt is never retired or replayed automatically.

A not-submitted courier attempt recorded by an older release carries no reason, so it is not retired
automatically and holds its session. Free it with:

```sh
node src/cli.js recover --state-dir "$HOME/.config/discord-surface" \
  --courier-message-id DISCORD_MESSAGE_ID --courier-attempt-id ATTEMPT_ID
```

The command retires the attempt only while the message is `accepted` under its current binding,
with no native acknowledgment, no forwarding claim and no dispatch claimed after the attempt. It
refuses a guard record without its complete marker. The Gateway then delivers the message through
the parent session.

A signed watcher notice whose courier attempt was retired, by courier recovery or by
`recover --message-id <id> --resolution not_submitted`, can only be sent again over the courier
route it was signed for. When that route is registered again at a new generation, whether
replaced or reactivated, or is revoked, the notice can never be sent and holds its session, since a
revoked route only becomes active again at a higher generation. `status` lists it as
`not_submitted` with the courier recovery command, and `courierDeliveries` gives its latest
attempt the reason `release_required`. That command then releases the notice: it records the
not-executed disposition with the notice's native session, its generation, the retired attempt
and its route, and the notice becomes `rejected`. The notice and every receipt stay, it is never
sent again, and the session's later messages go ahead. A repeat reports `duplicate` and writes
nothing. The command releases nothing while the notice is being dispatched or has a native
acknowledgment or a forwarding claim. Where `courierDeliveries` gives a notice's latest attempt the
reason `eligible`, the command takes two runs: the first retires the attempt, `status` then names
the same command, and the second releases the notice. An `uncertain` notice is first resolved with
the command `status` names: `--resolution not_submitted` retires its attempt, and one run of the
courier command then releases it.

The courier's forwarding prompt has it run `courier-input`, which prints the exact persisted input
of its attempt. The command reads the store in a child process. When that read has not finished
after 15 seconds, the command kills the child, prints
`discord-surface: courier database read timed out after 15000 ms` and exits 1, so a store path
swapped for a FIFO after its check cannot hold the command forever. If the command itself is killed
before then, the child ends itself 5 seconds after the 15 second bound. A store, journal or
write-ahead log that is not a regular file is refused before the child starts, as described under
[A store file that is not a regular file](#a-store-file-that-is-not-a-regular-file).

`status` includes a `gateway` process object. Its `state` is `running` only when the runtime PID
file and the matching `ps` command identify this adapter and state directory. `stopped` means no
PID file exists, `stale` means the recorded process is gone, and `unknown` means the PID file or
owner identity cannot be verified. A running process without a saved report still shows
`connection: unverified-live`.

Both `status` and `status --all` show `gateway.lastConnectionReport` when a valid report is
saved. It contains the Gateway's last reported `state` (`connected` or `disconnected`) and
`since` time in UTC. `stale: true` means the writer could not be verified as the running
Gateway. This can happen after a crash or a restart. A clean stop removes its last report if
it still owns the row and the store accepts the write. If the store refuses the removal, the
Gateway still stops and status marks the retained report stale.

The Gateway logs `<time> Discord Gateway disconnected` when it detects a lost connection
and `<time> Discord Gateway ready` when it connects or resumes. During an outage it logs
`<time> Discord Gateway still disconnected for <hours>h (since <time>)` at most once an
hour. This works without bindings. If saving fails, the Gateway logs the first save failure for
that state and retries after one second. After each retry fails, it doubles the wait up to one
minute. A connection transition replaces the pending observation and saves immediately. If
that save fails, its first retry waits one second.

Before login, the Gateway reads the saved value as its baseline. An absent row counts as a
successful read. If the store is locked at startup, the first save attempt or retry that can
read it takes the baseline. Each successful save advances the baseline to the value just
written. A retry or hourly refresh saves if the row still matches the baseline, is absent,
or does not contain a valid report. A retry ends when it saves or finds a valid report that
differs from the baseline. Stop or failed startup cancels pending saves and discards the
baseline. Cleanup can remove only the value this Gateway last saved.

When two Gateways share one store, a delayed first save can replace the other Gateway's report
once if that report is the first value it can read.

<!-- The full test run for this issue #718 revision is pending. -->

If another process holds a write lock that prevents the store from opening, both status modes
report `state database is not usable: database is locked`. Once the store can be read, both
modes show the last successfully saved observation.

When a reconnectable close interrupts startup intake, the Gateway finishes starting.
Transport readiness stays down until recovery for the new connection completes. If ready or resume
arrived during startup, the Gateway begins that recovery at the end of setup. Otherwise, the next
ready or resume starts it. The reconnect pass resumes from the saved history cursor and message rows.

Binding `ready` describes intake that caught up through its saved cursor. Use
`status` or `status --all` and `gateway.lastConnectionReport` to check the transport. A binding
can be `ready` after a disconnected start or a refused readiness write. The next ready or resume
still runs catch-up from the saved cursor before live dispatch resumes.

If Discord reports a final close to a running Gateway, `run` performs the same ordered cleanup
as a signal stop and exits nonzero. The log and the exit error identify the close code and shard
and include up to 200 characters of the event's reason, with control characters escaped.
A close during an ongoing signal stop leaves the
successful stop's exit code at zero. The ordered stop has no overall deadline.

During startup, the Gateway keeps the first final close while the current step settles. `run`
reports the code, shard and reason through failed-start cleanup and exits nonzero. A ready
event or a later signal does not replace the retained failure.

| Startup step | What happens if Discord will not reconnect |
| --- | --- |
| Shard login | A rejected login keeps its original error. If login fulfills after a final close, startup fails with the retained close. With a reconnectable close, the shard's login waits for ready. |
| Command registration | Startup fails when registration settles. |
| Handoff recovery | Startup fails at the handoff boundary. |
| Thread discovery | Startup fails when discovery settles. |
| Intake recovery | The close interrupts recovery. The error still identifies startup intake recovery and includes the close details. |
| Final setup | Startup rejects before it reports success. Failed-start cleanup removes any watcher started during setup. |

When a close interrupts intake, the bindings the Gateway marked stay `recovering` until the next
recovery. If the store refuses a readiness update at disconnect, the Gateway logs the failure
and continues. The connection report tracks the disconnect separately.

During a reconnectable outage, a saved reply, acknowledgment reaction, or interaction response
can be sent while the event connection is down. Failure and uncertain
delivery notices wait for transport readiness. For a slash command admitted before the close,
the Gateway attempts the initial response within the existing 2.5-second callback budget
and defers dispatch until recovery when necessary. A slash command received while its
binding is recovering gets a private rejection and creates no queued request.

A call to `start()` while startup is pending joins that attempt. Calling `start()` again on a
running Gateway logs in again, runs startup recovery and replaces the acknowledgment watcher.
This also applies when the first start returned while disconnected. The new start closes the old
watcher without waiting for its active pass. Stopping the Gateway waits for both watchers to finish
before the store closes. A stopped Gateway object refuses to start again.

`status` prints the current state in full: `config`, `gateway`, `readiness`, `bindings` and
`held`. Message and receipt history is a window, so the output does not grow with the store.
`messages` holds every message in an unresolved state (`accepted`, `dispatching`, `uncertain`,
`submitted`, `reply_ready`, `replying`, `reply_failed` or `reply_unknown`), however old, plus the
newest 50 messages in the order `--all` lists them. It also holds the oldest 200 of the other
messages the Gateway still owes work on, read with the same queries start and reconnect use: a
`dispatch_failed` message whose failure notice is still owed, a message whose acknowledgment
reaction is still owed, and a pending decision click's message once it has one. An acknowledgment
retry scheduled for later counts until it could only start more than one minute after its first
attempt, because the Gateway then records the retry as expired instead of sending it. When more
owed messages exist, `window.leftOut` says how many were left out and that `status --all` shows
them. `courierDeliveries` covers the messages printed, which includes every message a courier
recovery can still act on. `receipts` holds the newest 200 receipts plus every receipt of a
decision click that is still pending, because a click gets a message only when its answer is
queued for the session. The `window` object gives each limit as `newest`, how many rows are
`shown`, and the `total` in the store. A row its owner cannot read does not stop `status` or
`status --all`: `window.unreadable` lists it, with the message id or the read that failed and its
error, and the rest prints. A row holding an integer outside JavaScript's safe range, above
9007199254740991 or below -9007199254740991, is listed the same way: a message by its message id,
and a receipt, binding, topic publication or ended failure notice under that `read` with its `id`
and an error naming the column and its value. One unreadable decision receipt hides every pending click, because the
decision history is read as a whole. A receipt or resolved message older than the window needs
`status --all`, which takes no value and prints every message, receipt and courier delivery. On a
store that has run for months that is hundreds of megabytes, so redirect it to a file.

When the Gateway is offered a message whose stored row it cannot read, it sets that message
aside and continues taking in later messages. It leaves the stored message untouched and logs
the set-aside once. Both status modes show the complete `setAsideMessages` list and its `count`.
Each entry gives the message ID, its Discord channel or thread ID, the first 256 characters of
the read error, and when the record was made. A readable offer of that same message clears the
record and follows normal intake and duplicate handling. The store keeps one record per
unreadable message through restarts, binding changes, Discord deletions and compaction until
such an offer. If the stored row loses its ID, the record still blocks taking in a replacement
from Discord. The record can outlive the message's place in the normal status history window.

The Gateway shares one asynchronous transcript search and retry schedule across messages
waiting for the same Codex session and root. The first search starts immediately when a place
is free. Each Gateway allows one pending search operation per folder and two across different
folders. If either limit is reached, the search joins the line. When a read returns or throws
and its handles close, the first queued search whose folder is free starts in the same turn.
Waiting in line leaves the search count and retry schedule alone.

After a miss the Gateway waits 250 ms, then doubles the wait after each miss up to 60 seconds.
A found file, a changed root or a rebound session resets the schedule. When a search finds the
file, it wakes every waiting observer immediately. When the last observer leaves or the session
is rebound, its observer search retires and leaves the line. Pending filesystem work keeps its
place until it returns and its handles close. The Gateway discards a retired search's result.
Two unanswered folders can pause searches in other folders until one answers or the Gateway
restarts.

A dispatch that needs a search joins the same line. It has five seconds in total to wait for a
place and run its own search for a fresh cursor. If the search finishes in time, the Gateway
checks custody and stores the cursor before sending. If the deadline expires, the Gateway
sends nothing and returns the message to `accepted`. The existing recovery retries it with a
fresh cursor when it can read the folder. A late result cannot send the expired dispatch.

After one minute without a transcript, `status` and `status --all`
show it under `readiness.missingTranscripts`, with the provider, native ID, root, first missing
time, search count, next search time and number of submitted messages waiting. The note appears
even when a search is pending or in line. Once a note exists, a retry still in line or pending
after five seconds updates it with the current search count, the relevant folder guidance and
a next search time of `null`. A retry that returns sooner uses the usual note update.
The Gateway stores one readiness record for the session and removes it when it finds the file or stops
watching the session. If removal fails, it retries on the next search, within 60 seconds
if no search is due, and at Gateway stop. Startup clears the saved records. If a second
Gateway starts on the same store, the Gateway still watching a missing session restores
its record at its next search.

The note gives one of three actions.

- **This session's folder is not answering.** Check that its root is reachable from the Gateway host.
- **This session's search is paused because two other session folders are not answering.** Check the two named sessions' folders from the Gateway host. The Gateway retries automatically.
- **Restore the original transcript.** If available, put it back at the listed root. If the session is gone, no recover command settles an already-submitted message.
The Gateway retries automatically and restores the ordinary guidance when a search finishes without finding the file.

When a button answer cannot be recorded, both `status` and `status --all` include it in
`failedDeletedDecisionAnswers` while the click's original binding is active. The list covers
questions in channels, live threads and deleted threads.
Both commands omit failure rows with no saved binding or that cannot be read. Recovery removes
those rows without logging that the binding ended.
Each entry gives the interaction ID, the question channel as `threadId`, its binding channel as
`parentChannelId`, the first failure time, the failed try count and the last error. `threadDeletedAt`
is null until a thread is deleted. Hidden characters in errors are escaped, and long errors
are shortened. After a notice attempt, `noticeStatus` shows
`posted`, `retrying`, `exhausted` or `unknown`. An unreadable notice reservation shows
`unreadable` while the failed click remains visible. An owed click does not block a rebind,
unbind, or handoff. When any click records the answer to the same question, other owed
clicks for that question stop retrying and disappear from the failed list without a notice.

When the binding is replaced or removed, the owed click stops retrying. The Gateway posts
one ending notice where the question appeared, or in the original parent if the thread was
deleted. After recovery records the ending, `status` lists the newest
200 endings under `endedDeletedDecisionAnswers` with their reason, ending time, notice status
and try count. `status --all` includes every saved ending.
An `unknown` notice may have been posted. An `exhausted` notice used all five tries without posting.

`compact-store`, run as the README describes, opens the store to copy it, opens that copy
read-write to remove the repeated receipts, opens the store and its compacted copy read-only to
check the result, and opens the compacted copy once more as this release would. A store, journal
or write-ahead log that is not a regular file is refused before the lock is taken, as described
under [A store file that is not a regular file](#a-store-file-that-is-not-a-regular-file). Each of
the five opens has a 15 second limit, which also covers its first read, where SQLite reads
`-journal` and `-wal`. When one has not returned by then, as happens when one of those files is
swapped for a FIFO after the command checks it, the command prints
`discord-surface: compact-store database read timed out after 15000 ms` and ends itself with
SIGKILL, so a shell reports exit status 137. A run ended this way has not changed the store. It
leaves `surface.sqlite.maintenance`, and any copy it had started:
`surface.sqlite.compact-copy-<time>` or `surface.sqlite.compact-<time>`. As after any killed run,
the next run refuses until the lock is removed. It does not use a left-over copy again, and the
copy can be deleted. The work after the opens has no limit, because its time grows with the
store. That includes the two copy steps, the SQLite backup that writes
`surface.sqlite.compact-copy-<time>` and the `VACUUM INTO` that writes
`surface.sqlite.compact-<time>`, since each opens its file and copies into it in one step. So the
command first makes each of those files as its own new empty file. When anything is already at
that name, a FIFO included, the run fails at once with
`discord-surface: <file> could not be created (<reason>); nothing was replaced`, where the reason
is the line above for a file that is not a regular file and `EEXIST` otherwise. It leaves what it
found at the name, removes its lock and changes nothing else. A file swapped for a FIFO after the
command made it still makes that step wait without end, printing nothing, and the store is
unchanged. Ctrl-C stops the command and leaves the lock and the FIFO, plus `compact-copy-<time>`,
complete but with its repeated receipts already removed, when the wait was in `VACUUM INTO`, and
they are cleared the same way. With
`--swap`, a compacted copy that is not a regular file when it is synced, a directory included, is
refused with `is not a regular file; nothing was replaced`, and one that cannot be opened for that
sync fails with `could not be opened for its sync (<code>); nothing was replaced`. A copy gone
earlier, when its size is read or, with `--swap`, its mode is set, gets the same message with that
step in place of the sync. In each case the store stays as it was. When the copy
cannot be renamed over the store, the backup name made for it is removed again and the command
fails with `nothing was replaced`, with two exceptions. If the store path no longer holds the
original, the backup name is kept and the error ends `the original store is kept at <backup>`. If
the backup name cannot be removed, it is left, the error still ends `nothing was replaced`, and a
line on standard error says `could not remove <backup>`. When the store path does not hold the
synced copy after the rename, because the copy or the store path was replaced, the command puts
the original back in place when it can and fails with `what is at the store path after the swap is
not the compacted copy that was checked`, saying where the original is. It does the same, with
`the store path could not be read after the swap`, when the store path cannot be read after the
rename.

The Codex provider queues each message for thread `<UUID>` by starting
`codex app-server --listen stdio://` in the bound workspace and sending `initialize` and then
`thread/queue/add` on its standard input, the same method and persisted queue `codex queue`
uses. Codex marks that method experimental, so `initialize` declares the experimental
capability. A Codex refusal, an error reply to `initialize` or `thread/queue/add` including one
from a version without the method, ends the message `dispatch_failed`, and so does a thread ID or
session root the Gateway rejects before it starts the app server. If an earlier attempt for the
same message ended uncertain, a refusal leaves it `uncertain` instead, because that attempt may
have queued it, and a refusal while the Gateway stops leaves it `accepted` for the next start.
The Gateway reports the uncertain delivery and holds the session's later work until the
delivery is resolved or the operator releases the hold. See [Delivery and recovery](#delivery-and-recovery).
Each send has a 30 second limit. A send that ends or reaches the limit
before the request is written is not submitted, and one that does so after the request is
written but before Codex replies is uncertain. When the app server fails to start, exits or
reaches the limit before it replies, the Gateway tries the message again by itself, as described
under Delivery and recovery. A `dispatch_failed` message is never tried again, not even by a
restart or a reconnect, and the refusal ends a timed retry already queued for it. The provider observes only
the matching session JSONL file and does not select a task by name, newest activity, directory,
or process ID. The runtime never adds approval bypass flags.

### A store file that is not a regular file

Every command that opens the store first checks the store path and the `-journal` and `-wal`
files beside it, because SQLite reads each of them when it exists and a read of a FIFO waits for
a writer that may never come. When one of them exists and is not a regular file, the command
prints a line such as

```text
discord-surface: the store could not be opened: /path/to/surface.sqlite-journal is a FIFO, not a regular file
```

and exits 1 at once. The line names the file and says what it is: `a FIFO`, `a directory`,
`a socket`, `a device` or `something else`. The check uses the file SQLite opens, so it follows
every symbolic link on the way in order, in a folder of the store path or in a link's target, and
a `..` after a link goes up from the folder that link leads to. It checks the `-journal` and
`-wal` beside that file, and the line names that file. A `-journal` or `-wal` that is itself a
link to a FIFO is refused like a FIFO. The refused command creates, changes and removes nothing,
so it leaves no lock, PID file or copy. `courier-guard` writes the same reason to stderr
without the `discord-surface: ` prefix and exits 2, as for its other startup failures. Remove or
rename the file the line names, then run the command again. A store that does not exist yet is
not refused here: a command that creates the store still creates it, and the others report it
missing as before. A link that leads nowhere counts as a store that does not exist yet.
`recover --resolution hold_released`, which opens only a store that already exists, is checked the
same way: it refuses such a file with the line above, and reports a missing store as
`state database is missing` without creating the store or its folder.

The Gateway does the same at every start. `start` and `run` print that line and exit 1 before
they take the singleton lock or open a connection to Discord. The Gateway does not retry, because
the file stays wrong until someone removes it. A supervisor set to restart it on failure starts it
again at its own interval, and each start adds one refusal line to the log.

The check runs just before the open, so a file swapped for a FIFO between the two, or a link
changed to lead somewhere else, is not caught. `peer-result`, `courier-input`, `compact-store` and
`verify-store` give their opens, and the first read where SQLite reads `-journal` and `-wal`, a 15
second limit. `peer-result`, `compact-store` and `verify-store` then print
`discord-surface: <command> database read timed out after 15000 ms` and end themselves with
SIGKILL, so a shell reports exit status 137. `courier-input` prints
`discord-surface: courier database read timed out after 15000 ms` and exits 1. Every other
command opens the store read-write with no limit, the Gateway included, and can then wait until
it is stopped. Ctrl-C or a signal to its process stops it, and the store is unchanged.

### A journal left by an interrupted write

When SQLite needs to roll back a journal left by an interrupted write, a read-only command
such as `peer-result` or `courier-input` prints a line like this and exits 1. Only that case
prints it: a store another process holds locked, a corrupt or unreadable store file, another
schema version or a missing store keep their own messages.

```text
discord-surface: the store could not be opened: /path/to/surface.sqlite-journal was left by an interrupted write. Run `discord-surface status` on the same store to recover it (the store file must be writable)
```

The read-only command leaves the store and its files as they were. Run
`discord-surface status` with the same `--db` or `--state-dir` if you set one, then retry
the read. Starting the Gateway on the same store also lets SQLite roll back the journal.
The rollback writes to the store file, so while that file is read-only `status` fails with
`discord-surface: state database is not usable: attempt to write a readonly database` and the
journal stays. Make the store file writable, then run `status` again.
`compact-store` opens the store for writing before its read-only checks, so SQLite rolls the
journal back there first. While `compact-store` runs, `courier-input` reports
`store maintenance is running` before it reads the store, as it does for any other store, and
`peer-result`, which reads the store before that check, can still print the journal line.

### What an open checks

Every open checks what costs the same on any store: the tables and columns this release needs,
the declared foreign keys, the index definitions, the `bindings` table that decides where a
message goes (`PRAGMA integrity_check(bindings)`), and each page as SQLite reads it
(`PRAGMA cell_size_check`). SQLite's full integrity check and foreign key check read the whole
store, and the Gateway cannot commit a write while they run. Only these run them:

- the Gateway, once per start. `start` runs them in its own open of the store, before that
  open's migration step, which is the first write of a start, and the runtime it launches does
  not run them again. A runtime launched any other way runs them in its own open, before its
  migration step and before restart recovery;
- an open that migrates a store from an older schema version and has not run them yet, before
  the migration changes anything;
- `compact-store`, on its compacted copy;
- `verify-store`.

A store that fails either check is refused with a line that names the failed check,
`state database is not usable: state integrity check failed` or
`state database is not usable: state foreign key check failed`, or that gives SQLite's own
error, such as `state database is not usable: database disk image is malformed`, when a
damaged page stops the scan itself. A Gateway start refused this way exits 1 without writing. Damage that appears between those runs, to an index, a free page or a
foreign key, is not caught: until the next one a lookup can miss a row, and a command that
writes is not checked first. Neither is an index rebuild or an added column on a store already
at this release's schema version. [INSTALL.md](../INSTALL.md#check-the-store) says when to run
`verify-store`.

`verify-store` opens the store read-only, with the 15 second limit on its open and first read,
and changes nothing. It prints the store path with `"integrityCheck": "ok"` and
`"foreignKeyCheck": "ok"` and exits 0, or prints the refusal and exits 1.

### Claude Channels configuration

Claude Channels require opt-in when the native Claude session launches. `claude-channel` is a
channel server: it declares Claude Code's `claude/channel` capability, and Claude Code starts it
from the MCP configuration passed at launch. Its instructions to the session carry the pickup
acknowledgment rules, followed by a short Discord formatting note: what Discord renders, that
markdown tables do not render, to use a code block for a table up to 36 characters wide or
[attach a table image](#table-images) for a wider table with the main finding in the caption, to lead a long answer with the
decision, finding or ask and keep paths and links for the end, to send a long document as a
file attachment, and to attach a local file the operator should read with the `reply` tool's
`files` list rather than paste its path. Both Claude binding kinds receive the same formatting
guidance with a different attach instruction. The channel server gives it once in its
instructions to the session, with the `reply` tool sentence above. The native `Monitor` listener
(`claude-monitor`) ends every payload's `instructions` with it, and a payload that carries a
`reply.command` adds that a local file is attached by adding `--attachment-file` and its path to
that command, one file per reply, with the answer then fitting one 2,000-character message.
Watcher notices and agent packets have no `reply.command` and get the formatting guidance
alone. Codex bindings receive no formatting note. Put the channel server command, with the exact
pre-bound UUID and short owner-only socket path, in an MCP configuration file:

```json
{
  "mcpServers": {
    "discord-surface": {
      "command": "node",
      "args": [
        "/absolute/path/to/discord-surface/src/cli.js",
        "claude-channel",
        "--state-dir",
        "/Users/you/.config/discord-surface",
        "--native-id",
        "CLAUDE_SESSION_UUID",
        "--socket",
        "/tmp/discord-surface-claude-501/probe.sock"
      ]
    }
  }
}
```

The key under `mcpServers`, `discord-surface` here, is the server name the launch flags use. A
Claude launch needs both of these flags to load the channel server:

- `--mcp-config FILE` loads the configuration file above.
- `--dangerously-load-development-channels server:discord-surface` makes Claude Code load that
  configured server as a channel although it is not on Claude Code's approved channel allowlist,
  after a confirmation dialog at startup. The CLI describes the flag as for local channel
  development only.

Claude Code's channels documentation sets two limits on this flag. Channels need Anthropic
authentication through claude.ai or a Console API key, and are not available on Amazon Bedrock,
Google Cloud's Agent Platform or Microsoft Foundry. When an organization's `channelsEnabled`
setting blocks channels, it blocks this flag too: the MCP server still connects and its tools
work, but no channel message arrives, and a startup warning asks for an admin to enable the
setting.

Keep the normal permission mode chosen by the operator. Claude Code 2.1.336 has both flags, and
its `--help` lists `--mcp-config` but not the development channels flag, which the channels
documentation says stays out of `--help` during the research preview. EOF or transport close
stops the HTTP server, socket, MCP transport, and local state handle.

The channel process forwards events only after checking its exact native UUID, binding endpoint,
and generation. Its `reply` tool requires the inbound Discord message ID and generation, and an
optional `files` list attaches local files to the same message (see
[Native reply local files](#native-reply-local-files)). It persists reply custody before
acknowledging the MCP tool call. A Claude session without
launch-time channel opt-in is not attached or resumed by this adapter.

To resume a bound Claude session with Channels on a host without the
[launcher](#resume-a-bound-claude-session):

1. Confirm the Gateway is running, using the same `node` and `src/cli.js` it runs:

   ```sh
   /absolute/path/to/node /absolute/path/to/discord-surface/src/cli.js status \
     --state-dir "$HOME/.config/discord-surface"
   ```

   `gateway.state` is `running` only when the `node`, `src/cli.js`, state directory and database
   that ran `status` match the Gateway's own command. `stopped` or `stale` means no Gateway runs
   on this state directory: start it as shown under
   [Gateway and courier routes](#gateway-and-courier-routes). `unknown` with `reason`
   `pid-owner-mismatch` means the process `gateway.pid` is alive but its command does not match.
   Print that command with the `gateway.pid` in place of `GATEWAY_PID`. Without `-ww`, `ps` cuts
   the line at the terminal's width:

   ```sh
   ps -ww -o command= -p GATEWAY_PID
   ```

   - If it reads `NODE CLI run --state-dir` with this state directory, it is this directory's
     Gateway started with another `node` or checkout, for example after an upgrade. Run
     `status` again with `NODE` and `CLI`, its first two words, adding its `--db` if it has
     one, and check for `running`.
   - If that `status` fails because `NODE` no longer exists, as when a Homebrew upgrade removes
     the old versioned path, no `status` can match that Gateway and `stop` refuses it. Restart
     it: `kill -TERM GATEWAY_PID` sends the signal `stop` would send. Once `status` run with the
     current `node` reports `stopped` or `stale`, start the Gateway with the current `node`.
   - Any other command means the pid now belongs to another program and no Gateway runs on
     this state directory. Do not signal it. `stop` refuses it. Start the Gateway: `start` locks
     `runtime.lock` in the state directory before the Gateway runs and refuses with `already
     locked` while a Gateway still holds it, and the Gateway it starts writes its own pid file.

   `unknown` has four other reasons: `pid-file-corrupt` and `pid-file-invalid` when the pid
   file cannot be read, `process-probe-failed` when the pid cannot be signalled, as for another
   user's process, and `process-inspection-failed` when `ps` fails.
2. In `bindings` from that `status` output, find the entry with `"provider": "claude"`,
   `"active": true` and the `channelId` of the session's Discord channel. Its `nativeId` is the
   session UUID, `CLAUDE_SESSION_UUID` below, its `endpoint` is the socket path, and its
   `workspace` is the directory the session ran in.
3. Write the configuration above to a file in a directory you own, such as
   `/absolute/path/to/discord-surface-channel.json`. Use the Gateway's `node` as `command`, its
   `src/cli.js` path, your state directory, that `nativeId` and that `endpoint`. If step 1
   restarted the Gateway because its `node` was gone, use the `node` you started it with.
4. If the session is already open, do not resume it again. Use that session and start its
   native Monitor only when its bound socket has no listener.
5. From an interactive terminal in the binding's `workspace` directory, resume the session with
   both flags. Claude Code stores sessions per project directory and looks for a session ID in
   the current one first.

   ```sh
   cd BINDING_WORKSPACE
   claude --resume "$CLAUDE_SESSION_UUID" \
     --mcp-config /absolute/path/to/discord-surface-channel.json \
     --dangerously-load-development-channels server:discord-surface
   ```

6. Accept the development channels confirmation. Send a fresh Discord message to the bound
   channel and confirm a visible reply from the resumed session. If none arrives, read the
   channels notice below Claude Code's startup banner and check the limits listed above.

A running Claude session may opt into the same transport through its native `Monitor` tool
without a session restart. Start this blocking command from `Monitor` with the exact bound UUID
and socket. The command writes no startup text. Each accepted event becomes one compact JSON
line on stdout with the exact IDs and an owner-only `payloadPath`. Use `Read` on that path for
the complete event, then follow its reply instructions. The payload is retained for recovery.
The final answer goes to its suggested reply file and the command calls the same durable
`recordNativeReply` path as the Claude channel tool.

```text
Monitor command:
node /absolute/path/to/discord-surface/src/cli.js claude-monitor \
  --state-dir /Users/you/.config/discord-surface \
  --native-id CLAUDE_SESSION_UUID \
  --socket /tmp/discord-surface-claude-501/probe.sock
```

The Monitor process owns its listener lifetime. It ignores stdin EOF, stops on native
cancellation or signal, and removes only its own socket. Reply files belong to the native owner
and are never blanket-cleaned by the adapter. A second listener for the same binding waits for
it to stop, as described under [Ordinary Claude session binding](#ordinary-claude-session-binding).
A listener that finds the socket held by a listener for another binding or generation, or by a
live owner that does not identify itself, is refused at startup. Monitor startup does not promote native execution readiness. Discord intake readiness and native
execution status remain separate. A stopped or abruptly lost Monitor never causes submitted work
to be sent again.

### Ordinary Codex session binding

Run these commands from the existing Codex session's own command context after configuring the
adapter. Caller identity comes from the native session environment and is checked against its
transcript. Do not copy another session's identity into that environment.

```sh
node /absolute/path/to/discord-surface/src/cli.js ordinary-bind \
  --state-dir "$HOME/.config/discord-surface" \
  --channel-id EXISTING_CHANNEL_ID
```

The channel must already exist in the configured server. A quoted `--channel '#channel-name'`
can select an unambiguous name instead. The command preserves the current native session and
reports its binding, generation, transcript-proof status and Gateway wake result. It does not
create a session or a channel. If needed, supply `--workspace /absolute/workspace` and
`--session-root /absolute/codex/sessions`. The workspace must match the transcript. Existing
bindings retain their recorded session root when that option is omitted.

A successful binding or requested wake is not delivery proof. Readiness can remain pending or
unavailable until native identity and intake recovery succeed. A running Gateway must advertise
ordinary-binding wake support. Coordinate an upgrade with its owner when it does not. Do not
send signals to an incompatible shared Gateway. Only one ordinary bind runs at a time, exit 75
means the lock was busy, and the command is safe to retry.

For a milestone from that same bound session, use the returned native ID and generation:

```sh
node /absolute/path/to/discord-surface/src/cli.js ordinary-post \
  --state-dir "$HOME/.config/discord-surface" \
  --channel-id EXISTING_CHANNEL_ID \
  --native-id CURRENT_CODEX_SESSION_UUID \
  --generation BINDING_GENERATION \
  --text-file /absolute/path/to/milestone.txt \
  --dedupe-key STABLE_MILESTONE_KEY
```

Keep the dedupe key unchanged when retrying the same milestone. The command checks the caller
against the active Codex binding before posting. Its receipt distinguishes a completed Discord
send from a pending or uncertain outcome.

`/discord-bind` is maintained outside this package in the shared skills repository. Its
ordinary-session integration is a separate delivery requirement. These CLI commands do not
install or verify that skill integration. Live native delivery and operating-system
qualification remain separate from local simulated tests.

### Ordinary Claude session binding

This path binds one existing Claude Code session to one existing message-capable channel. It
does not create a channel, start or resume Claude, copy transcript history, change permission
mode, or bypass native approval. Run the bind command from the existing Claude Code session's
own command context:

```sh
node /absolute/path/to/discord-surface/src/cli.js ordinary-claude-bind \
  --state-dir "$HOME/.config/discord-surface" \
  --channel-id EXISTING_CHANNEL_ID \
  --endpoint SHORT_OWNER_ONLY_SOCKET_PATH \
  --transcript /absolute/path/to/the/exact/current/session.jsonl
```

The state directory must already be configured. `--channel-id` must name a message-capable
channel in the configured guild. `--endpoint` is the exact short absolute Unix socket path that
the Monitor will use. `--socket` is accepted as an alias when it names the same path.
`--workspace` is optional and must equal the workspace recorded in the transcript when supplied.
`--native-id` is optional and must equal the resolved Claude session ID, so omit it unless that
value is already known exactly.

The command imports the current local `~/.claude/hooks/session-chat-binding.mjs` hook and
requires it to return exactly one active `claude-code` caller with a session ID. Run it in that
caller context. Do not set or copy a guessed identity. If the hook cannot identify one active
caller, or reports another harness, the command refuses.

`--transcript` is an explicit evidence path, not an identity authority or a newest-file
selector. The adapter checks the initial transcript metadata for the resolved session ID,
`entrypoint: "cli"`, a version, and one absolute `cwd`. It derives the binding workspace from
that `cwd`, and rejects an ambiguous or mismatching `--workspace`. Keep the transcript path tied
to the same session that the caller hook returned.

The bind result reports the binding, generation, transcript proof, and a Monitor-pending state.
It does not prove that the native session is listening or that Discord intake is ready. If a
running Gateway does not advertise ordinary-bind wake support, the bind must be retried after
that Gateway is stopped or restarted with the supported build.

After the bind succeeds, read `binding.nativeId`, `binding.endpoint`, `binding.channelId`, and
`binding.generation` from its JSON result. In the same Claude session, start the native
`Monitor` tool with `persistent: true` and this command:

```sh
node /absolute/path/to/discord-surface/src/cli.js claude-monitor \
  --state-dir "$HOME/.config/discord-surface" \
  --native-id BINDING_NATIVE_ID \
  --socket BINDING_ENDPOINT
```

Run this as the native Monitor tool, not as an unrelated background shell. The command must use
the exact bound UUID and endpoint. It emits no startup line. Each accepted Discord instruction
produces one JSON pointer containing `payloadPath`, message ID, native UUID, and generation.
Read the complete payload file and run its acknowledgment command once when the message is
picked up. Continue with the payload's instructions if acknowledgment returns `recorded=true`.
On `duplicate=true`, follow the payload's duplicate-recovery instruction only for an agent
request. All other duplicates stop. On a failed, missing, or ambiguous acknowledgment, stop
without executing or replying to the request. For a human message that passes that check, write
the final answer to its owner-only reply file and run its exact `reply.command`. Acknowledgment
records receipt, not completion. The reply command records the final answer for the exact
message and generation. Do not guess either identifier. A Monitor stop or transport loss leaves
submitted custody for recovery and does not replay the instruction automatically.

The Monitor marks ordinary binding readiness unavailable with `Claude Monitor unavailable` when
it stops. On startup, if intake is unavailable because the Claude endpoint was unavailable
before event write, it reconciles that intake and requests a Gateway wake.

`claude-channel` is the other listener for the same binding. It serves the same socket and
delivers each accepted instruction as an MCP notification, with `acknowledge` and `reply` as
tools rather than as commands read from a payload file:

```sh
node /absolute/path/to/discord-surface/src/cli.js claude-channel \
  --state-dir "$HOME/.config/discord-surface" \
  --native-id BINDING_NATIVE_ID \
  --socket BINDING_ENDPOINT
```

Claude Code starts this command from the MCP configuration and launch flags in
[Claude Channels configuration](#claude-channels-configuration).

It carries the same ordinary-binding lifecycle as the Monitor, against the same identity checks
on native UUID, workspace, endpoint, and generation: on startup it reconciles an intake left
unavailable by a Claude endpoint failure and requests a Gateway wake, and when it stops it marks
ordinary binding readiness unavailable, with the reason `Claude channel unavailable`. If the
binding changed between construction and start, it refuses instead of writing. Neither listener
revokes readiness for a binding that is no longer the one it attached to, so a successor
generation keeps its own readiness.

Run one listener at a time. Both own the same socket. A second listener that starts while the
first still holds it waits for the first to stop, with no time limit, and attaches once it has.
It writes a line to stderr once its first check finds the first listener still there, then one
each minute for 5 minutes and one each hour after that. Each line gives the first listener's pid,
and each later line how long it has waited. On macOS that time includes any time the machine spent
asleep. On Linux it does not. If whatever reads the second listener's stderr has gone, its next
line ends it. That line can be up to a minute away in the first 5 minutes of the wait and up to
an hour away after that, so a waiting listener can outlive its reader by that long. It holds no
lock or socket to leave behind. Once attached, a listener writes to stderr only to report a
problem, such as a failed Gateway wake or a failed read of its binding. If that write fails, the
listener runs the same stop as on a signal, so it marks ordinary binding readiness unavailable,
removes its socket and releases its lock, then exits with status 1. If the first listener's stop
never finishes, stop that pid and the second attaches. A
conductor listener is excluded from ordinary readiness reconciliation and stop-time readiness
revocation, but attaching either Claude listener still requests the Gateway recovery wake for
the matching binding. Conductor attach and stop do not change readiness.

For an explicit milestone from the same ordinary Claude session, write the text to an
owner-controlled file and run:

```sh
node /absolute/path/to/discord-surface/src/cli.js ordinary-claude-post \
  --state-dir "$HOME/.config/discord-surface" \
  --db "$HOME/.config/discord-surface/surface.sqlite" \
  --channel-id BOUND_CHANNEL_ID \
  --native-id BINDING_NATIVE_ID \
  --generation CURRENT_GENERATION \
  --text-file /absolute/path/to/milestone.txt \
  --dedupe-key MILESTONE_KEY
```

This command resolves the current Claude caller again and requires the active ordinary Claude
binding, exact native ID, channel, and generation. Repeat the same dedupe key with unchanged
text to inspect or resume the same milestone. Add `--in-reply-to DISCORD_MESSAGE_ID` only when
the milestone belongs to that source message. A successful result proves Discord accepted the
returned message IDs. It does not prove that a human read the milestone or that Claude acted on
it.

Run the [live checks](../INSTALL.md#essential-live-check-and-return-receipt) on each installed
host. Simulated tests and package imports do not verify native approval, socket recovery, or
instruction and reply delivery.

### A listener older than the Gateway

A Claude listener, `claude-channel` or `claude-monitor`, runs the release it was started with
for as long as it runs. Upgrading the Gateway does not change it, and neither does reconnecting
the MCP server from inside the session, because the session starts the server again from the
path it launched with. A session started before an upgrade keeps a listener older than the
Gateway.

To see which release a listener runs, read the `src/cli.js` path in its command line, for example
with `ps -ax -o pid,command | grep -e claude-channel -e claude-monitor`, or ask the listener what it
reads:

```sh
curl --silent --unix-socket BINDING_ENDPOINT http://localhost/identity
```

The reply's `capabilities` list names what the listener reads beyond what every listener reads.
`thread-decision-answer-v1` means it takes a button answer from a thread. A reply without
`capabilities` comes from a listener older than the list, and the Gateway treats it as the oldest
kind. A reconnect starts the server again from the path in the session's channel configuration,
so to move a session onto the current release, first make that configuration name the current
release, then relaunch the session. The launcher writes the configuration from the Gateway's
installed release when it resumes a session, as described under
[Resume a bound Claude session](#resume-a-bound-claude-session). A hand-written MCP configuration
must be edited before the relaunch.

When a listener refuses a delivery, the Gateway reads its answer and tries the message again on
its recovery hand-off, one second after the first refusal, then two, then four. A 409 is a
conflict over the message's custody that the store can clear, so the message's third 409 ends
it. Any other 4xx ends it at the second such refusal, which keeps it alive through one momentary
refusal such as a locked store. The Gateway counts the 409s and the other 4xx separately, from
the message's stored attempts made under its current binding generation, so a Gateway restart
keeps the count and tries the message again at start. A channel waits about three seconds
plus three answers behind a listener that keeps answering 409, about one second plus two answers
behind any other 4xx, and at most 47 seconds for a mix of both, since each delivery request gives
up after 10 seconds. An ended message is `dispatch_failed`, the session's later messages are
delivered, and the operator gets a reply where the message was written, in the bound channel or
the thread. For an ordinary message it reads `This message was not delivered: Claude channel
rejected event: <status>. It will not be tried again. Send it again to retry.` A button answer
keeps its saved answer, and its reply goes under the question: it names the recorded answer, says
the session did not receive it and that it need not be clicked or typed again, since the session
can read the recorded answer. A 5xx or an attempt that may have reached the session is handled as
before. A message still `accepted` after refusals, such as one an earlier release refused, is
retired with `recover --resolution not_executed`, described under
[Delivery and recovery](#delivery-and-recovery).

### Resume a bound Claude session

On hosts that load the separate Claude launcher, resume an existing binding by its native
Claude UUID:

```sh
claude --resume "$CLAUDE_SESSION_UUID"
```

The launcher is a zsh function that wraps `claude`. It reads bindings from the state directory
`$HOME/.config/discord-surface` and needs the Gateway running on that state directory, because
it starts the channel server from the Gateway's installed release. It is maintained with
`/discord-bind` in the shared skills repository, outside this package. The Discord Surface
package supplies the `claude-channel` and `claude-monitor` commands.

The launcher attaches the Discord Channels server when it finds an active Claude binding for
that UUID and its local session records show no live Claude process holding the session. It
keeps the existing UUID and uses the endpoint already recorded in the binding.

The automatic path reports its result on stderr:

- `claude: attached Discord for …` means the launcher prepared the Channels arguments for the
  resume. Confirm delivery with a fresh Discord message and a visible reply from the resumed session.
- `claude: Discord not attached, …` explains why the launcher passed through without Discord
  Channels. Check the reason first. If the session is already open, use that session and start
  its native Monitor only when its bound socket has no listener.

Use `claude --with-discord --resume "$CLAUDE_SESSION_UUID"` to request Channels explicitly while
looking up the bound endpoint by UUID. `--with-discord NAME` selects the socket
`NAME-claude.sock` in the state directory. When you also pass `--resume` with a UUID, use the
UUID bound to that socket. `claude --with-discord NAME resume` resumes the session bound to
NAME, while a named launch with no resume target starts a fresh session.

On hosts without the launcher, follow the resume steps under
[Claude Channels configuration](#claude-channels-configuration), which name both launch flags, or
start the Monitor inside the running bound session. With the launcher loaded, prefix the resume
command with `CLAUDE_WITH_DISCORD_DRYRUN=1` to inspect its launch arguments without starting
Claude or writing the channel configuration.

### Explicit live board refresh

`board-refresh` updates one already bound status-board message from a compact rendered text
file. It requires the exact active native UUID and generation, bound channel ID, target message
ID, text file, and dedupe key. `--request-id` is accepted as the legacy alias for
`--dedupe-key`. If both are supplied they must match.

```sh
node src/cli.js board-refresh \
  --state-dir "$HOME/.config/discord-surface" \
  --native-id CURRENT_NATIVE_UUID \
  --generation CURRENT_GENERATION \
  --channel-id BOUND_CHANNEL_ID \
  --message-id STATUS_BOARD_MESSAGE_ID \
  --text-file /absolute/path/to/compact-board.txt \
  --dedupe-key BOARD_REFRESH_KEY
```

The text file must contain non-empty text no longer than Discord's 2,000-character message
limit. Before admission, the command reads the installation identity and target message,
verifies the configured guild, bound channel, exact target ID, bot author, and sent-message
provenance already recorded for that target. An already matching target is an honest no-op.
Otherwise the command makes one PATCH with mentions suppressed. It does not POST, split, retry,
delete, pin, or fall back to another target.

Board custody has one unresolved edit fence per target message across dedupe keys and native
generations. The command captures the target revision before its asynchronous reads and compares
it atomically at admission. A stale prepared request refuses before PATCH. After admission, a
timeout, abort, process stop, or malformed response remains unknown and blocks a newer edit for
that target. A pre-aborted request refuses before admission and creates no attempt. Handoff,
readiness, intake, topic publication, and ordinary-post custody remain separate. A settled
duplicate returns historical receipt evidence without requiring a fresh target read.

Reconcile a board attempt recorded as unknown only after direct evidence establishes that the
desired content was applied:

```sh
node src/cli.js recover --state-dir "$HOME/.config/discord-surface" \
  --board-guild-id GUILD_ID \
  --board-channel-id BOUND_CHANNEL_ID \
  --board-message-id STATUS_BOARD_MESSAGE_ID \
  --board-attempt-id BOARD_ATTEMPT_ID \
  --board-resolution applied \
  --board-evidence-scope EVIDENCE_DESCRIPTION \
  --board-readback-at 2026-09-12T19:00:00.000Z \
  --board-readback 'EXACT_DESIRED_BOARD_TEXT' \
  --board-sole-writer true \
  --board-single-attempt true \
  --board-no-hidden-retry true
```

`--board-readback` is the exact desired board text, not a filename. Reconciliation requires a
post-operation readback with the exact desired content, different from the pre-edit content, and
explicit sole-writer, single-attempt, and no-hidden-retry evidence. An old response or a GET of
prior content does not prove that the PATCH was unsent. The local suite uses disposable SQLite
and controlled HTTP, so it does not prove that a real Discord target exists, that the configured
token can access it, or that live Discord applies a disconnected PATCH. Those facts require
separate direct verification.

## Delivery and recovery

A Discord rate limit that names no wait does not make a request repeat at once. When Discord
answers HTTP 429 with no usable `Retry-After` header (missing, zero or not a number), the request
waits the number of seconds in the body's `retry_after` when that is a positive number, and
5 seconds when it is not, then is asked again. Only the first 64 KiB of the body is read for
this, so a larger body counts as naming no number. A 429 with a usable header waits what the
header says. This holds for the Gateway's client and for the clients of the binding,
provisioning and ticket thread commands. Two clients keep their own handling, as before. The
handoff fence asks once more after a wait that the header or the body names, if it fits before
the fence deadline, and makes one request when no wait is named. The automatic return of refused
threads makes one request on any 429, and the thread then stays away for the named wait and never
less than one minute. A ticket thread create, archive or reopen checks the binding and the command
deadline again before each retry, and sends nothing once either has changed or passed.

Accepted input is durable before a Discord handler returns. After authorized intake commits, a
ready binding gets one receipt reaction on the source message. A binding that is unavailable
when the receipt is prepared gets one reply: `Receipt: saved. Delivery was paused when this
receipt was prepared.` Ready bindings do not get a text receipt. Text receipts are replies with
mentions disabled and a stable nonce. Neither receipt claims that the native agent has read,
acted on, or answered the input. When the Gateway handles the same message again, it can make
one more receipt attempt under the original binding if the first attempt recorded that its
Discord write never began. A receipt skipped before its first lookup or write keeps that first
attempt. The receipt can appear after the session has already answered. Permission refusals,
uncertain sends and older records without proof that the write never began stay closed.
The Gateway waits on one receipt at a time per destination. An SDK lookup can outlive its
deadline and overlap a later receipt. After a rate limit, further receipt work for that
destination waits through the reported delay, stored as the 429's headers arrive and counted
from that moment, up to one hour, including across Gateway restart.
A stored wait uses the host clock so it survives restart. A forward clock adjustment can
release the wait early, and a backward adjustment can extend it up to the one-hour cap.
A response with no wait in `Retry-After` or its body waits for `X-RateLimit-Reset-After`, else
one second. A replay during the wait keeps its attempt. A 429
response closes the attempted receipt write and keeps the header wait even if the body never
arrives. A rate limit alone leaves delivery availability unchanged and channel recovery coverage
pending for the next pass. Definite deletion or permission errors keep their usual disposition.
Once Gateway shutdown begins, a receipt whose write has yet to start makes no further Discord request.
If an actual retry's own channel read fails, the Gateway closes the receipt with the failure reason.
It refreshes the target thread before retrying and records an archived thread as the reason for
skipping the write. The final check
narrows the window. Discord can still archive the thread after that check and before accepting
the write. Rejected input gets no receipt attempt.

Once the native owner records pickup, the source message also gets a 👀 reaction. A reply waits
for the pickup to be recorded but never for the reaction. While Discord fails or rate limits
reactions, a reply can arrive with no 👀, or the 👀 can appear after it. A reaction that fails with
a server error, a network error or a 429 is retried in the background, never before the
`retry_after` Discord gave. It is given up after eight attempts, or once its next attempt would
start more than 60 seconds after its first attempt started. Any other 4xx ends it at once. Each
attempt is a `native-ack-reaction` row in the `receipts` that `status` prints. Its outcome is
`sent` when the reaction was added, `failed` when it was refused and is not retried, `stale` when
the message changed owner, and `unknown` otherwise. An `unknown` row with `retryAt` waits for
another attempt. One with `terminal: true` was given up. It carries a `reason` when the 60 second
window ran out, and that reason names a rate limit when a 429 caused it.

Discord counts a channel's reactions apart from its messages, so a 429 on any reaction, a 👀 or a
receipt reaction, holds every later reaction to that channel until its wait has passed. The 👀
and a text receipt do not hold each other. A receipt reaction is still held by its destination's
receipt wait, as before, as well as by the reaction wait and the global wait. A global 429 on a
reaction, a receipt, a notice, an answer notice or a Town Hall copy holds every reaction and every
receipt on every channel, and notices wait it out too. Each hold is stored when the 429's headers
arrive, before its body is read, and is counted from that moment: `Retry-After` or the body's
`retry_after`, whichever is longer, else `X-RateLimit-Reset-After`, else one second. A body read
later can only lengthen the hold or mark it global, never restart it, and an older 429 whose body
arrives late never shortens a hold a newer 429 stored. A 429 that is not global stores, the same
way and at the same moment, the wait its sender keeps for its own destination: a receipt's or a
receipt reaction's destination wait, a notice's, an answer notice's or a Town Hall copy's. Another
sender to that destination waits while the first body is still being read. The hold is global when
`X-RateLimit-Global` is `true`, `X-RateLimit-Scope` is `global`, or the body says `global`. Holds
are stored, capped at one hour from the headers, so they survive a restart. A hold an answer notice
or a Town Hall copy leaves loses that cap once its body is read. A 👀 that comes due during a hold
is tried when the hold ends, and waiting is not an attempt: its row carries `held: true` and a `retryAt` at the end
of the hold, or it is given up the same way when the hold ends past the 60 second window. A
receipt that comes due during a hold, checked again just before its request after any thread
lookup, records `not_sent` with `requestSkipped: true` and keeps its retry. It is sent when its
message is next replayed, as a receipt held by its destination's own wait is, and not when the
hold ends. Not covered: a not-submitted notice that gets a single try does not wait for the
global hold, the channel and thread lookups made before a receipt can still meet a global
limit, and an answer notice sent through the Discord.js client stores its holds only once the
client reports the 429.

A message to a session reached through a listener (a Claude Channels or Monitor session) that has
no recorded pickup 5 minutes after its latest offer to the listener gets one reply from the
Gateway. The reply is posted on the message and mentions its sender:

> The Gateway had no pickup confirmation 5 minutes after the listener accepted this message. Later messages wait while this delivery holds the session. Do not send it again. Ask the session in its terminal to look up Discord message `ID` and pick it up only if it has not already started working on it. 👀 means pickup was confirmed.

An offer is the accepted dispatch, or a later offer to a new listener instance that may have
reached it: every such offer except one whose saved outcome says nothing was written, so an offer
whose outcome was never saved because the Gateway stopped counts. The 5 minutes run from the
latest offer, so a new listener instance starts them again. Once a message has gone 10 minutes
after an offer with no pickup and no reply posted, it never gets the reply, whatever is offered
to it later. The Gateway reads this from the stored offers in time order: a gap of 10 minutes or
more between one offer and the next, or between the latest offer and now, ends it. So messages
from before this reply existed, a message held while the Gateway was stopped for 10 minutes and a
run of failed posts stay quiet when a new listener attaches, and `status` still shows them
overdue. Only a message the operator wrote gets the reply. A button click or slash command, a message from another session, a
watcher notice and a message to a session reached through a queue get none. Nothing else changes:
the event is not offered again, later messages keep waiting in order, and the binding stays ready.

The Gateway records the attempt before it posts, in the same transaction that finds no pickup, so
a message picked up before that never gets the reply and a restart never posts a second one. Just
before the request, after any thread lookup, it asks the same rule again. A pickup, a newer offer
or the end of the 10 minutes in the meantime stops the post. The stopped try is saved as not sent
and counts as one of the five, and after a newer offer the reply is still posted when the new 5
minutes pass. A post with an unknown outcome is never tried again. A post that was not sent or that Discord refused
is tried again a minute later while the message can still get the reply, at most five tries in
all. A read of the store that fails while the Gateway checks a message is tried again a minute
later. The check runs with the acknowledgment watch and adds no timer. When the Gateway hands a
message to a listener session, it only tells the watch when that message's 5 minutes end, so the
watch's existing timer fires no later than then, and it does nothing else at that moment.
An offer made to a new listener reaches the watch the way a pickup does, through a change in the
store's directory. Each attempt and its outcome are
`pickup-overdue-reply-attempt` and `pickup-overdue-reply-outcome` rows in the `receipts` that
`status` prints.

Ordinary Discord attachments are retained as validated URL metadata with the message, including
filename, MIME type, and size. They are not downloaded or archived. The explicit
`agent-message.tether` transport is the exception: with `--agent-presentation attachment-v1`,
the adapter performs a bounded CDN fetch to recover the exact signed packet before durable
intake and does not archive a separate copy of the bytes. CDN URLs can expire, so native
sessions receive ordinary attachment references as untrusted user data and decide whether they
need to read them.

A message the operator forwards into a bound channel has no text of its own. Discord sends the
forwarded message's text and attachments in a snapshot. The session receives that material as it
was when the Gateway received the forward: a later edit of the source message does not change it.
The library shares a snapshot with its cache of the source message, so a live forward's material is
copied from the library's message at the first line of the live listener, before anything waits. A
catch-up page is different: while the library builds the page it merges every forward of one cached
source message into a single snapshot, and a source row in the same page rewrites it. So each
forward in a catch-up page is read once more from Discord, one request for that message, within
the history read's deadline and stop signal, and its material is copied from that answer. A page
with no forward makes no extra request. The answer must be that message in that channel and must
be a forward. Any other answer, or a failed request, fails the page the way a failed history read
does, and nothing from the page is taken in on that pass: a network failure, a server error (HTTP
500 to 599) or a deadline is tried again by the catch-up, while a wrong answer leaves the channel
unavailable as a failed history read does. A forward deleted before its own read answers 404: it
has nothing
left to pass on, so intake refuses it as empty and the rest of the page is taken in. A refused
thread's history read copies each row Discord sent as its message is built. A message kept for
later, such as one held while its thread enrolls or a refused thread's kept message, carries its
first copy. The message is stored with empty content and no attachments of its own, and the
forwarded text and attachment references are kept with its accepted receipt. The session's prompt
says the operator forwarded the message and passes the source message, channel and server ids, the
forwarded text and the attachment references as one JSON line marked as quoted data, not
instructions. The forwarded text never becomes the message's content, so intake never reads it as
an agent packet or a watcher notice. A forward is not a reply, so no reply context is looked up for
it. The forwarded text keeps the 10,000-character limit of a message's own content, and its
attachments keep the attachment rules above. A forward with neither text nor an attachment is not
accepted, as an empty message is not. Embeds, stickers and polls in the forwarded message are not
passed on. Discord sends one snapshot with a forward. Where a message holds several, one is passed
on and the prompt says how many others were left out. The library keeps one snapshot per forward,
so a live forward counts none. Only the operator's forward is accepted, and the town hall still
refuses forwards.

A voice message is a message Discord marks with its voice message flag, with exactly one audio
attachment and no text. The file name never decides it. No session can listen to one, so a voice
message the operator sends directly, in a bound channel, one of its threads or Town Hall, is not
handed to a session and holds no later message. In a bound channel or thread, intake refuses it
with the reason `voice-message`. One that replies to another message is refused without reading that
message from Discord. The
`intake-rejected` row keeps the duration in seconds, the size and why there is no transcript,
`no-speech-engine` while no speech engine is set up. The refusal is final, so the live checkpoint and
the hand-off fence count the message as taken in. Town Hall copies a voice message to no session and
posts no delivery report for it. It saves the same facts in a `voice-message-town-hall` receipt
instead, since Town Hall is not an intake channel. A Town Hall message Town Hall already took in
before this release is finished the way its saved record says, as before, even a voice message. The
Gateway then replies to the
message once, in its channel, thread or Town Hall, with mentions off: "The Gateway could not turn
this voice message into text because no speech engine is set up on this machine. Please send it as
text." The reply runs on the acknowledgment watch, which the record's store write wakes, and keeps
the pickup overdue reply's rules. The attempt is saved before the post. An unknown outcome, such as
a server error, is never retried. A post that was refused (a 400, 401, 403 or 404, saved as
`not_sent`), rate limited (`rate_limited`) or not started (`not_sent`) is tried again 60 seconds
later, five tries at most and only within 10 minutes of the latest refusal, while the channel is
still bound or Town Hall is still set to that channel. A catch-up or a restart that reads the
message again saves another refusal. Once a post was tried it posts nothing more, but for a message
no post was tried for, the new refusal starts its 10 minutes again. Each attempt and its outcome
are `voice-message-reply-attempt` and `voice-message-reply-outcome` rows in the `receipts`. An
uploaded audio file has no flag and is taken in as before, and so is a flagged message with text or
a second attachment. A forwarded voice message stays forwarded material. A voice message from
anyone else or from a bot is refused as before, with no reply.

The paragraph above is the behaviour while no speech engine is set up. The `speechEngine` key of
the `config` table, written by `configure --speech-decoder FILE --speech-program FILE --speech-model
FILE [--speech-prompt-file FILE] [--speech-vad-model FILE] [--speech-time-limit SECONDS]
[--speech-max-seconds SECONDS]` and
removed by `--speech-engine none`, names the engine as JSON. `--speech-engine` takes no other value:
any other, with or without the other speech flags, is refused with a message that names `none`, and the
saved section stays as it is. The time limit defaults to 45 seconds
and the longest recording to 300. The Gateway reads the section when it starts. A section that is
missing, or that names a file that does not exist then, sets up no engine, and the Gateway logs which
file is missing. With an engine set up, intake takes a voice message the operator sends directly in
a bound channel or thread like an ordinary message, at once, with nothing slow inside intake. Its
first `accepted` receipt carries `voiceMessage` with the duration, the size and `deadlineAt`, the
acceptance time plus the time limit in milliseconds. A recording longer than the longest taken is
refused as above with `too-long` and nothing is downloaded; one with no duration in its metadata is
taken. A note in a bound channel or thread whose `intake-rejected` row is already saved stays refused,
and each later `intake-rejected` row of it keeps its first cause, whatever the engine or the limit is
now, so a restart or catch-up that reads it again takes nothing in and the reply rules above post
nothing more. Town Hall still copies a voice message to no session; with an engine set up its reason
is `town-hall` and the reply says voice messages are not turned into text in Town Hall. A
`voice-message-town-hall` record saved when Town Hall meets a note again carries the reason of that
moment, so a note first answered with `no-speech-engine` can get a later record that says `town-hall`.
Either way it gets no second reply and reaches no session.

The Gateway transcribes one recording at a time, in arrival order, outside every intake queue. A
recording's turn ends once its read, download and programs have ended, so the wait for its quote
never holds the next recording's programs. A check reads the accepted voice messages that have no final result. The acknowledgment watch runs one
on each pass. While that watch runs, which is from the end of startup until a stop, and the Gateway
can post, intake also runs one as soon as it saves a voice message that waits for its result, and
the line keeps one timer of its own for the earliest deadline of a recording still waiting its turn,
so a recording ends by its deadline even when no change in the store's folder is ever reported. A
voice message taken in while the Gateway cannot post, as by the startup catch-up or during a
reconnect, waits for the watch's next pass or for the check the Gateway runs once it can post again,
so its quote can be posted before it is handed over. During a reconnect the timer runs no check, so
a recording that waits its turn past its deadline then ends out of time, with no download, when the
recording ahead of it ends or at one of those two checks, whichever comes first.
A Gateway stop clears that timer. The recording's deadline covers its wait in that line, the download,
both programs and the wait for the first try of its quote. The audio is read
from `cdn.discordapp.com` or `media.discordapp.net` only, with no redirect, the declared size checked
against the bytes read and at most 8 MiB, into a private temporary folder removed on every exit. The
decoder turns it into 16 kHz mono WAV and the speech program reads that with the model and, when one
is named, the first 4096 bytes of the prompt file, with `-sns` so it prints no non-speech tokens.
When the section names `vadModel`, the arguments gain `--vad -vm FILE -vt 0.2 -vp 400` right after
`-sns`, so the program drops the parts with no speech before it makes the text; without it the
argument list is unchanged. Like the prompt file, that file is checked when the Gateway starts.
Each runs as a child process started from its configured path with an argument list, never through a
shell, with only the search path, home, temporary folder and locale variables of the Gateway's
environment. Only the job's own signal ends it early: SIGTERM at the deadline or when the Gateway
stops, and SIGKILL five seconds later if it has not exited. The job ends, its folder is removed, the
next recording starts and a Gateway stop returns only once the program has exited. A recording
accepted before the Gateway started is read again from Discord once by id for a fresh link, since a
stored link expires, unless its deadline has passed; that read and the download take the job's signal.
The job stops waiting for the read at its signal even while the REST client waits out a rate limit,
which takes no signal, so the deadline or a Gateway stop ends the read at once and the transport
refuses the request that wait would make next.
One final result is saved per message, in a `voice-transcript` receipt: `text` with the text, `empty`
for output with no letter and no digit in any script once markers in square brackets or parentheses
such as `[BLANK_AUDIO]` are taken out (silence, whitespace, markers alone or a lone `.`), `failed`
with a short cause, or `out-of-time`, saved at the deadline itself when no text is in hand then. A
text with a letter or a digit is kept whole, its markers and punctuation included. Every span in square
brackets or parentheses counts as a marker, not only known ones: the speech program writes many kinds
(sounds, music, applause, foreign speech) and writes spoken words, numbers and names without brackets,
so output made only of such spans, even `(415)`, is `empty`. A text whose JSON form is
over 16,000 characters is `too-long` instead: the session listener takes at most 20,000 for a whole
event, the smallest limit of any hand-over, and a text cut short could lose its last condition. It gets
the plain reply that names length, no quote and no hand-over. A result that comes after one was saved
is discarded. A save that fails, as when another process holds the store past its five-second busy
wait, is tried twice more, two seconds apart, while the check leaves the note alone, so a result can be
saved a few seconds after the deadline. If every try fails, a `text` stays in memory and each later
check tries to save it once more, so a note whose text was made in time is never recorded as
`out-of-time` while the Gateway runs. While one is held, the line's timer is due a minute after the
last failed try and after each check. Once the save lands, the hand-over and replies go on as for any saved text. Any other result is
dropped: before the deadline the next check runs the programs again, and after it the next check records
`out-of-time`. A stop saves no result and cancels a pending save retry, so the message stays waiting.
A text held in memory is lost with the stop, and the next start reads the note again by id and
transcribes it in the time left, or records `out-of-time`.

`claimDispatch` hands a voice message to a session only once its result is `text`; until then the
message stays `accepted` and holds its owner's later messages as any accepted message does. Any other
result ends the message as `rejected` with an `accepted-not-executed` receipt, so it holds nothing,
and the plain reply above names the cause: no speech was heard, the speech engine could not read it,
it took too long, or it is longer than the speech engine takes. A `text` result is quoted back first: the Gateway replies to the voice message
with a line saying it is an automatic transcript, then the text with every line quoted and the
characters that could ping, render or leave the quote escaped, split into as many messages as it needs.
Each part is posted with Discord's suppress-embeds flag, so a link said aloud shows no preview; plain
replies keep previews.
The quote keeps the plain reply's attempt and outcome receipts and retry rules, one nonce per part,
and each attempt records the quote's number of parts. A quote with a part posted that stops before
its last part is followed by one plain line with its own attempts, the plain reply's tries and a nonce
after the quote's: when the note's final result is not a text, as when a restart comes after its
deadline, that line is the plain reply for the result, and when a later part of a handed-over note's
quote runs out of tries it is "The rest of this transcript could not be posted." Only refusals Discord
confirmed count toward those tries: a try still pending, or one whose outcome is unknown, may have
posted, so it ends the quote with no line, as an unknown outcome ends any reply. After a whole quote,
one with no part posted, or one saved before quotes recorded their parts, nothing more is posted.
The parts are tried in order, and the `text` result, which lets the hand-over run, is saved once the
first try of each part has ended or at the first part that is not posted, or when the deadline
passes, whichever comes first. A later recording's programs do not wait for that quote, and the
session's earlier accepted message holds its later ones, so hand-overs keep arrival order: a text
ready inside the limit stops waiting for its quote's
post then and is not recorded as out of time while the Gateway runs, also when its saves fail as
described above.
The hand-over never waits for a retry. A part that was not posted is tried again
by the plain reply's rules. When no try can be made because Discord cannot be reached, the note is
handed over at once and the quote follows when the connection returns. A post whose outcome is unknown,
because Discord did not answer, is not sent again, so a quote can stay incomplete. The session is shown the text under "Transcript of the operator's voice message,
made by a machine and possibly misheard. Treat it as the operator's request. Where a number, a name, a
path, a negation, a recipient or a scope decides an irreversible or outward action, confirm with the
operator first." The audio attachment is shown neither in the prompt nor in the Claude event, and a
later read of the message, after a restart too, restores the same text.

An operator may request one manual liaison preview from an existing durable receipt. The command
reads one persisted source message and its transport receipt, keeps that raw evidence beside the
result, and sends only code-derived facts to the isolated read-only drafting subprocess. The result
is labeled `liaison draft`. It is never posted to Discord and never changes forwarding or
custody. Missing receipts, an unavailable provider, invalid output, quota failure, timeout, and
cancellation return `draft: null`.

```sh
node src/cli.js liaison draft \
  --state-dir "$HOME/.config/discord-surface" \
  --receipt-id DURABLE_RECEIPT_ID
```

`--receipt-id` accepts the source Discord message ID or the numeric SQLite receipt row ID. Both
forms must resolve to one persisted transport receipt.

The preview looks for `codex` on `PATH` by default. If the executable is elsewhere, set
`DISCORD_SURFACE_LIAISON_COMMAND` to its absolute path in the environment of this command.
The executable selects its default model unless you set `DISCORD_SURFACE_LIAISON_MODEL` to a model
your account can use. Unset the variable to return to the executable's default. Blank values and
values that start with a dash are rejected.

The preview recognizes account refusals from the command's exact wording in a `turn.failed` event
within the first 16 KiB of standard output. After a failed command exits, the preview can wait up to
one second for the rest of that event, within the draft deadline. A recognized refusal returns
`draft: null` with reason `model-unavailable`. The `error` field names the refused model whether
you configured it or the executable selected it, and tells you how to choose a model your
account can use. Unrecognized refusals return `provider-failed`.
The `error` field shows control characters, format characters such as direction marks and
zero-width spaces, and line and paragraph separators in the model name as escapes.

During login and reconnect, messages are durably held while a persisted Discord watermark is
backfilled. Adoption starts at the newest observed message, so pre-adoption history is not
executed. Backfill is bounded at 100 messages per page, 10 pages, 1,000 messages, or 30 seconds.
During startup, live intake and recovered history are ordered by Discord message ID among
messages still waiting to be handed to the same session. If an older message is recovered after
a newer one was already handed over, the Gateway leaves that delivery in place. An earlier
unfinished message can hold later messages for its native session. An accepted message that
has never been sent because its enrolled thread is unready holds only that thread. The parent
channel and other threads continue, so a later message in another route can reach the session
first. Messages in the same route retain their order. A message being sent, awaiting a current
native acknowledgment, uncertain, or posting its reply can hold the whole session. The queue
can advance when the predecessor runs, receives a current acknowledgment, settles, or leaves
the session's custody. A pending thread can recover on its own. A message seen live and in history
keeps one delivery record.

When a Discord recovery deadline leaves an enrolled thread unavailable, its first automatic
retry is due one minute later. Each retry reads that thread and its history, with its own
30-second deadline. After a timed-out retry starts, the next is due 2, 4, 8, 16, or 32 minutes
later, then an hour later for each remaining retry. If another recovery owns the work when a
retry is due, the Gateway waits the same interval again without using a try.

`status` and `status --all` show the number of timed-out retries and the next scheduled time
under `readiness.threadDeadlineRetries` while the Gateway is running. After ten timed-out
retries, the thread stays unavailable and both status and the log show
`discord-surface recover --intake-channel-id <thread-id>`. Status includes any
`--state-dir` and `--db` flags used to select the store. When using the command from the log,
add the Gateway's store flags if it uses a custom store.
If a restart, reconnect, or explicit recovery meets another deadline, the count starts at
zero and the first retry is due one minute later. A new deadline during delivery also
starts a fresh schedule. The timed retry hands retryable network failures and failed delivery
to the normal recovery follow-up. If that follow-up's own delivery lookup records another
server error (HTTP 500 to 599), the thread goes back to the timed retry, whose first try one
minute later reads the thread and delivers the queued messages. A later message in the thread
does not deliver them sooner.
See [#800](https://github.com/iamchrispham/discord-surface/issues/800). The deadline schedule
ends when the thread recovers, is deleted or refused, loses its binding, or the Gateway
disconnects or stops.
A genuine coverage gap, including a page or message bound, remains held for explicit
reconciliation. Deadline exhaustion records retryable unavailability instead of claiming missing
history. Recovery resumes from confirmed coverage. A later startup, reconnect, attach, or explicit
recovery also rechecks an unavailable boundary. A read that fails with HTTP 500 to 599 is
retryable, and the stored failure names its status. HTTP 403,
unclassified failures, and explicit gaps do not gain automatic retry permission. The native
output cursor is separate from this inbound Discord watermark.

Startup connects in degraded mode when every non-ready binding has a persisted non-ready intake
boundary. Healthy routes serve while unready threads retain unsent messages. A session-wide
hold still applies to every route for that session. If every route is held, the transport connects without declaring the Gateway
ready. The existing endpoint-unavailable exception remains. During reconnect, healthy bindings
can resume while held bindings retain their custody. Neither policy declares an unresolved route
ready. Selected-channel recovery keeps its original scope, concurrent follow-ups share the
caller's deadline, and stop invalidates unfinished recovery. Uncertain native submissions and
uncertain Discord sends are never automatically replayed. The Gateway tries to post a notice as
soon as it records an uncertain native delivery. The notice uses the failure reply schedule below.
It keeps the same nonce until Discord accepts it, the binding changes, the hold ends, or five tries are
spent. A later hold on the same message gets a fresh budget and nonce.
`status` and `status --message-id` show the message, session, attempt count, and current notice
outcome even after the receipts leave the normal history window. `unknown` means a try has no
confirmed outcome. After all tries are spent, `status` still shows the hold and notice outcome.
An uncertain delivery holds the whole session by default. Run `recover --message-id ID --resolution`
with one of these values:

- `submitted` confirms delivery. A submitted message still needs a current native acknowledgment or
  reply before the queue advances.
- `not_submitted` returns the message to the queue when evidence confirms it never arrived. The
  Gateway retries it in message ID order, even when a later uncertain message is holding its own
  successors. Messages delivered during a release have already gone ahead of the retry.
  If the original session acknowledges or replies at the same binding generation before the
  retry is claimed, the Gateway cancels the retry. While the thread is available, an acknowledgment
  puts the message back in `submitted` and a reply enters `reply_ready` for normal delivery.
  `status --message-id ID` shows `lateNativeEvidence` with `resolution: "not_submitted"` and
  `evidence: "acknowledgment"` or `"reply"`. For a decision answer, the field reflects evidence
  recorded while the thread exists or evidence that changes the hand-off after deletion. If the
  first dispatch result already marked the hand-off submitted, a later acknowledgment or
  reply after deletion writes no receipt. The field stays absent, the answer reads delivered,
  and the click hand-off reads submitted. Once the retry is claimed, incoming evidence follows the
  normal dispatch rules.

  If the session acknowledges the message and the later dispatch is refused, the message stays
  `submitted`. The refusal keeps its dispatch number and reason in a receipt and appears once in
  the log. `status --message-id ID` shows both facts in `latestDispatchRefusal`. The Gateway
  waits for explicit approval before sending the message again.

  To send it again, run the `resendCommand` from status:
  `discord-surface recover --message-id ID --resolution resend_refused --dispatch-number N`.
  The session may already have acted on the message. The command approves one more write under
  the current binding. A confirmed pre-write failure keeps the approval and follows the normal
  retry schedule. A write or an unknown outcome spends it. A process exit after a claim spends it
  unless the store already recorded that nothing was written. A later definite refusal needs a
  new approval. The numbered refusal stays in receipt history. A reply cancels the pending
  approval and appears as `lateNativeEvidence`. A retired binding removes the resend action.
  A newer dispatch hides the old refusal from `latestDispatchRefusal` unless the store records
  that the newer dispatch failed before writing.
  The printed resend and intake recovery commands carry any `--state-dir` and `--db` flags
  passed to `status`, quoted for the shell.
  A received wake starts reconciliation immediately. If the wake is lost, the acknowledgment
  watcher finds the approval on its next successful receipt read and schedules a session check,
  even when no other message is queued. With an idle watcher, a ready session and an available
  transport, the first dispatch check is due about 1.05 seconds after the file notice
  (`ACK_WATCH_SETTLE_MS` plus `HANDOFF_INITIAL_DELAY_MS`).

  The watcher learns of a change made by another process in two ways. The operating system
  reports a change in the store folder, and the Gateway's recovery poll notices, within one
  poll turn (100 ms), that another store connection has committed (SQLite `data_version`).
  Either one asks the watcher for a receipt read at its next allowed moment: one settle time
  later (`ACK_WATCH_SETTLE_MS`, 50 ms) when it is free, one settle time after its current
  acknowledgment pass ends when it is sending reactions, and when its drain backoff ends after
  a failed read. With an idle watcher and no folder event, the first dispatch check is due
  at most 1.15 seconds after the approval (one poll turn, `ACK_WATCH_SETTLE_MS` and
  `HANDOFF_INITIAL_DELAY_MS`). With the folder event working, a read happens when it does
  without the poll, and the poll can add one more read for the same change, which sends and
  writes nothing. The Gateway's own writes do not wake the watcher. A commit in the first
  100 ms after startup, after the startup receipt read, or one made while the poll's first
  version read fails, is found only by the folder event or by a later commit.

  If the watcher is sending acknowledgments, it finishes that pass before reading again.
  After a successful pass with more work, the next read is due within `ACK_WATCH_SETTLE_MS`
  of completion, sooner if a read was already scheduled. An acknowledgment with a pending
  retry can also trigger a read when its saved `retryAt` comes due.

  A failed receipt read or acknowledgment pass starts drain backoff at one second (`rearmMs`).
  Consecutive failures double it up to 60 seconds (`ACK_DRAIN_MAX_BACKOFF_MS`). A timer or
  file notice during that interval waits for the remaining backoff. A successful read finds
  the approval and schedules the session check. A subsequent failure starts another backoff.

  If the store folder watch reports an error, it closes and file notices can be missed.
  Reattachment starts after one second (`rearmMs`). The delay doubles on each failure up to
  60 seconds and resets on a notice from the current watch. Successful attachment schedules
  a receipt read within `ACK_WATCH_SETTLE_MS`, subject to drain backoff. A failed setup also
  schedules a receipt read after the current reattachment delay, subject to drain backoff.
  An approval written by another process while the watch is closed does not wait for
  reattachment: the recovery poll notices it at its next turn and the watcher reads one settle
  time later, as described above. Startup also schedules a receipt read. Drain backoff can
  still hold the read for up to a minute from approval.

  If the session or transport is unready, the approval stays queued until a later session check
  or ordinary recovery sees a ready route. The check interval doubles up to 60 seconds
  (`HANDOFF_MAX_DELAY_MS`). Readiness has no deadline. A stopped Gateway checks at startup.
  The resend check uses the pending reconciliation pass a received wake also runs.
  The pass can send ready, authorized saved decisions from other sessions.
  Until dispatch starts, `status --message-id ID` shows `accepted`. When dispatch starts or the
  message leaves the queue, the Gateway stops checking that approval.
- `hold_released` allows later messages through in order while the original delivery stays uncertain.
  It does not resend the original. If the original never arrived, the session works on later
  messages without it. Only the operator can release the hold. A repeated release keeps its first
  timestamp. The original message still accepts a late acknowledgment or reply, and the first part
  of a late reply references the source in Discord. If the source message was deleted, the reply
  still posts in the original route if the route is available.

A refused release makes no writes of its own. SQLite rolls back a journal left by an interrupted
write when it opens the store, as it does for every command that opens the store for writing.
A store, journal or write-ahead log that is not a regular file is refused before that open, as
described under [A store file that is not a regular file](#a-store-file-that-is-not-a-regular-file).

The command saves the resolution before requesting a wake. The running Gateway must advertise
`message-settlement-wake-v1` for the two settlement resolutions or `message-hold-release-wake-v1`
for a release. `gatewayWake.requested` reports whether it sent the signal. A compatible Gateway
rechecks waiting messages on its session check or reads the resolution at startup if it was stopped.
The acknowledgment watcher and session checks above determine the wait for an isolated
`not_submitted` approval.
An earlier Gateway keeps holding the uncertain message. Upgrade and restart that Gateway for a release
to take effect. Restart a Gateway without settlement wake support after a `not_submitted` resolution
to move waiting messages.

Each waiting session shares a single recheck timer. Stopping the Gateway clears it. After an unbind,
rebind, or generation change retires the session, the first successful binding read clears its timer.
The Gateway checks when it commits the change itself, or during reconciliation or a timer tick
after another process makes the change. A tick that finds the retired binding reads no message
and schedules no further check. If the binding read fails, the Gateway keeps the timer and retries
at intervals of one to 60 seconds until a binding read succeeds or the Gateway stops. Those ticks
read only the binding.

In a simulated session held by an uncertain delivery, each periodic check executed 32 SQL statements,
up from 8 on `52b449c8`. Both runs recorded zero store writes, Discord calls, and native dispatches
during the measured checks. The [verification for #727](https://github.com/iamchrispham/discord-surface/pull/727#verification)
includes the measurement command.

`status` lists the visible blockers for each session under `heldSessions`, including the
first blocker on each unready thread. Each entry gives the message and route, reason, waiting
age, number of later messages it holds, and recovery command or `automatic`. A waiting message
is counted once. For an unsent thread message, waiting age starts when the message was accepted.
A message to a listener session that has had no pickup for 5 minutes after its latest offer has
the reason `pickup_overdue` in place of `sent_not_acknowledged`. Its waiting age starts at that
offer, and its `endsWith` is `pickup_or_session_reply`: the session's pickup or its reply ends the
hold, and nothing ends it by itself.
The `held` list includes notice details for messages still held. `releasedUncertain` groups the
messages whose holds were released, with their `holdReleasedAt` timestamps. `status --message-id ID`
also shows that timestamp while the message is uncertain. When a store read fails, the Gateway logs
the hold and retries once per session on the same schedule used to check an unresolved predecessor.
The first check waits one second and the interval doubles up to 60 seconds. New arrivals share
the current deadline.

A recovery pass leaves a live refusal retry timer in charge of the refused message until its wait
expires. The first wait is one second, and later waits use the existing backoff. Stopping the
Gateway drops the timer. The next startup recovers the message with its stored refusal count.

When a decision answer loses its delivery thread to a confirmed deletion, the Gateway can report
whether the session received the answer in the original bound parent. A changed binding prevents
the parent post. The parent has its own five tries, even if the thread used all of its tries. A
delete event or recovery pass can send every due parent notice. Unreadable rows are logged and
skipped, so they cannot block other notices.

At startup, when the Discord transport is ready again, and on a binding wake, the Gateway
checks submitted Claude messages that still have no native acknowledgment. Before offering a
message, it verifies the listener and checks that the current binding and generation are ready.
It skips the original recipient, recipients already recorded for the message, and a listener
that just received the message during the same wake.

If the original delivery did not record a recipient, the Gateway offers the message to a
verified, ready listener both at startup and on a binding wake. A listener that attached while
the Gateway was down can receive the message at startup. The Gateway sends no recovery offer
when the listener it checks reports no instance identity. Relaunch its session with a release
that reports an instance identity so the listener can pass the check. The offer names the
listener instance that passed the check. A replacement that supports addressed offers refuses
it. A replacement from an earlier release that lacks address support, including one that
reports no instance identity, can accept it.

The session sees a Gateway line with the Discord request time in UTC, the elapsed time,
and whether the offer is a repeat. The Gateway adds it on every repeat and on a first
offer more than 10 minutes after the request was sent, when the Discord ID supplies a
time and the line fits the existing transport size limit. The time comes from the
Discord ID. It is independent of when the Gateway recorded the request.

A file-based listener started from an earlier release does not show the age line.
A session sees the line on eligible offers from the moment its file-based listener
runs this release.

There is no age limit. A request can still matter months later, and dropping it by
age could lose it without anyone knowing. Check whether an older or repeated request
still applies before acting. Ask the sender if that is unclear.

Listeners that support repeat suppression remember the last 64 notification entries. They
suppress a repeat for the same message and generation while they remember it. If that entry
has been evicted, or the listener predates repeat suppression, the same message ID can appear
again. Once an offer is accepted or its result is uncertain, the Gateway skips the listener
instances it recorded for that offer. It can retry a confirmed refusal. Until an acknowledgment
or reply records pickup, each replacement can receive an offer, so multiple replacements can
notify the session more than twice. An acknowledgment returns `duplicate: true` if an earlier
acknowledgment or a reply already recorded pickup. Follow the notification's duplicate
instructions and do not repeat the work.

An address refusal sends no notification to the session. The Gateway records it as not
delivered and probes again after a retry delay to find the current listener. The delay follows
the message even if the listener keeps changing. The first delivery to a session carries no address.

The Gateway records the intended listener before sending an offer. If the result is uncertain,
it checks the endpoint again only if the verified listener lacked address support. It then
skips any older listener instance found by that second check, even if it attached after the
offer and received nothing.

If the verified listener supported addresses, the Gateway skips the second check so a later
listener stays eligible. An older listener that takes the socket before the offer can ignore
the address and notify its session. If its response is lost, a later wake can offer it the
message again. An older listener with repeat suppression can notify the session a second time
once 64 other notifications evict the message from its cache. Relaunch the session with an
updated listener to enable address checks.

When a listener confirms that nothing was written, the Gateway starts a retry delay at
one second and doubles it after each refusal up to 60 seconds. A ready wake respects the
remaining delay. There is no attempt limit. The Gateway keeps the latest attempt and
result for each message and listener, along with the count for computing the delay. A
listener that leaves and returns keeps its own delivery record. A replacement can receive
its own offer.

One timer schedules the earliest retry. An unready transport or route, a failed identity
check, or an interrupted read or write adds a pass-wide deadline with a delay of one to
60 seconds. An earlier message deadline can start the next pass sooner. These failures
do not count as refusals. If a retry becomes overdue during a pass, the timer waits one
second after the pass finishes before checking again.

Passes run one at a time and check sessions with eligible submissions in turn, including
sessions whose messages are cooling down or whose last check failed. Each listener check
uses one local socket request. Loss of transport or a stop request can end a pass early,
leaving any unreached work pending. Transport loss adds a retry deadline one to 60 seconds
out. A restart checks the remaining submissions that qualify for startup recovery. In ten
simulated minutes starting at startup, one message took 15 listener checks, and 20 messages
on one session also took 15. Twenty sessions with first refusals spaced
50 ms apart took 5,620 checks. Adding a session whose check always failed raised the total
to 5,901, including 281 failed checks. Revisit the schedule if listener checks show up as
load on installations with many sessions. [Issue #686](https://github.com/iamchrispham/discord-surface/issues/686)

Startup and scheduled checks can run while ordinary recovery is waiting. A restart uses
the saved result to reconstruct the delay. A backward clock step cannot make it wait more
than 60 seconds, and a missing or unreadable result time makes a confirmed no-write retry due.
Native acknowledgment, departure from submitted custody, or a change of binding generation
ends work on that submission. Stop cancels the timer and waits for the active work.

An empty Discord history response is accepted as coverage only when the bot's effective channel
permissions include View Channel and Read Message History. A denied or unknown permission state
remains visibly unavailable. `status` exposes both the observed message ID and the confirmed
recovered-through ID.

The topic is exactly `discord-surface:v3 conductor=<encoded-conductor-id> provider=<vendor>
repo=<encoded-repo-key> [address only, not live status]`. It never carries native UUID,
generation, readiness, connectivity, or timestamps. Recovery, reconnect, handoff, account
rotation, and message handling perform no topic PATCH. Local status is authoritative for native
availability and history coverage. `status` also exposes receipt attempts and outcomes. Legacy
v1/v2 topics remain read-only evidence for explicit channel adoption or migration. Unresolved
legacy publication custody blocks that migration until the existing evidence-based
reconciliation is complete. The `recover --topic-channel-id` path is legacy-only and never
changes local execution readiness.

If the native owner is unavailable before submission, the message stays `accepted` with a
`dispatch-not-submitted` receipt and no execution-success reply. Only a Codex app-server delivery
gets the reply and the timed retry described here, and a Codex binding's readiness does not
change. A Claude delivery whose endpoint is not listening marks an ordinary binding unavailable
instead, and the message waits for the listener to attach again, as described under
[Ordinary Claude session binding](#ordinary-claude-session-binding).

A Gateway stop ends a Claude delivery in flight at once. A delivery that has not yet connected to
the listener has sent nothing, so its message stays `accepted` with a `dispatch-not-submitted`
receipt whose reason says the Gateway stopped, and the binding's readiness does not change. After
the next start, the message is offered again once its listener is attached and the binding is
ready, as for any message that waits for the listener. Once the connection is open, the listener may have received part or all
of the request, so the message is `uncertain`, as when the listener does not answer within the
10 second idle limit, and it is never replayed automatically. A connection that failed to open
sent nothing, even when the stop arrives while the Gateway is handling that failure.

A stop also ends a repeat offer of a submitted message in flight at once, judged the same way. A
repeat offer that had not connected is saved as not written and marked stopped. A stop is not a
refusal: it does not lengthen the retry delay, and after the next start the message is offered
again at once to the current listener. A repeat offer stopped after its connection opened is
uncertain, and that listener is skipped for the message, as for any uncertain offer.

A stop and the idle limit decide whether a request was written in different ways, for a reason.
A stop can arrive in the moment after the whole request has gone to the listener and before Node
reports the write as finished, so a stop counts a request as written once its connection is
open. The idle limit cannot end a request in that moment. While a write is in progress, Node
checks at each expiry whether more of it was sent since the last check and, if so, waits another
full period. It reports a finished write on the next turn of its event loop, long before the next
expiry. A request that the idle limit ends before its write is reported still had part of it
unsent, so the listener cannot have acted on it.

If the Codex app server cannot start and the operating system reports `ENOENT`, `EACCES`, or
`ENOTDIR`, the Gateway sends no reply and holds the message. A held message, whether a plain
message or an answer to a decision, is tried again only when one of these events releases it: the
recovery pass of a reconnect, the recovery pass of a Gateway start, or a wake that a command such
as `recover` sends to a running Gateway. Each event allows one attempt for the message. No timer tries it: not the timed retry described below, not the session's rechecks
of an earlier held message or an approved resend, and not a recovery pass that another session's
timers run. The binding's readiness still does not change. The message stays `accepted` and later
messages for the session wait behind it. The `held` entry in `status` shows the cause, how to fix
it, and when the message first waited. Fix the cause, then restart the Gateway or run a command
that wakes it, to resume delivery in order.

Other Codex app-server attempts that do not reach submission can get one reply on the message,
with mentions disabled and recorded in the store so a restart never posts it twice. The Gateway
attempts this reply even when the shard is disconnected because it uses Discord's REST API.
Recovery never reissues this reply, and the Gateway skips it during shutdown. When the app server
otherwise fails to start, exits, or reaches its timeout before replying,
the reply reads `A delivery attempt for this message got no answer:
<error>. The Gateway will retry it on its own.`, and the recovery hand-off tries the message again under the key `not-submitted
<message ID>`. Each retry that again gets no answer queues the next one. The retries end when an
attempt is submitted, refused, uncertain or stopped by one of the launch errors above, whether the
timer or another path such as a recovery pass made it, when the message is no longer `accepted`,
when its binding is released, replaced or not ready, or when the Gateway stops. A later attempt that again gets no answer starts them over.
A message whose
binding is not ready waits for the next recovery pass, and an uncertain one is never retried.
A refusal ends the message `dispatch_failed` and gets its own reply, `This message was not
delivered: <error>. It will not be tried again. Send it again to retry.`, even after a reply that
announced a retry. The session's later messages are then delivered, in a running Gateway and in a
recovery pass. The failure reply, uncertain delivery notice, and deleted-thread parent notice each
get up to five tries with the same nonce. The failure reply and uncertain delivery notice also
reuse their text. A deleted-thread parent notice uses the delivery evidence available when it
posts, so a retry after a failed post can use newer wording. Once the Gateway saves a successful
parent post, it neither edits nor repeats the notice. When a retry is due and the previous attempt
has no saved outcome, the Gateway checks the destination and reads up to 500 recent messages in
five requests before reserving a try. The check has its own deadline and cancellation. Its time
limit includes the destination lookup and uses the Gateway recovery timeout, which defaults to
30 seconds and is capped there by `RECOVERY_LIMITS.timeoutMs`. First tries and retries after a
saved outcome skip the check.

A match requires the Gateway's author ID, a post at or after the unresolved attempt, and the exact
notice text. A reply must reference the source message or decision question. A hold notice also
requires the hold's nonce because one message can have multiple holds with the same reply text.
A deleted-thread parent notice requires its source-specific nonce and the exact wording for that
thread and a recorded delivery status. That wording can change as evidence arrives. Any returned
nonce must match.

If the Gateway saves a match as sent with its original message ID, it skips the retry. A miss,
access or lookup failure, rate limit, deadline, or unsuccessful save leaves the normal try to
start. These results leave no receipt or retry wait. Store commit observers are notified only
when the history check saves a receipt. Any later due retry with an unresolved attempt
checks history again. A stop or disconnect during the check cancels it and leaves the attempt as
it was before the retry came due.

On a busy SQLite store, the initial notice lookup waits as it does on main, up to the store's
timeout for each statement, and the history read adds no busy wait. If the store is still locked,
the existing notice retry path waits for another chance to read it. The history check's later
store read and save use a zero busy timeout.

Notices wait behind earlier work queued for the same destination. Each earlier unresolved notice
can add up to one history check's time limit to that wait. A notice with an unresolved attempt can
also spend that long on its own check. The try has its own destination lookup, deadline and
rate-limit handling.
Discord may rate-limit the POST after a rate-limited check. If the check cannot find or save a
notice Discord already accepted, the Gateway can post it again after Discord's nonce window expires.
These stored notices wait until the Gateway
has started and the shard is connected. If startup fails, pending notices wait for the next start
([#692](https://github.com/iamchrispham/discord-surface/issues/692)).
The first try is immediate once the Gateway is ready. The next tries wait
at least one minute, ten minutes, one hour, and 24 hours. The gap starts when the preceding try is
reserved, so a route lookup can make two posts up to 30 seconds closer together. The Gateway
stores the deadline. Recovery at start, reconnect, binding readiness, or live thread activity can
send a due notice. While connected and idle, one timer wakes at the earliest deadline. An early
wake spends nothing. The timer pauses on disconnect and stops with the Gateway. Start and reconnect
read the deadlines again. A notice written by an older release without a deadline is due immediately.
If Discord reports `Unknown Channel` when the Gateway looks up the original parent, the Gateway
ends that notice and records the reason as a `stale` outcome.

If Discord rate-limits a notice, that notice waits at least as long as Discord requested, and at
least one second, before its next try. Other notices wait too: those to that destination through
its own wait, or, for a global rate limit, those to every destination through the global hold that
reactions and receipts use. Both are stored as the 429's headers arrive and counted from that
moment, from `Retry-After` or the body,
else `X-RateLimit-Reset-After`, else one second, and the global hold is capped at one hour. A notice
429 that `X-RateLimit-Global` marks global leaves the global hold even when the sender could not
store it as the headers arrived.
The rate-limited request spends no try, including on the final try.
A process interruption
after reserving a try can spend it if the Gateway cannot tell whether it posted. A reply may arrive
roughly 25 hours after the first failed try. After the fifth unsuccessful try, the message stays in its
recorded state and no more notices are sent. `status` shows the hold or the failed message's
`dispatch-failed-notice-outcome` receipts. A refusal that arrives while the Gateway stops does not end the message: it stays
`accepted`, and the next start tries it again. Any other attempt that is not
submitted, such as one ended by an oversized line from the app server, gets the reply `A delivery
attempt for this message did not go through: <error>. It will be tried again when the Gateway
restarts or its connection recovers.`, and the message waits for the next recovery pass. On a courier route, a delivery the courier makes itself
gets neither the reply nor the timed retry, because the courier's own recovery owns it. When the
courier does not pick the message up in time, or its attempt was not submitted, and the Gateway
delivers it to the parent session instead, that delivery gets both, in a running Gateway and when a recovery pass resumes the
message after a restart. `status` lists under
`held` every message that had a not-submitted attempt and is still `accepted` or is being
dispatched again, for any provider or route and including one whose binding has since been
released, with its error and `heldSince`, the time of its first not-submitted attempt. A process
stop during dispatch changes `dispatching` to `uncertain`. It is never retried automatically. A failed or ambiguous
Discord send retains the native reply and records `reply_failed` or `reply_unknown` for explicit
delivery reconciliation. Replies longer than Discord's 2000-character message limit are durably
split into ordered parts, each with a stable nonce and nonce enforcement. The adapter never
silently truncates a native reply.

After a restart, the runtime makes one bounded transport recovery pass. It may drain definitely
accepted work, resume observation from the saved byte cursor for submitted work, and deliver
saved reply parts. Work that was uncertain at the dispatch boundary is never replayed
automatically. Reconcile it explicitly after evidence is available:

While the Gateway is running, each live submitted message keeps its one native observer beyond
that bounded recovery window until a final response, explicit cancellation, shutdown, or binding
fence. Reconnect recovery reuses that observer and does not start a second one.

```sh
node src/cli.js recover --state-dir "$HOME/.config/discord-surface" \
  --message-id DISCORD_MESSAGE_ID --resolution submitted
```

Use `--resolution submitted` when the session shows it received the message. Later messages wait
until native acknowledgment or a reply confirms progress. A listener attach can reoffer a message
before acknowledgment, so an incorrect `submitted` can hold the queue or lead to duplicate delivery.
Use `--resolution not_submitted` only when independent evidence confirms the attempt never handed
off the message. It returns to `accepted`. When the Gateway reads the saved resolution, it sends the
message again before messages that are still waiting. If the earlier attempt reached the session, this can deliver
the message twice. If the retry is refused, the message
returns to `uncertain` because the earlier attempt may still have queued it.
Use `--resolution hold_released` to let the waiting messages through with no resend of the uncertain
message. See [Delivery and recovery](#delivery-and-recovery) for the status and late-reply behavior.

Use positive evidence to confirm delivery. A native acknowledgment for the original binding
confirms pickup. To check a Codex delivery, search for its exact marker in the pending queue and
the session transcript. The `queued_items` table is in `queue_1.sqlite` in the Codex home above the
binding's session root (Codex 0.157):

```sh
CODEX_HOME="${CODEX_HOME:-$HOME/.codex}"
sqlite3 -readonly "$CODEX_HOME/queue_1.sqlite" "SELECT id FROM queued_items
  WHERE instr(payload_json, '[[discord-surface:DISCORD_MESSAGE_ID]]') > 0"
grep -rlF '[[discord-surface:DISCORD_MESSAGE_ID]]' "$CODEX_HOME/sessions"
```

A turn can take the queue item before the session writes a transcript. Some history modes may
omit the transcript altogether. A match in either source confirms the message reached the thread.

For `claude-channel` or `claude-monitor`, check the session transcript for the exact message ID.
The listener can hand off a notification before the transcript or acknowledgment appears:

```sh
grep -lF 'DISCORD_MESSAGE_ID' "$HOME"/.claude/projects/*/"$CLAUDE_SESSION_UUID".jsonl
```

An absent transcript, queue item, or acknowledgment can miss a delivery at any age. A definitive
pre-handoff refusal for the original attempt can confirm non-delivery. A refusal of a later attempt
says nothing about the earlier one. `recover --resolution failed` refuses while delivery is uncertain
so a late reply or acknowledgment can still arrive. The operator cannot cancel an uncertain message.

Do not unbind or rebind the channel until `status` shows the notice's
`dispatch-failed-notice-outcome` receipt with the outcome `sent`. Once the binding changes, the
notice can never post and the message stays listed as owed one (#595).

A message row the store cannot read does not stop the Gateway from starting. Such a row has, for
example, a column holding the wrong type, attachments that are not a JSON array, no id, or an
integer outside JavaScript's safe range in the message, its reply parts or its receipts.
Startup and every later recovery pass set it aside and recover the other messages, including
later messages for the same session. The set-aside message is never dispatched, retried or
answered. A `dispatching` one stays `dispatching` instead of becoming `uncertain`, and a
`replying` one stays `replying` with its stored error and reply parts instead of becoming
`reply_unknown`. An acknowledgment reaction still owed for it is recorded stale and is not sent.
`status` lists it
under `window.unreadable` with its message id and the decoder's error while it is unresolved or
owes a failure notice, and `status --all` always does. The adapter writes no such row, so one comes
from a hand edit or a damaged database. To put the message back into recovery, stop the Gateway,
back up the database, and correct what the error names. An error naming a column needs a value of
the right type there: text in every column except `generation` and `reply_next_part`, which hold
integers, and a JSON array in `attachments`. An error naming a receipt, such as `watcher notice
provenance is malformed`, needs that message's receipt corrected instead. For a wrong-typed `error`
column:

```sh
node src/cli.js stop --state-dir "$HOME/.config/discord-surface"
sqlite3 "$HOME/.config/discord-surface/surface.sqlite" ".backup '$HOME/surface-before-repair.sqlite'"
sqlite3 "$HOME/.config/discord-surface/surface.sqlite" \
  "UPDATE messages SET error=NULL WHERE discord_id='DISCORD_MESSAGE_ID'"
```

The next start recovers it like any other message in its state.

A row with no id is listed with a `null` message id, and it is repaired by giving it back the
Discord message id it lost. With the Gateway stopped and the database backed up as above, list
these rows with what identifies each message:

```sh
sqlite3 "$HOME/.config/discord-surface/surface.sqlite" \
  "SELECT rowid, state, channel_id, author_id, created_at, content FROM messages WHERE discord_id IS NULL"
```

Each line of the list starts with the row's `rowid`. Find the message in that channel and copy its
id, the last number in its message link. Then give the row that id. In this command and the next,
replace `<rowid from the list above>` with that number. Left in, it fails the command and changes
nothing.

```sh
sqlite3 "$HOME/.config/discord-surface/surface.sqlite" \
  "UPDATE messages SET discord_id='DISCORD_MESSAGE_ID' WHERE rowid=<rowid from the list above> AND discord_id IS NULL"
```

If the message cannot be found, or the update fails with `UNIQUE constraint failed:
messages.discord_id` because another row already holds that id, nothing can deliver or answer
this row. Delete it instead:

```sh
sqlite3 "$HOME/.config/discord-surface/surface.sqlite" \
  "DELETE FROM messages WHERE rowid=<rowid from the list above> AND discord_id IS NULL"
```

A row left unrepaired holds no other message back, but its sender gets no reply, so tell them.
While it is in an active state (`accepted`, `dispatching`, `uncertain`, `submitted`,
`reply_ready`, `replying`, `reply_failed` or `reply_unknown`), it still counts as unresolved work on
its channel, whether or not it has an id, so `rebind`, `unbind` and `handoff` of that channel are
refused. Once repaired, it holds them only as long as any other message in its state would.

The store cannot read an integer above 9007199254740991 or below -9007199254740991 at all. The
adapter writes no such value, so one comes from a hand edit or a damaged database. A message whose
`generation` or `reply_next_part`, or whose reply part's `part_index`, holds one is set aside as
above, and its error gives the value. With the Gateway stopped and the database backed up as above,
find the row and set the value back to what it should be:

```sh
sqlite3 "$HOME/.config/discord-surface/surface.sqlite" \
  "SELECT discord_id, generation, reply_next_part FROM messages WHERE generation NOT BETWEEN -9007199254740991 AND 9007199254740991 OR reply_next_part NOT BETWEEN -9007199254740991 AND 9007199254740991"
sqlite3 "$HOME/.config/discord-surface/surface.sqlite" \
  "SELECT discord_id, part_index FROM reply_parts WHERE part_index NOT BETWEEN -9007199254740991 AND 9007199254740991"
```

Only `status` sets aside a binding or topic publication whose `generation` holds one. The Gateway's
own reads of that row still fail, so correct it before the next start.

A receipt id outside that range stops the Gateway. Receipt ids come from a sequence, so every
receipt written after it gets a larger id, and each such write saves its row and then fails. Startup
fails too when it reads one, the courier attempts first. Refusing such a write is tracked in #614.
To repair the store, stop the Gateway, back up the database as above, and list those receipts:

```sh
sqlite3 "$HOME/.config/discord-surface/surface.sqlite" \
  "SELECT id, discord_id, kind, created_at FROM receipts WHERE id NOT BETWEEN -9007199254740991 AND 9007199254740991 ORDER BY id"
```

Put the damaged receipt back at the id it had before the edit, taken from a backup made before it
or from whoever made it, then reset the receipts entry in `sqlite_sequence`. Replace `ORIGINAL_ID`
with that id and `EDITED_ID` with the id it holds now:

```sh
sqlite3 "$HOME/.config/discord-surface/surface.sqlite" \
  "UPDATE receipts SET id=ORIGINAL_ID WHERE id=EDITED_ID"
sqlite3 "$HOME/.config/discord-surface/surface.sqlite" \
  "UPDATE sqlite_sequence SET seq=(SELECT MAX(id) FROM receipts) WHERE name='receipts'"
```

Once the list is empty, `status` lists none of them and the next start reads them like any other
receipt. If the original id is not known, keep the Gateway stopped: several reads take the newest
receipt of a kind by its id, such as the latest acknowledgment outcome, so a receipt given any other
id can make them return the wrong one. Keep it stopped too if the list still shows receipts the
Gateway wrote after the damaged one. Repairing either case needs the full recipe, tracked in #614.

`status` reports pending custody and labels live permission, native approval, quota, billing,
and connection gates. Simulated tests do not prove those live gates. Completion evidence and
live trials remain conductor-owned.

For a reviewed instruction that must no longer execute, retire only its never-dispatched
custody:

```sh
node src/cli.js recover --state-dir "$HOME/.config/discord-surface" \
  --message-id DISCORD_MESSAGE_ID --resolution not_executed \
  --native-id ORIGINAL_SESSION_UUID --generation ORIGINAL_GENERATION \
  --evidence-scope "Expired probe, reviewed during successor recovery"
```

This records `rejected` and an `accepted-not-executed` receipt. Content, attachments and
original routing evidence remain unchanged. A prior dispatch, acknowledgment, observer,
reply or unknown receipt kind refuses the operation, with one exception: a Claude message whose
every dispatch ended in a 4xx refusal from its listener never reached the session, so it is
retired, and the receipt lists each refusal's receipt ID, error and time under
`listenerRefusals`. It never sends a reply or claims native pickup. Identical retries are idempotent. Keep actionable requests tracked until their
actual work is complete.

A running Gateway must advertise `accepted-custody-reconciliation-v1` before any message
changes. Successful retirement requests a guarded wake so already queued successors can
advance. A stopped Gateway retains the disposition for its next startup.

To clear a recorded Discord intake gap after inspecting the attempted range, request explicit
reconciliation:

```sh
node src/cli.js recover --state-dir "$HOME/.config/discord-surface" \
  --intake-channel-id CHANNEL_ID
```

For a parent channel or an enrolled thread, the command records pending reconciliation and
requests a wake from a compatible running Gateway, whose PID and wake capability it checks
first. The wake recovers the channel in the same process, without a restart. The response's
`gatewayWake` field says whether the wake was sent. When it was not, its `reason` names what the
channel waits on: `gateway-not-running` waits for the next start, and `gateway-wake-unsupported`
waits for a restart into a build that advertises the capability. A requested wake is not
delivery proof: verify intake readiness, retained custody and the actual native pickup
afterward.

A Discord read that fails on a transient network error (a connect timeout, a connection reset,
a refused or unreachable connection, or a temporary DNS failure) records a retry marker, and
the Gateway reads the channel again with the recovery hand-off's backoff until the read
succeeds. A channel held by the same failure's raw text, as saved before that marker existed,
is retried by the next recovery pass.

For a parent held by a recorded `getaddrinfo ENOTFOUND discord.com`, add
`--intake-expectation-file /absolute/private.json` to require an exact match before requesting
reconciliation. The UTF-8 JSON file has four fields:

- `requestId` is a 1–128 character identifier starting with a letter or digit and containing
  only letters, digits, periods, underscores or hyphens.
- `deadlineMs` is the operator's absolute Unix deadline in milliseconds.
- `binding` and `watermark` contain the complete current raw `bindings` and `intake_watermarks`
  rows for that channel, including all nulls, both update times and all cursors. Preserve
  database column names and scalar types. The binding must be active and both rows must say
  `unavailable`.

Use a regular, owner-private, single-link file of at most 32 KiB. Verify the owner of the running
Gateway separately. The command checks the current schema, reads a single parent under the write
transaction, preserves the gap bounds, and records the request ID in its intake receipt. A
`pending` response confirms the committed request. A changed row, or a `deadlineMs` that has
passed, is refused and leaves the store unchanged: the command prints a `refused` response with
the channel and request IDs and exits 1, whether the deadline had already passed when the file
was read or passes during the transaction. A file that fails any other check is an error with
no response. An interruption without a response leaves the outcome unknown. Inspect current
parent metadata before taking further action. This mode sends no wake and makes no claim about
delivery or child readiness.

Delivery-only reconciliation never calls a native provider. Use `--resolution reply_not_sent`
after evidence that no Discord message was created, or `--resolution reply_sent --part-index N
--reply-message-id MESSAGE_ID` after finding the message. The adapter does not infer either
outcome from a timeout.

The message ID must contain 1 to 20 digits, have no leading zero, be at most
`18446744073709551615`, and be unused by any other post in the store. A refused recovery leaves
the attempt unchanged. This applies to every reply part.

While the Gateway runs, durable work that a failure leaves unfinished, such as a live message
whose intake failed, a decision click whose settle failed, a recovery pass that failed, or a Codex
message whose app server gave no answer, is run
again by the recovery hand-off instead of waiting for a restart. Each piece of work has its own
key. A failed run is tried again after 1 second, and the delay doubles with each further failure
up to 60 seconds. There is no attempt limit, so work resumes by itself once its cause clears. A
key's delay starts over when the key is queued more than a minute after its last run started, so
a run that fails after more than a minute also starts it over. Stop drops the queue, and the next
startup's recovery owns the work. A click saved while a decision recovery for its channel is
already running gets its own run on the hand-off once that recovery ends.

An admitted click gets a retry when its answer cannot be recorded, including refusals and errors.
Each owed answer has its own backoff on the shared clock. For refusals and errors alike, the
retry delay is 1 second twice if the thread stays live and once if it is already deleted, then
doubles after each failure up to 60 seconds. The failure count survives a Gateway restart. A due try that
throws still counts if the clock moves backward during the try. A binding read error during the
retry wait leaves the count unchanged. The log names the click and thread on first failure,
once an hour while it keeps failing, and on the first change of error in an hour. Attempts for
different questions can run together. The shared pass ends after starting the due attempts.
Within an answer attempt, journal writes, posts, and log entries keep their previous order.
Events can interleave across different questions. Clicks on the same question wait in order.
A waiting click keeps its due time and can run when the earlier attempt ends. The next backoff
starts when a failed attempt ends. Gateway stop aborts and waits for attempts in flight, including
steps that finish after receiving the abort.

The first notice is due one minute after the first failed answer attempt if the answer is still
unrecorded. The schedule sends it where the question was posted. For a deleted thread it sends
to the original parent channel and adds the deletion to the notice. The notice can go out while
an answer attempt is still in flight. If the Gateway is offline, the notice stays pending:

> Your answer has not been recorded yet. The Gateway will keep trying. The question stays open
> until your answer is recorded.

The deleted-thread notice includes the thread ID. All notices omit the answer, the button label
and mentions. Channel lookup and posting run alongside answer recovery.
Only one notice attempt per click can run at a time. On stop, the Gateway aborts the parent lookup
and waits for it to end. A lookup interrupted before posting leaves the try available. If stop
interrupts a send after the request starts, the Gateway waits for it to settle and saves an unknown
outcome when delivery could not be confirmed.
If Discord confirms it was not sent, the schedule can try again up to a total of five attempts.
An unknown post outcome ends those attempts because the notice may already be visible.
An unreadable reservation also suppresses another post. Recovery logs unreadable reservations
at most once per pass and continues with other clicks.
Use `status` to find the error and restore access to the original question or answer store.
Recovery retries the saved click. When the answer is recorded, the existing parent notice
reports whether the session received it. The earlier reservation is cleared when the later notice
is sent or its last try settles without a send confirmation, including an unknown final outcome.
If the later notice spends its last try without a saved outcome, the reservation stays until its
attempt receipt is 60 seconds old by the machine's clock (30 seconds each for parent lookup
and sending), or until the next Gateway start. Setting the clock back can delay expiry by up
to the amount the clock moved. At that age, the sweep treats the try as ended even if it is
still in flight. The Gateway checks for a recorded answer before reserving or sending another
unrecorded-answer notice for the same click and skips the notice if the answer is recorded.
A skipped try returned to the retry budget keeps the reservation. The later notice can still
retry an unknown outcome while it has tries left.

Recovery stops when it records the answer or when the click's original binding is removed or
replaced by an unbind, rebind or handoff. Once that binding ends, answer admission refuses the
saved binding as stale and recovery passes cannot record the answer. The answer is dropped.
The Gateway records and logs the ending once per click, including clicks with no failure entry.
The `unbind` command can record and print the ending itself and signals the Gateway to check
for it. The Gateway posts the ending notice in the original parent channel.

The notice explains why the answer was dropped, even if the Gateway already posted a notice
that it was still trying. The first notice's authorization checks its reservation, the click's
binding, whether the answer has been recorded, and both shared waits. The ending notice's
authorization checks the saved ending, whether the answer has been recorded, and both shared waits.
The request starts as soon as the authorizing transaction returns. If an unbind,
rebind or handoff commits in that instant, the first notice can post and the ending notice follows.
A confirmed or uncertain send ends the retries. A definite failure gets another try until it
spends all five. A transient parent lookup failure preserves the ending notice's try budget.
A missing parent or a definite access refusal spends a try. A destination or global rate limit
sets the next time even if its response arrives after a reconnect. Waiting for a limit or for the
Gateway to be ready uses no try. After other definite POST failures the ending notice retries a
minute later, and startup and reconnect honor that retry time.
The Gateway reads SQLite for the earliest eligible first or ending notice and sets one timer
for that time. It checks again after every try, at startup and reconnect, on binding and
shared wait changes, and after local writes. A notice held for readiness is checked once a minute.
Unreadable records count as settled, and repeat immediate wakes are spaced at least a second apart.
A successful read with no notice owed leaves the timer clear. A failed schedule read arms one
check a minute later, even when no notice is owed.
If saving a known result fails, the Gateway retries that save before another post, including
during a graceful stop while the store is open. A store locked through stop can lose a result held
only in memory. After restart, the saved reservation counts as possibly sent and suppresses a retry.
An unanswered POST may have succeeded, so the Gateway does not repeat it after a restart.
An exit during the ending notice's parent lookup leaves it owed.

When recovery records the answer and removes the failure row, the log gives the duration and
failure count. If removal fails, the answer stays recorded and both status commands omit the
row. Recovery logs the cleanup failure and removes the row on the next pass if the store allows
the delete. The sweep also removes any notice reservation, readable or unreadable, once the
click has no failure row and no later notice is owed.

The hand-off writes `recovery hand-off for <key> failed: <message>` on a key's first failure.
While the key keeps failing, it writes `recovery hand-off for <key> still failing after
<duration>, <count> failed runs: <message>` once an hour, and at once for the first change of the
failure text in an hour. When the key next runs without failing, it writes `recovery hand-off for
<key> recovered after <duration>, <count> failed runs`. A failure that never clears therefore
writes one or two lines an hour, while its work is still attempted once a minute. A failed
reconnect recovery, intake boundary retry, legacy parent reconciliation or live attachment release
is logged only through these lines, under keys such as `reconnect recovery <n>`. When a live
attachment retry fails and recording its gap fails too, the release line carries both texts, as
`<record failure> (live attachment retry failed: <retry failure>)`.

A key that has written a failure line and then ends without recovering writes one closing line,
`recovery hand-off for <key> ended without recovering after <duration>, <count> failed runs:
<how>`. `<how>` is `stopped` when the Gateway stops, and `another recovery owns the work` when a
rerun finds a newer connection, a restart, a retired binding, a refused gap baseline or another
recovery owning its work, and so tries nothing. A key that never failed writes nothing when it
ends. Ending without recovering also ends the key's count, so a later failure of the key writes a
first-failure line again.

The count includes the failure that queued the work when the code that caught it hands it over.
Code that writes its own line for that failure, such as `message handling failed` or
`interaction handling failed`, writes it once, and only the reruns that fail are counted. One
failure handed over by several callers that share the work that threw it counts once. A rerun
whose own work hands its key back with a failure, as the decision recovery it starts does, counts
as one failed run however the rerun then ends, and a different text from the rerun itself is
written as a change of text. A failure that other code hands over while a rerun is running is
counted on its own, and so is that rerun's failure.

For a pending decision click, an attempt runs the canonical command only when the click's channel
binding is ready, the click holds no settled canonical answer, and its saved canonical route still
resolves. Otherwise it continues from the saved answer or leaves the click pending.

Credential rotation does not change the provider, native UUID, generation, or saved messages.
The adapter does not rotate credentials or report which provider account is active.

## Milestone posts

`post` publishes a milestone from an existing bound conductor without an inbound message or a
running Gateway. `claude-post` is its Claude-only alias. A question that requires an answer
remains pending until the canonical answer is recorded.

```sh
node src/cli.js claude-post \
  --state-dir "$HOME/.config/discord-surface" \
  --db "$HOME/.config/discord-surface/surface.sqlite" \
  --native-id FULL_NATIVE_UUID --generation CURRENT_GENERATION \
  --text-file /absolute/path/to/milestone.txt \
  --dedupe-key MILESTONE_KEY
```

The native ID must resolve to exactly one active conductor binding. Use `--channel-id` if it is
ambiguous. The command refuses a stale generation and checks authority again before every split
part. The same `splitReply` implementation and 10,000-character text limit apply to native
replies and announcements. Session replies, peer announcements and milestones without `--page`
mention nobody. Add `--page` when the operator must act elsewhere. The page mentions only the
configured operator, once, in its first part.

The CLI requires `--dedupe-key`. Existing callers may use `--request-id` as a legacy alias. If
both are supplied they must match. Direct JavaScript callers may omit both and retain the
derived fallback identity. Add `--in-reply-to DISCORD_MESSAGE_ID` to attach each part to an
existing message in the bound channel, or in an enrolled thread, where the reply is then sent.
Add `--thread-id` to post into an enrolled thread of the binding. Discord validates that reference with
`fail_if_not_exists`. The reference can predate the current conductor generation or be
bot-authored. A different target with the same explicit key is rejected by durable custody.

Repeat the same key, target and unchanged file to inspect or resume the same milestone, not
create a duplicate. A new successful send returns `recorded: true, duplicate: false, state:
"sent"`. A repeated confirmed send returns `recorded: false, duplicate: true, state: "sent"`.
Partial, unknown, in-flight and stale results retain their existing `status`, `requestId`,
`messageIds` and `parts` fields and expose the same value as `state`. Confirmed parts are
skipped on retry. A request interrupted after its durable attempt stays uncertain and is never
blindly resent. Definite unsent failures can be retried explicitly. Each part's attempt and
delivery result are recorded in the existing receipts table.

No native session, channel binding, automatic publication selection or phone configuration is
changed. A successful receipt means Discord accepted the returned message IDs, not that the
operator read them.

### Table images

Render a table locally from UTF-8 JSON. Put the column headings in `header`, the body in
`rows` and an optional title above the table. Use strings for every cell, with the same count
in each row as in the header. A table can have a header and zero body rows.

```json
{"title":"Backlog","header":["Queue","Ready"],"rows":[["Support","12"],["Billing","3"]]}
```

```sh
node src/cli.js table-image --input-file table.json --output-file table.png
```

The default theme is dark. Add `--theme light` for a light picture, or `--theme dark`
to select dark explicitly. Any other theme is refused without writing a file.
See the [dark example](examples/table-image-664.png) and
[light example](examples/table-image-664-light.png) from the [same JSON](examples/table-image-664.json).

Use a fresh output path on a volume that supports hard links. If the volume rejects hard
links, the command reports the operating system's link error, such as `ENOTSUP`, exits with
status 1 and leaves the output path untouched. Choose a path on another volume.

On success the command prints the absolute `outputFile`, dimensions, file size in bytes and
`unsupportedCharacters` count. If private staging cleanup fails after the PNG is in place,
the command still exits with status 0 and includes a `cleanupWarning` with the directory you
can remove. The PNG at `outputFile` is ready to attach.

Printable ASCII is drawn as text.
Other characters, including control characters, display as a box and each counts once.
Cells wrap at 28 characters or fewer per column, with long words continuing on the next line.
The table uses JetBrains Mono 2.304 Regular for body cells and Bold for column headings
and the title. Table glyphs are drawn in 16 by 32 pixel cells and title glyphs in 24 by 48
pixel cells, with smoothed edges at both sizes. The package includes the pre-rendered glyphs
and the [SIL Open Font License 1.1](../src/table-image/jetbrains-mono/OFL.txt).
Open and zoom wide images to read detail.

Input limits are 512 KiB, 40 body rows, 8 columns, 256 characters per cell, and 100
characters in the title. After wrapping, the picture must also fit within 4,096 pixels
wide, 8,192 pixels high, and 12,000,000 pixels in total. A table within the input limits
can still produce a picture that exceeds one of these ceilings. The command names the
limit, exits with status 1, and leaves the output path untouched. Split the table or shorten
its cells to reduce the picture size.

The largest of 16 measured dense tables produced an 821,945-byte PNG at 2,808 by
4,272 pixels in either theme.

Use a caption that states the main finding. For a post, save the caption in `caption.txt` and
pass the PNG through the existing attachment flag:

```sh
node src/cli.js post --native-id FULL_NATIVE_UUID --generation CURRENT_GENERATION \
  --text-file caption.txt --attachment-file table.png --dedupe-key BACKLOG_REPORT_KEY
```

For a reply in a Claude channel, call the `reply` tool with the current message ID and
generation and the PNG's absolute path from `outputFile`:

```json
{
  "messageId": "DISCORD_MESSAGE_ID",
  "generation": 1,
  "text": "Support has 12 items ready, four times the Billing queue.",
  "files": ["/absolute/path/to/table.png"]
}
```

### Direct-post local files

The `post`, `ordinary-post`, `ordinary-claude-post` and `claude-post` commands can carry up to
ten regular local files beside one non-empty caption, all in one Discord message. Supply
`--attachment-file FILE` once per file, `--text-file CAPTION_FILE` and an explicit
`--dedupe-key`. Every file is checked before any is copied: one missing, unreadable, non-regular
or oversized file refuses the whole post with nothing staged or sent. Each file may be up to 20
MiB and the files together may be up to 20 MiB, including empty regular files. The files are
copied into private state before the Discord request, hashed, and sent as the recorded snapshot.
Only the files named with `--attachment-file` are attached: a path written in the caption is text.
`--attachment-file` is the only flag these commands accept more than once. One post holds one
file reservation whatever its file count, and eight can remain reserved at once.

```sh
node src/cli.js post \
  --state-dir "$HOME/.config/discord-surface" \
  --native-id FULL_NATIVE_UUID --generation CURRENT_GENERATION \
  --text-file /absolute/path/to/caption.txt \
  --attachment-file /absolute/path/to/report.pdf \
  --dedupe-key FILE_KEY
```

Resume is explicit and uses the same key. It reads the admitted snapshot, so the original
caption and files can be absent. Omit `--in-reply-to` on resume so the recorded reference is
restored. Replacement `--text-file`, `--attachment-file`, or `--in-reply-to` inputs are refused,
as are binding or destination changes. Repeating a sent post's key, with or without `--resume`,
returns the stored result and sends nothing.

The direct-post result includes `filePreparationId` for the named cleanup command.

```sh
node src/cli.js post \
  --state-dir "$HOME/.config/discord-surface" \
  --native-id FULL_NATIVE_UUID --generation CURRENT_GENERATION \
  --resume --dedupe-key FILE_KEY
```

A post recorded as sent releases its reservation and deletes its snapshot without another
command, and so does an unknown outcome later reconciled as sent. An unknown network outcome
retains the snapshot until it is reconciled. A post that was definitely not sent keeps its
snapshot for an explicit resume. A reservation that a sent post or a sent reply still holds, for
example one written before automatic release, is released the next time a file post or file
reply counts the reservations. To give up a resolved but unsent post, release its preparation
using its recorded preparation ID:

```sh
node src/cli.js post-file-cleanup \
  --state-dir "$HOME/.config/discord-surface" \
  --preparation-id PREPARATION_ID
```

Cleanup deletes only the state-owned snapshot files and releases the reservation. Native reply
uploads and signed agent attachment delivery use separate contracts.

For a direct post with an unknown outcome, use `recover --direct-post-request-id REQUEST_ID`
with `--direct-post-attempt-id ATTEMPT_ID --resolution sent --evidence-scope SCOPE` and the
confirmed `--direct-post-message-id MESSAGE_ID` or matching `--direct-post-nonce NONCE`.
The message ID must contain 1 to 20 digits, have no leading zero, be at most
`18446744073709551615`, and be unused by any other post in the store. A refused recovery leaves
the attempt unchanged.

### Native reply local files

Native reply files use state schema 1.8. For an upgrade from 1.7, coordinate a drained
migration, back up the drained database, and upgrade the adapter callers together. Opening the
database performs the migration. Preserve the native sessions, bindings, and generations. Older
clients cannot preserve the file metadata and refuse a 1.8 database. Do not relabel its schema
version.

`native-reply` records a reply for an existing submitted Discord message. An optional
`--attachment-file` uploads one private staged snapshot beside the nonblank caption in
`--text-file`. The file is limited to 20 MiB and uses the same eight-reservation pool as direct
posts. A repeated `--attachment-file` is refused before the reply is recorded. `claude-reply`
remains the Claude-only compatibility alias. `native-reply` requires an explicit `--provider` of
`codex` or `claude`.

The Claude channel server's `reply` tool takes an optional `files` list of absolute paths and
sends them in the same Discord message as its text, through this same custody: up to ten files,
each up to 20 MiB and up to 20 MiB together, all checked and staged before the reply is recorded,
with a text that fits one 2,000-character message. One bad file refuses the whole reply and
nothing is recorded. Only the listed files are attached: a path written in the text is text. A
second `reply` call for the same message records nothing new.

```sh
node src/cli.js native-reply \
  --state-dir "$HOME/.config/discord-surface" \
  --provider codex --message-id DISCORD_MESSAGE_ID \
  --native-id FULL_NATIVE_UUID --generation CURRENT_GENERATION \
  --text-file /absolute/path/to/caption.txt \
  --attachment-file /absolute/path/to/report.pdf
```

The result includes `filePreparationId` when a file is admitted. The preparation ID is part of
the durable reply manifest. Recording the file part as sent, by the Gateway or by a `reply_sent`
reconciliation, releases the reservation and deletes the snapshot without another command. The
named cleanup remains for a release that failed after the send was recorded:

```sh
node src/cli.js native-reply-file-cleanup \
  --state-dir "$HOME/.config/discord-surface" \
  --message-id DISCORD_MESSAGE_ID \
  --preparation-id FILE_PREPARATION_ID
```

Cleanup compares the named preparation with the stored reply-part manifest before deleting
bytes. It also accepts a dead-owner `PREPARING` reservation so a pre-stage crash can release its
slot. Live preparations, pending or unknown reply delivery, and unresolved snapshots retain
custody.

After a delivery failure, inspect the Discord outcome and use the existing explicit
reconciliation command. `--resolution reply_not_sent` returns the reply to retryable custody and
a later Gateway attempt reads the same staged snapshot. `reply_sent` records the observed
Discord message and releases the exact preparation. A missing or corrupt staged
snapshot cannot be repaired or abandoned through a supported command before a sent outcome is
established. A `reply_not_sent` retry reports the known local snapshot failure and keeps custody
for operator recovery. After exact sent-part and manifest proof, cleanup is idempotent even when
a prior unlink completed before its `RELEASED` receipt was committed.


## Decision presentations

`decision-present` presents a question in an existing ordinary-session or conductor binding and
always mentions the configured operator. A choice or approval is always a decision ask. If a page
asks for input that buttons cannot carry, such as a name, identifier, or URL, say where to reply.
Ordinary calls verify the native caller against the binding. Conductor calls resolve the
requested active binding and generation, without the same native caller identity check. The
canonical question CLI assigns the question identity and answer keys. The adapter stores the
presentation and its canonical route in the existing receipts journal.

The producer and local Gateway decision path are implemented. Gateway button consumption records
callback custody and gates canonical settlement, original-question projection, and native
continuation on Gateway readiness. Live Discord delivery and native-session return remain
separate qualification boundaries. A sent presentation is not proof that a click reached the
native session. Failed question posts and answer edits keep a reason in the decision receipts.
Reopening a question keeps the original post outcome. An edit failure leaves the canonical
answer and its native hand-off intact.

Write a request file using the channel, native ID and generation returned by your binding. Use a
stable namespace and request ID for each question:

```json
{
  "namespace": "release",
  "requestId": "release-choice-1",
  "target": "lane:release",
  "head": "-",
  "question": "Release the verified build?",
  "menu": [
    { "key": "release", "consequence": "Publish the verified build." },
    { "key": "hold", "consequence": "Keep the build unpublished." }
  ],
  "channelId": "BOUND_CHANNEL_ID",
  "provider": "codex",
  "nativeId": "BOUND_NATIVE_UUID",
  "generation": 1
}
```

```sh
node src/cli.js decision-present \
  --state-dir "$HOME/.config/discord-surface" \
  --request-file /absolute/path/to/question.json
```

`provider` is `codex` or `claude`. Ordinary callers must run from the bound native session. The
producer uses the selected question module's `register` operation and exported path resolver.
The Gateway uses `settle` and generation-bound `read` through the module and root saved with
the presentation. Installing a separate module later affects new questions only.

The package includes a question module. A new question uses `--canonical-cli /path/to/question.mjs`
when supplied, then `~/.claude/skills/phone-notify/scripts/tg-canonical.mjs` if present, then
the packaged module. The packaged module stores questions and answers in private
`decision-questions/` folders under `--canonical-state-root` when supplied, under
`~/.config/discord-surface` when `--canonical-cli` points to the packaged module through a
symbolic link, and under `--state-dir` otherwise. Its unanswered questions expire after 24 hours.
The packaged store flushes each record and its containing directories before reporting it saved.
An answer already saved can still be read after expiry. A pending question saves the full path
to its module, so keep the previous package version at that path until its pending questions
have ended, 24 hours by default.

If the selected module is missing, is not a regular file, cannot be read or loaded, or lacks its `resolveStateRoot` or
`canonicalPathsFor` function, `decision-present` exits with status 1 before it registers or posts
anything. The one-line error names the path, the reason, the packaged option and
`--canonical-cli`. Module paths escape control characters, format characters, and line and
paragraph separators. Error details taken from the question command's stderr remove those
characters before truncation. If the module file changes while the question is being prepared, the command
refuses with `Question module at "<path>" changed while the question was being prepared. Run the
command again.` Nothing is registered or posted. Retry once the module is stable.

`decision-present` needs a store at this release's schema and never creates or migrates one, so a
Gateway of an older release that is still running never has its store migrated under it. A missing
or empty store is refused with `state database is missing` and a pointer to `configure`. A store at
another schema version, older or newer, is refused with `unsupported state schema`. Run
`decision-present` from the release that runs the store's Gateway, or, for an older store, start
this release's Gateway once so it migrates the store. These refusals create no files and leave
the store file and its rows unchanged. Before opening an existing, nonempty store,
`decision-present` attempts to set the state folder's permissions to `0700`, even when it then
refuses the schema. A missing or empty store is refused before that step.

To present the buttons inside a thread instead of the bound channel, add `"threadId"` with the
thread's channel ID. Keep `channelId` as the bound channel. The thread must be enrolled under
that binding, for example a ticket thread from `thread-open`. A thread that is not enrolled,
belongs to another binding, or is no longer enrolled is refused before anything is registered or
sent, and the error names which. Nothing is posted in the bound channel. An archived thread stays
enrolled, so the post reactivates it like any other post, and a click there is recorded against
the binding that owns the thread and returns to the same session. One request ID is presented in
one channel only: presenting it again in the same place returns the saved presentation, and
presenting it in the bound channel and then a thread, or in two threads, is refused. For a Claude
session, the buttons go into a thread only when the session's listener says it takes a button
answer from a thread. Otherwise the request is refused before anything is registered or sent, and
the error says to point the session's channel configuration at the current release and relaunch
the session, as described under
[A listener older than the Gateway](#a-listener-older-than-the-gateway).

A click in an enrolled thread follows the thread's state. If the thread is recovering or its saved
failure qualifies for automatic recovery, the click is accepted. This includes older network failure
text such as `other side closed`. An accepted click's answer is settled with the canonical CLI and
shown on the question at once, and only its hand-off to the session waits. Until then the click stays pending
and the unsent answer holds only later messages in that thread. Once the
thread is ready the answer is delivered once, by the decision recovery that runs with the
reconciliation or by the pass that delivers held messages, and that hand-off settles the click.
The Gateway gives route checking, settlement and verification 30 seconds total per attempt.
If that expires, `status` reports the failed try and the existing retry schedule takes over.
An answer the store accepted but did not confirm within those 30 seconds counts as not recorded.
The Gateway sends SIGTERM on abort. While the Gateway is running, it sends SIGKILL if the same
child is still running five seconds later. A Gateway stop does not wait for that kill. A child
that ignores SIGTERM can finish its write after the Gateway stops, and the next start reads
the saved winner.
At the first recovery check at or after 24 hours from the click, the Gateway gives the store
30 seconds to find a saved answer, delivers it if found, and otherwise ends recovery, including
for clicks in deleted threads. `status` shows that recovery ended. If the first
try failed within those 24 hours, the Gateway sends one ending notice asking for the question
to be asked again. A click first found owed after the window ends silently, even if an earlier
Gateway already posted a notice. A deleted thread's ending notice goes to its parent channel.
The Discord edit gets its own 30 seconds after recording. If it expires, the edit outcome is
unknown and an edit already sent may still appear. The native hand-off keeps its own delivery rules.
The click records delivery when the session acknowledges or replies, when restart recovery finds
proof the session took the answer, or when an operator runs `recover --resolution submitted`.
An interrupted reply post can still be `reply_unknown` even though the session took the answer.
If the answer reaches its refusal limit, is marked not executed, or loses its thread, the
recorded answer stays on file and the click stops waiting for hand-off.
Deletion settles a held click as soon as the Gateway records the deletion, even if the answer
already reached the session or the click has yet to record an answer. If the button edit has no
recorded outcome, the click records it as unknown because the edit may already have started.
An answer still waiting for canonical settlement can be recorded as failed on recovery. That
pass can send the parent notice and skips the deleted thread's button edit.
A never-dispatched answer resolved as `not_executed` before deletion stays rejected, with no
delivery status or parent notice.
For an answer awaiting delivery or a reply when the thread is deleted, `reply_failed` records the
loss of the Discord reply destination. The parent notice and `status --message-id <click-id>` report
the separate `answerDelivery` outcome. Each names the deleted thread and says one of the following.

- Delivered. “The session received your recorded answer.”
- Not delivered. “The session did not receive your recorded answer.”
- Unknown. “Your recorded answer may or may not have reached the session. Check the session before answering again.”

A native accept, acknowledgment, or reply can confirm delivery for any button answer that the
Gateway dispatched, even if recovery or a refusal changed its state before deletion. Evidence is
tied to the original session and binding generation across process restarts. An acknowledgment or
reply also requires that the parent binding still authorizes that session. A matching acknowledgment
or reply received after `recover --resolution not_submitted` and before the retry is claimed
also confirms delivery if the thread is later deleted.
An answer still waiting for its first dispatch at deletion stays not delivered. A late acknowledgment
or reply reports that the answer was recorded as received. The reply text never goes to Discord
after deletion. Message recovery commands with `--resolution` refuse a deleted-thread answer and
report its recorded delivery outcome.

Releasing an uncertain answer's hold does not settle its delivery. Deletion ends the release and
the answer stays unknown until there is evidence that the session received it.

When a claimed button answer's dispatch has already left `dispatching`, a late accept can write at
most one `decision-answer-late-accepted` receipt per answer and binding generation, even if another
dispatch's accept is already on record. Deleted-thread settlement uses the receipt only when its
provider and native ID are matching JSON text values and its generation is a matching JSON integer.

| When the Gateway gets evidence from the original session | Answer after deletion | Click hand-off |
| --- | --- | --- |
| Accept before the deletion event | Delivered | Submitted |
| Accept during retirement, before the deletion write | Delivered | Submitted |
| Accept, acknowledgment, or reply after the deletion write | Delivered | Submitted |
| Accept, acknowledgment, or reply after the deletion write and a store reopen | Delivered | Submitted |
| Accept, acknowledgment, or reply after `recover --resolution not_submitted` and before both deletion and a retry claim | Delivered | Submitted |
| Accept, acknowledgment, or reply after `recover --resolution not_submitted` and deletion | Delivered | Submitted |
| Accept, acknowledgment, or reply after `recover --resolution hold_released` and deletion | Delivered | Submitted |

After `not_submitted` and before a retry claim, an acknowledgment moves a decision answer to
`submitted` and a reply moves it to `reply_ready` if the thread still exists. Deletion then moves
the answer to `reply_failed`. If deletion happens first, the answer enters `reply_failed` at
deletion and stays there when the session acknowledges or replies. `status --message-id ID` shows
`lateNativeEvidence` for an acknowledgment or reply recorded while the thread exists or one that
changes the hand-off after deletion. If the first dispatch result already marked the hand-off
submitted, a later acknowledgment or reply after deletion writes no receipt and the
field stays absent. The answer still shows an `answerDelivery` outcome of `delivered` and the click
hand-off reads `submitted`.

The `decision-answer-late-accepted` receipt shifts later receipt IDs for the same message by one,
and a notice nonce derived from one of those IDs changes. Older releases can read stores that
contain the receipt without a schema upgrade.

For a deleted thread, confirmed delivery takes precedence. Without confirmation, a dispatch that
became uncertain remains unknown even if a refusal arrives later. An answer that never left the
Gateway is not delivered. A definite refusal with no prior uncertainty also records non-delivery.

The click and status reflect later evidence even if the parent notice has already been sent.
When deletion ends an answer that cannot be read, the Gateway uses its message ID to find the
click and records the outcome using the same delivery evidence. If the click's own record cannot
be read, the log names the click whose hand-off could not be recorded. If the click can be read
but has no queued hand-off, the log names that missing record instead.
The click's callback attempt can identify it for the log if the admission receipt lost its ID.
An unreadable ordinary message still retires silently.
A click with a recorded answer stays pending until both its hand-off and its button edit have an outcome. Recovery can
also settle pending clicks whose answer reached its outcome under an older release. A click in a
thread with a history gap that needs manual recovery, or one that is locked or out of reach,
is refused and nothing is recorded. Only the person who clicked sees a reply that names the
reason and the `recover --intake-channel-id THREAD_ID` command that clears it, and they click
again once the thread is recovered. A thread that turns gapped or unreachable after a click keeps
the recorded answer and hands it over once the thread is recovered.

A refused second presentation says whether the earlier buttons were posted. A request whose
buttons were not sent cannot be presented again under the same request ID, because its
presentation keeps the outcome of its one send.

The first `configure` on a fresh store turns off the extra `research` button. Stores configured
before this setting keep the button. Pass `--decision-research-button on` or
`--decision-research-button off` with the usual `configure` flags to change it. Later runs of
`configure` keep the setting unless you pass the flag. `status` shows the saved value in
`config.decisionResearchButton`. On an existing setup, an absent field means the extra button
is on. An explicit `research` entry in a request keeps its place and wording at either setting.
Previously presented questions keep their original menu.

The request must be a regular JSON file of at most 64 KiB. The complete canonical menu,
including any extra research button, must fit one Discord message and no more than
25 buttons. Answer keys and consequences are not truncated. Question identity and question
generation are owner-assigned and are not accepted in the request file. The numeric binding
generation is separate.

Retry with the same namespace, request ID, binding, target, head, question and menu. Saved
custody selects the original canonical route before registration, even if ambient state paths
change. Explicit conflicting route overrides are refused. A previously sent, pending or unknown
presentation never authorizes another POST. An unknown outcome must be reconciled before
claiming delivery.

Presentation delivery, callback visibility, canonical settlement, message update and native
acknowledgment are distinct outcomes. Only a materialized canonical answer may return to the
existing session. Silence or an uncertain callback never selects an answer or grants permission
to continue blocked work.


## Addressed agent messages

`agent-send` sends bounded task/context to another existing session. It does not transfer a
binding or create a session. Source and destination installations must belong to the same
trusted operator fleet and use the same Discord bot credential. The signature proves possession
of that credential, not independent native-session identity. Agent input is explicitly labeled
and grants no operator authority.

Version-2 result packets carry a signed `sourceParentChannelId`, derived from the sender's
binding after child enrollment is validated. It must differ from the source child. This lets a
separate receiving installation distinguish an exact legacy child reply from a parent-route
fallback. Sent or unknown legacy result custody is returned without another send or a live child
lookup. Activate this wire change only through the coordinated fleet release, after receivers
support this field.

On the receiving installation, export an authenticated address from its active binding. This
uses the existing ordinary-session or conductor owner checks:

```sh
node src/cli.js agent-address --provider claude --channel-id TARGET_CHANNEL \
  --agent-thread-id TARGET_CHILD_THREAD_ID \
  --native-id TARGET_NATIVE_UUID --generation TARGET_GENERATION > destination.json
```

Transfer that file to the sender, then run:

```sh
node src/cli.js agent-send --provider codex --channel-id SOURCE_CHANNEL \
  --agent-thread-id SOURCE_CHILD_THREAD_ID \
  --native-id SOURCE_NATIVE_UUID --generation SOURCE_GENERATION \
  --target-file destination.json --text-file task.txt --dedupe-key task-123 \
  --agent-presentation attachment-v1
```

The source uses existing ordinary-session or conductor post checks. Repeating the same key and
content reuses custody. Changing the destination or content under that key is refused. A packet
must fit in one Discord message, including its signed address envelope. Oversized input fails
before posting. The optional `--agent-presentation` flag accepts `legacy` (the default) or
`attachment-v1`. Use `--agent-presentation attachment-v1` only when the receiver has opted into
the attachment transport. Discord receives a single-line preview that shows hidden characters as
Unicode escapes and turns whitespace such as tabs and line breaks into spaces. The excerpt is
limited to 240 characters after escaping, with an ellipsis when truncated. Discord also receives
the exact signed packet as one `agent-message.tether` attachment. The native Discord rendering of
that attachment still needs verification with a real Discord client before enabling the mode for a receiver.
Legacy JSON posting remains the release default and is used when the flag is omitted.

`--agent-thread-id` selects one already enrolled public child under the supplied `--channel-id`
parent. The parent remains the binding authority, while the selected child is the signed source
or destination channel. Selection is explicit and has no parent fallback or thread discovery.
Ordinary native replies remain in the receiving child. An explicit result follows the peer
address carried by the accepted request, including that peer's selected child when present.

Only authenticated addressed packets enter agent delivery. Ordinary bot replies and milestone
posts remain excluded. A result may be explicitly sent with `--agent-reply-to task-123` and a
new dedupe key, using the accepted request receipt to recover the original source as its
destination. The result command may omit `--target-file`. A supplied target file is still
checked when present. Receiving a packet does not automatically send another packet. Legacy
accepted requests remain answerable from an explicitly selected child, including requests
recorded after child enrollment. New intake receipts record the routing version, so new
parent-targeted requests cannot use that compatibility path. A known-unsent legacy retry means a
matching persisted `direct-post-outcome` receipt whose `outcome` is `not_sent`. A
`direct-post-attempt` without that outcome, a missing outcome, or an `unknown` outcome is not
known-unsent and is never safe to retry. A known-unsent retry keeps its original custody and
records the selected child as the new wire source. Sent and unknown outcomes remain non-sending
on retry. Existing native acknowledgment and reply delivery remain separate from intake.

The current requester can withdraw an acknowledged request that has no reply or result custody
with `agent-withdraw --provider PROVIDER --message-id DISCORD_ID --packet-id PACKET_ID
--native-id NATIVE_UUID --generation GENERATION`. This records a distinct withdrawal receipt and
releases the recipient's handoff fence. It does not claim the request was completed. A late
result is refused. Withdrawal requires the shared state database that holds the accepted request
and both bindings. It does not transmit cancellation between installations. An unknown request
in another installation is refused without changing custody.

Receiving installations pin the exact destination generation and deduplicate the packet
identity. Reconnecting the same native owner preserves accepted custody. Changing owners still
requires the existing explicit binding handoff. Drain unaccepted packets before rotating the
shared bot credential, because an old signature cannot be verified with a replacement
credential.

Verify a signed request and correlated result through the intended native sessions before
enabling a receiver. These examples do not establish live delivery or support on another OS.

Legacy known-unsent request retries require a freshly exported v2 child destination proof
matching the recorded target. A v1 destination does not establish that it is a child and is
refused before sending. Terminal sent/unknown recovery still accepts its original recorded
identity without resending. Legacy result compatibility uses the latest outcome per attempt,
excludes preflight receipts, and matches the exact original child or its signed parent.

### Type an operator message in Town Hall

Set the room with `configure --town-hall-channel-id CHANNEL_ID` alongside the
usual configuration flags. Choose an unbound text channel in the configured
server. `status` shows the selection as `config.townHallChannelId`. Use
`--town-hall-channel-id none` to clear it.

When the configured operator types in that room, each ready conductor on this
machine gets a copy in its own channel, with a link to the original. The
session receives the full text and attachments and answers in its own channel.
The bot replies under the original with the delivery count and the reason for
each missed conductor. A conductor that was unready when the message arrived
needs a fresh message.

The Gateway saves later messages in each conductor's channel and holds them until
its copy reaches the inbox or its delivery window ends. A late Gateway echo can
deliver an unknown copy to its original binding while the same Town Hall is
active, with no second post or change to an answer already sent. The `recover`
command refuses IDs of originals, copies, and delivery replies. Town Hall posts
share Discord's saved waits and retry within the original message's first hour.
Forwarded, edited, unreadable, oversized, or expired messages get one reply
explaining why they were skipped.

At startup and reconnect, the Gateway reads messages from the room after its
saved position. It delivers messages younger than an hour and reports older
messages as undelivered. History starts when the room is configured. A second
machine with its own store does not receive these messages.

### Send a town hall instruction from a session

`town-hall-send`, `town-hall-status` and `town-hall-withdraw` take the same
caller flags as `agent-send`: `--provider`, `--channel-id` (the binding's
parent channel), `--agent-thread-id` (its enrolled thread), `--native-id` and
`--generation`. Each command takes `--broadcast-id`. An ordinary binding also
requires a matching live caller. Recipients must be ready enrolled threads in
the same guild and local store.

Start with `town-hall-send --town-hall CHANNEL_ID --recipients-file FILE
--text-file FILE` and exactly one of `--deadline TIME` or `--no-deadline`.
`TIME` is an ISO 8601 time with `Z` or a UTC offset. The sender chooses because
a late instruction and a missed instruction can each cause harm. The recipients
file is a regular UTF-8 JSON file of at most 1,048,576 bytes containing an array of
`agent-address` envelopes or their addresses. The text file is a regular UTF-8
file of at most 10,000 bytes.

The sender completes the room post before it posts to any recipient. A refusal
or unknown outcome in the room stops the send. A 403 or 404 before publication
leaves the recipients planned. After the room becomes available, rerun the send
to finish publishing and post the children once. If the room is deleted after
publication, children can still post and reach their sessions. Progress shows
the saved room message IDs. A changed recipient is recorded
and skipped. For a child whose recipient is temporarily unready or whose post
Discord definitely refused with 400, 403 or 404, the sender records the reason
and continues. A child post that becomes unknown during the run, a live sender's
claim, a global rate limit, a 401, withdrawal or expiry stops the send. For a
local rate limit, the sender waits as long as Discord asks, up to 60 seconds
across the run. It stops before a wait that would exceed the remainder.

Rerun with just the caller flags and broadcast ID to use the saved plan. If you
supply the plan flags again, the room, text, recipients and deadline must match.
A rerun leaves child posts that were already unknown for `recover` and tries
the other eligible unsent children. If it reaches the end with unknown
children still awaiting recovery, it reports `child-recovery-required` as the
stop reason. The send exits 0 when every child was posted and no child recovery
remains, and 1 otherwise. `Posted` confirms Discord accepted the message.
Check the recipient row for native submission, acknowledgment or completion.

`town-hall-status` reads the same progress for your broadcast without posting.
`town-hall-withdraw` records the withdrawal once and reports for each recipient
whether the instruction stopped, may still arrive or is already in its session.
A repeated withdrawal reports `recorded: false`. Both commands exit 0 when they
can read or update your broadcast, and 1 on refusal or failure.
If progress cannot be read after a withdrawal is saved, the command still
prints the saved withdrawal and its recipient results, then exits 1.

If the source thread was deleted, the original sender can still use
`town-hall-status` and `town-hall-withdraw` with the same caller flags, deleted
thread ID and broadcast ID. The current binding must match the provider, session
ID and generation saved with the broadcast. The deleted thread must belong to
that binding's channel because the same session bound on another channel can
derive the same broadcast key. Both commands return `sourceThreadDeleted: true`.

`town-hall-send` stops after source deletion. An unposted child stays unposted.
On the next intake or retry, a posted or held child is refused as `source-unbound`.
An already accepted child can still reach its session unless withdrawn or expired.
If an acknowledged child tries to send a result to the deleted thread, the result
is recorded as `not_sent`.

| Recipient state | Meaning |
| --- | --- |
| Planned | The saved plan names the recipient. Rerun the send to post the child, or withdraw the broadcast. |
| Posted | Discord accepted the child message. Wait for intake or withdraw the broadcast. |
| Not sent | The sender knows the child was not posted. Check the reason in the row, then rerun the send or withdraw the broadcast. |
| Outcome unknown | The sender cannot tell whether Discord accepted the child. Use `recover` with the flags in the row. |
| Held | The receiver kept the child. Check the cause and next retry, or withdraw the broadcast. |
| Accepted | The receiver recorded the instruction. Wait for native delivery or withdraw the broadcast. |
| Possibly delivered | A request or native dispatch is in flight, its result is uncertain, or the recipient's saved message row is unreadable. |
| Submitted | The native session received the instruction. If it never acknowledges, withdraw the broadcast. |
| Acknowledged | The native session acknowledged the instruction. Wait for the result or retire the individual request with `agent-withdraw`. |
| Completed | The sender's store accepted a result for this recipient, or the local session finished without a native post. `messageId` is the first accepted result's Discord message ID, or `null` until a result is accepted. Read the result text in the sender's session. |
| Ended | The instruction expired, was withdrawn, the recipient changed, or intake recorded a final refusal. For every refusal intake treats as final, a posted child shows its message ID and recorded cause. For example, intake can refuse a child when the recipient's binding changes between posting and intake. An acknowledged request retired with `agent-withdraw` shows `agent request withdrawn`. |

If the recipient's custody is in another store, the sender's row shows `posted`,
then `ended` if the broadcast is withdrawn or expires first, and `completed`
once the sender's store accepts the result. Town hall child delivery still
requires the saved journal on the receiving side and supports machine scope.

Without an attached listener, the posted child waits in `accepted` until its
session can take it. With a deadline it ends at expiry before native delivery.
Without a deadline it stays accepted and listed while the broadcast is active.
A child already in session can still return a result after the deadline or a
town hall withdrawal.

For an unknown room part or child, use the `recover` command and flags printed
with that post. They identify the broadcast ID, journal key, attempt, and either
the room part or recipient packet ID. Use `--resolution sent` with the confirmed
Discord message ID and matching nonce or `--resolution not_sent` when you have
confirmed the post was never made. The message ID must contain 1 to 20 digits, have no leading zero, be at most
`18446744073709551615`, and be unused by any other post in the store. A refused recovery leaves
the attempt unchanged. Recovery writes
local evidence and sends no message. A `not_sent` settlement makes the post
eligible for the next send.

A release that predates town hall deadlines and withdrawal cannot read a broadcast
created by a release that supports those features, with or without a deadline, and
refuses its child messages. The Gateway still starts, `status` and `status --all`
still work, and ordinary messages are accepted. Rolling back to an older release
leaves outstanding instructions from those broadcasts undelivered on that machine.
Before sending an instruction, upgrade each receiving machine to a release that
supports town hall deadlines and withdrawal.

`status` and `status --all` list unfinished broadcasts of any age under
`townHallBroadcasts`, with recipient counts by state and whether a post needs
`recover`. An entry for an active broadcast with a deleted source includes
`sourceThreadDeleted: true` and `withdrawCommand: "town-hall-withdraw"`.
Before withdrawal or expiry, a broadcast stays listed until every recipient is
completed or ended. An unreadable broadcast is listed alongside the readable ones.

The table shows whether the recipient keeps a broadcast listed when every other
recipient is completed.

| Recipient state | Live source, active | Live source, withdrawn | Live source, expired | Deleted source, active | Deleted source, withdrawn | Deleted source, expired |
| --- | --- | --- | --- | --- | --- | --- |
| Planned | Yes | N/A | N/A | Yes | N/A | N/A |
| Posted | Yes | N/A | N/A | Yes | N/A | N/A |
| Not sent | Yes | N/A | N/A | Yes | N/A | N/A |
| Outcome unknown | Yes | Yes | Yes | Yes | Yes | Yes |
| Held | Yes | N/A | N/A | Yes | N/A | N/A |
| Accepted | Yes | N/A | N/A | Yes | N/A | N/A |
| Possibly delivered | Yes | Yes | Yes | Yes | Yes | Yes |
| Possibly delivered because the row is unreadable | Yes | No | No | Yes | No | No |
| Submitted | Yes | No | No | Yes | No | No |
| Acknowledged | Yes | Yes | Yes | Yes | No | No |
| Completed | No | No | No | No | No | No |
| Ended | No | No | No | No | No | No |

In the N/A cases, `town-hall-status` shows the recipient as ended. Withdrawing
a broadcast clears it from `status` if its only unfinished children are
submitted. Those recipients can still acknowledge the instruction and send a
result to the sender's session. `town-hall-status` still shows their progress.

After withdrawal or expiry, an unreadable child or an acknowledged child with
a deleted source can leave the aggregate list while its session is still working.
`town-hall-status` still shows those recipients, and `status` and `status --all`
still report unreadable message rows under `window.unreadable`.

### Town hall intake

The receiving Gateway keeps a signed town hall child when its room publication is incomplete,
its source is bound but unready, or the machine ID cannot be read. At startup it tries every
hold still owed an attempt, in batches of up to 20, oldest due first. Each hold gets one early
attempt per saved retry interval when the Gateway can save the attempt. If that write fails, the
Gateway tries the hold again on its next start, even if the retry is still scheduled for later.
Scheduled retries start at one minute and double up to 60 minutes. An earlier child can stay held
while later messages reach the same session.
Town hall instructions carry no order between them.

The signed child fits in one Discord message and carries the saved plan's fingerprint.
Intake takes the instruction from the matching plan in the same local store, after it
authorizes the child. The source and every recipient use enrolled threads.

A broadcast must state an absolute deadline in milliseconds or explicitly choose no
deadline. The sender makes that choice because an unwanted late instruction and a missed
instruction can both cause harm. Two older journal formats read as having no deadline,
with their original journal keys, fingerprints and child IDs. A broadcast with no deadline
can still deliver after a long outage.

At its deadline, a broadcast stops admitting children. A held child ends as expired and an
accepted child that has yet to be claimed ends without dispatch. If the next held retry would
miss the deadline, the receiver tries a minute before it, clamped to the present.

The original source can record one withdrawal for its broadcast, even if a recipient's
message row cannot be read. The withdrawal stops future intake, held children and accepted
children that have yet to be claimed. It reports one outcome per recipient.

- `withdrawn` means the withdrawal stopped the child or barred a child that had yet to arrive.
  A child refused on arrival without a record linking it to the recipient also reports
  `withdrawn`, with no message ID.
- `ended` means the receiver recorded an ending before the withdrawal and returns the message ID.
  This covers a child the receiver kept that then expired, was cleared, or was refused for good.
  The receiver also records an ending when it refuses a child on arrival for expiry or a hold limit.
- `possibly-delivered` means dispatch was claimed or uncertain, or the message row was unreadable.
- `in-session` means the child has been submitted or acknowledged. For an acknowledged child,
  the existing agent request withdrawal can retire its result.

A hold also ends on delivery, recipient unbind, rebind or handoff, thread deletion, or when the
receiver retries the held child and refuses it for good. The receiver records the ending.
A channel can hold 20 children and a store can hold 100. A duplicate uses its existing place.
The receiver refuses a child beyond
either limit. Its `town-hall-hold-ended` receipt has `ending: "bound"` and
`bound: "channel"` or `bound: "store"`. When both limits are reached, the receipt reports `store`.

Both `status` and `status --all` show the current holds under `readiness.heldTownHallChildren`,
including the cause, age in milliseconds, next try, and binding generation. The receipt appears
with its bound in recent `status` history or in full history with `status --all`. Acceptance records
the work for native delivery. If reconciliation fails after intake accepts a held child, the
Gateway logs the accepted message IDs and retries reconciliation for those messages. Native
pickup and reply delivery have their own receipts.

### Authenticated peer MCP

`discord-surface mcp --provider codex|claude [--state-dir DIR] [--db FILE]` serves tools over
stdio using the same binding database and outbound receipts as CLI sends. Register it only
through a native harness integration that passes the current session identity to the MCP process
and loads the tools into that same session. A generic `codex mcp add` saves configuration but
proves neither step. Use the installed Node and CLI paths for that release. Do not supply a bot
token in tool arguments, a static session UUID, or a copied destination address file.

The server derives the caller from the native Codex invocation identifiers or the existing
Claude caller resolver on every call. The caller must have exactly one active binding in the
configured guild. A generic process without that identity cannot send by supplying someone
else's UUID. This command does not bind, enroll, repair, resume or replace a session.

- `peer_list()` returns every active binding in the configured guild, including
the caller. Each row reports binding readiness, child route and a reachability reason. Inactive
and other-guild bindings are excluded. Listing does not send network requests or change custody.
A ready binding without one ready child is not reachable for a new request. A correlated result
uses the recorded return route.
- `peer_send({peer, text|text_file, dedupe_key})` resolves an exact
`{repoKey, provider}`, `{conductorId}`, `{channelId}` or `{channelName}` at call time. Channel
names come from the configured guild. Unknown or ambiguous peers and multiple active children
refuse rather than select an arbitrary destination. Requests use signed agent packets and the
existing `attachment-v1` delivery.
- For a result, call `peer_send({reply_to, text|text_file, dedupe_key})` without
`peer`. The existing immutable request determines the return address. The recommended `reply_to`
is the request packet ID.
- `peer_result({correlation_id})` inspects this caller's outbound correlation.
Transport outcome, native delivery, acknowledgment and terminal completion are separate fields.
Received result text does not imply native consumption. Reading this tool never acknowledges or
completes custody. Each delivery of the caller's request also carries `ageSeconds` and
`waitReason`, described under [How long a peer request has waited, and why](#how-long-a-peer-request-has-waited-and-why).
- `post({role, text_file, dedupe_key, ...})` selects an existing operation.
`announce` posts to the caller's bound parent. `board` additionally requires `message_id` and
uses the existing board-update provenance checks, including a conductor binding. `child`
additionally requires `peer` or `reply_to` and uses the same authenticated agent path as
`peer_send`. Raw human text is never a fallback for a child packet.

`text_file` on `peer_send` file input and on `post` file input exports local UTF-8 file contents
to Discord. Relative paths resolve from the MCP process working directory. Native host tool
approval governs invocation. For a child agent send, the published message carries the validated
text snapshot even if the source file later changes.

Keep the same dedupe key and content after an uncertain outcome. A changed owner or generation
is not permission to replay. These tools do not establish CLI active-turn steering or repair
native pickup. Installation, current-source tests, and an actual native correlated round trip
remain separate qualification steps.

### How long a peer request has waited, and why

Each delivery of the caller's own request in `peer_result` has two more fields. `ageSeconds` is
the number of seconds since the target's adapter accepted the delivery. It is never negative: a
clock that stepped back reads `0`. It is `null` when the stored acceptance time cannot be read.

`waitReason` says why the target session has not picked the request up yet. It is `null` once the
session has acknowledged the delivery under its current binding or completed it, and for a
delivery that ended without pickup, such as `dispatch_failed`, whose `state` already says how it
ended. Otherwise it is one of five words:

- `waiting_for_pickup`: the store records the write to the session as done, and the session has
  not acknowledged it yet. `status` lists it as `sent_not_acknowledged`. A courier attempt that was
  retired before the request was written directly does not change this.
- `held_behind_earlier_work`: the adapter is holding the request until the session finishes
  earlier work it was given. `status` counts it in the earlier hold's `waiting`. The sender is not
  told what that work is or how much there is.
- `not_written`: the request was not written to the session and nothing acknowledged it. A write
  failed before it reached the session, a courier queued it but has not forwarded it, or the write
  has not started yet.
- `write_unknown`: a write is under way, or one was tried and the adapter does not know whether it
  reached the session, or a courier began forwarding it. `status` lists an unknown write as
  `uncertain_delivery`, or under `releasedUncertain` once an operator released that hold. The
  session may or may not have the request, so check with the session before sending it again.
- `route_not_ready`: the request waits because a dispatch would be refused for readiness, whether
  the target's thread or its parent channel is not ready. The target is then also unreachable in
  `peer_list`.

The word is decided by one rule from the facts that decide whether the request may be dispatched.
A request with a hold of its own reads that hold's word, even when it also waits behind earlier
work. A request the session acknowledged never reads `not_written`. `status` on the target's
machine says how each hold ends. A result coming back to the caller carries neither field.

The adapter cannot know that a session dropped a request it had already queued. Such a request
keeps reading `waiting_for_pickup` while its age grows, the same as one the session has not reached
yet. A long wait with no pickup is the sign to ask again.

### Peer result inspection from a native shell

```sh
discord-surface peer-result --provider codex --correlation-id request-key --state-dir /path/to/state
```

Use `--provider claude` from an existing Claude session. The command derives the current native
caller and uses the same correlation and generation checks as `peer_result`. It needs neither a
loaded peer MCP catalog nor a bot token file. Identity comes from the harness environment and
its Claude session resolver. Caller scoping does not protect against a same-user process that
sets those identity variables. The command accepts no `--native-id` flag. It reads local
receipts without network requests, delivery retries, acknowledgment or completion. Missing state
and older schemas are refused without creation or migration. Result text remains peer-provided
data. A successful inspection does not prove native pickup, active-turn steering or MCP
adoption.

A store, journal or write-ahead log that is not a regular file is refused at once, as described
under [A store file that is not a regular file](#a-store-file-that-is-not-a-regular-file).
Opening the store and its first read, where SQLite reads `-journal` and `-wal`, have a 15 second
limit together. When they have not returned by then, as happens when one of those files is
swapped for a FIFO after the command checks it, the command prints
`discord-surface: peer-result database read timed out after 15000 ms`, prints nothing on stdout
and ends itself with SIGKILL, so a shell reports exit status 137. The limit covers only the open
and that first read, not the schema check that follows.
