# Thread retry state table for issue 800

The same state table applies to a delivery HTTP 503, a delivery destination lookup deadline, and a #764 startup history deadline once the retry owns delivery. Before delivery, #764 keeps its existing startup history recovery rules. A retry failure below is a committed failure eligible on that route. Raw 429s on the thread lookup (#811) have their own section at the end. Dispatch evidence after a confirmed 409 (#815) has a separate contract.

An **owner** is the timed entry for one thread and binding generation. The **count** is the number of eligible failures, not interrupted reads or late completions. A **wake** is the finished predecessor's permission to advance this thread immediately. The **observer** belongs to native work once submission starts and stops with the Gateway or loss of message custody. The **timeout record** is the recovery-unavailable diagnostic, not an enrollment marker or dispatch claim. **Queued messages** refers to durable message state and native dispatch order.

| State | Success | Failure | Timeout | Reconnect | Abort | Gateway stop | Unbind | Deletion | Refusal | Late submission | Late answer |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Owner | Release when no queued work needs a retry | Same generation owns each eligible failure | Retain for eligible lookup or remaining waiting messages | Retain delivery owner during interrupted reads or while work is owed | Cancel the pass and keep its owned delivery | Retire the in-memory entry | Retire old binding, including after replacement | Retire without reporting recovery | Retire without reporting recovery | Keep sole native work owner and timed owner for successors | Only current entry can advance its successors |
| Count | No failure charged | Increment once, stop at ten, publish manual command | Eligible lookup or history deadline charges once, delivery wait does not | Preserve the spent budget | Interrupted try spends nothing | No in-memory count survives stop | End old budget with the binding | End budget | End budget | Acknowledgment spends nothing | Completion spends nothing |
| Wake | No leftover wake after delivery drains | Keep scheduled fallback while failure persists | Keep fallback if predecessor has not finished | Carry an ended wake through a stopped destination lookup | Keep the predecessor notification when its pass is stopped | Cancel wake and fallback | Fence old wake from replacement | Cancel wake and fallback | Cancel wake and fallback | Keep fallback until that native work ends | Wake its successors immediately, even with unrelated recovery outstanding |
| Observer | Successful pass can retire while a submitted answer is observed | Failed lookup starts none | Keep active observation or started submission; no observer for unsubmitted successors | Keep live submission and answer observation across reconnect | Keep native work already started; waiting messages do not start under aborted pass | Cancel active observation and prevent queued starts | No old work may post to a replacement | No old work may post to a deleted thread | No retry starts observation for the refused thread | Start observation live even if the old pass has ended | Post one answer and release observation |
| Timeout record | No false record | No record from a failed lookup for an undispatched message | No record for an undispatched successor; leave in-flight dispatch claim intact | Do not create a record just because transport disconnected | Do not create a record on a stopped lookup | Do not create a record for queued work | Never-dispatched accepted work can retire as not executed | Preserve custody without adding a timeout record | Preserve custody without adding a timeout record | Keep dispatch evidence without manufacturing a timeout record | Keep waiting successors free of false records |
| Queued messages | Dispatch and reply once, in order | Keep accepted custody after the tenth failure | Keep each waiting successor accepted until a live try or valid retirement | Keep IDs and order, advance without waiting a minute once the destination is available | No dispatch from stopped lookup; late result cannot duplicate it | Preserve accepted and submitted rows for ordinary startup recovery | Release only after unresolved custody is settled and keep old and new generations separate | Do not submit or reply on the deleted route | Do not submit or reply on the refused route | Persist and post the late acknowledgment's answer once | Send each waiting message once and in order |

A real reconnect exercises pass abort without shutting down native work. The abort column also checks an old lookup settling after the reconnect. Deletion is exercised before dispatch and while an observer is active. Late submission is exercised after reconnect and after the delivery deadline. A failed reply after the fallback lets waiting successors advance. Gateway stop refers to process lifecycle, even when transport was still ready.

## Reply completion by predecessor origin and part count

Run each row on all three retry routes, once with the first send released before the pass expires and once after. The fixture uses the Discord SDK's per-channel request queue with simulated HTTP responses.

| Where the predecessor started | Reply parts | Before the deadline | After the deadline |
| --- | --- | --- | --- |
| Live in the timed pass | One | Keep successors accepted while the send is pending | Keep the fallback and wake successors as soon as the send settles |
| Live in the timed pass | Several | Post every part before starting a successor | Keep the fallback and wake after the last part settles |
| Submitted before the timed pass | One | Join the existing work and keep successors accepted while it sends | Keep the fallback and wake when the existing send settles |
| Submitted before the timed pass | Several | Join the existing work and post every part first | Keep the fallback and wake after the existing work posts its last part |
| Resumed from the store | One | Observe once and keep successors accepted while the send is pending | Keep the fallback and wake when the resumed work finishes its send |
| Resumed from the store | Several | Observe once and post every part before starting a successor | Keep the fallback and wake when the resumed work posts its last part |

Each scenario checks the same six state rows above. The pass retains one owner while successors wait, spends no failure on the delivery wait, adds no timeout record for that wait, and posts each reply once. A pass that expires leaves the active delivery in the existing native work map. When the full delivery settles, the thread's next attempt runs within 999 simulated milliseconds, ahead of the fallback.

The part count and predecessor origin affect an active reply turn. Lookups that fail before any reply turn still use the failure and custody rows above.

Each route also starts a multipart send before the timed pass opens, so the walk covers work already in the `replying` state when reconciliation selects its candidates.

## Rate limits on the thread lookup (#811)

Invariant: the timed retry keeps a thread after a 429 only where it can finish the work itself. It reaches waiting messages in the order the session dispatches them, no other reader takes the thread during a wait a 429 named, and when it ends the printed `recover` command takes the thread back as it does after ten failed tries. The wrong answer is a thread the timed retry keeps that nothing can finish.

Where the code decides each part:

| Part | Decided at |
| --- | --- |
| A first 429 spends no try, a repeated one spends a try | `src/discord/thread-deadline-retry.js:242`, marker kept at `src/discord/thread-enrollment.ts:519` |
| The next try waits for the later of the schedule and the named wait | `src/discord/thread-deadline-retry.js:71` |
| A timed pass reaches messages in dispatch order | `src/discord/pending-reconciliation.js:63` |
| Every other reader asks one owner whether the timed retry holds the thread, and a named wait holds it on every route | `src/discord/thread-deadline-retry.js:142`, set at `:67` |
| The printed `recover` clears any retry marker | `src/state/thread-enrollment/handlers.ts:424` |

States, each reached on all three routes above:

- **First 429.** The timed retry owns the thread and waits on its schedule. The last failure was a first 429, which spent no try.
- **Repeated 429.** The timed retry owns the thread and waits for the 300 second wait the 429 named, which is later than its schedule. One try is spent.
- **Ended on a 429.** Ten tries are spent, the last on a 429. Nothing is scheduled and the status shows the `recover` command.
- **Ended on ten failures.** Ten 503s on the delivery routes, ten history deadlines on the start-up route. This row is main's behaviour and passes on main unchanged.

Events:

- **429, 503, timeout, success.** The lookup at the next try answers that way. Once a retry has ended there is no next try, so the operator runs the printed `recover` while the lookup answers that way.
- **Tenth try.** From nine spent tries, a 429 at the next try. Once ended, two hours pass with no try.
- **Bind or unbind elsewhere.** While the 429 still holds, another channel is bound, recovered through the ordinary bind wake, and unbound.
- **Unbind.** The parent channel is unbound during the wait. Once ended, a refused unbind is retried after `recover`.
- **Restart.** The Gateway stops and starts during the wait.
- **Newer message.** A live message arrives during the wait. On the start-up route the older messages are still unread in history.
- **Older message.** A message missed live waits in history behind newer live custody (on the start-up route all of them are in history).

Each cell is tested on every route for four rows. **Owner** is who holds the thread after the event and once everything settles, with any general recovery queued. **Count** is the tries spent and the seconds to the next try after the event. **Reads** are thread lookups after the event, lookups before the first message is dispatched, and history reads. **Delivery order** is what is dispatched and replied, in order, and any unbind result. Messages are 101 to 103, plus 104 for a newer message. D5 is the delivery 503 route, DL the delivery lookup deadline route and S the start-up route. Where a cell matches main, the test passes on main.

### First 429

| Event | Owner after, then settled | Count after | Reads | Delivery order | Against main |
| --- | --- | --- | --- | --- | --- |
| 429 | Timed retry, then none | 1 spent, next in 119 s | 1, 2, 4 | 101 102 103 | Main hands the thread to the general recovery, which delivers in the same order |
| 503 | D5, DL: timed retry. S: general recovery (`thread recovery follow-up`) | D5, DL: 1, next in 119 s | D5, DL: 1, 2, 4. S: 2, 4, 4 | 101 102 103 | As main |
| Timeout | Timed retry, then none | 1, next in 89 s | 0, 1, 4 | 101 102 103 | As main |
| Success | None | None | 1, 1, 4 | 101 102 103 | As main |
| Tenth try | Ended retry | 10, none scheduled | 1, 1, 0 | Nothing until `recover` | Main hands off at the repeated 429 and delivers once the limit clears. Here the retry ends as after ten failed tries |
| Bind or unbind elsewhere | D5, DL: timed retry (its due try runs during the bind and spends one). S: general recovery (`thread enrollment`) | D5, DL: 1, next in 239 s | D5, DL: 1, 2, 4. S: 19, 22, 8 | 101 102 103 | S as main. D5, DL: main hands off at that try |
| Unbind | Timed retry, then none | 0, next in 59 s | D5, DL: 0, 1, 4. S: 0, 0, 0 | D5, DL: refused while work is accepted, then 101 102 103. S: unbound, nothing accepted, nothing dispatched | As main |
| Restart | None | None | 2, 2, 4 | 101 102 103 | As main |
| Newer message | Timed retry, then none | 0, next in 58 s | 0, 1, 5 | 101 102 103 104 | D5, DL as main. On S main never dispatches: it waits on 104 behind unread 101 |
| Older message | Timed retry, then none | 0, next in 58 s | 0, 1, 4 | 101 102 103 | S as main. On D5 and DL main never dispatches: it waits on 102 behind 101 |

### Repeated 429

| Event | Owner after, then settled | Count after | Reads | Delivery order |
| --- | --- | --- | --- | --- |
| 429 | Timed retry, then none | 2, next in 239 s | 1, 2, 4 | 101 102 103 |
| 503 | D5, DL: timed retry. S: general recovery (`thread recovery follow-up`), as a 503 at any try | D5, DL: 2, next in 239 s | D5, DL: 1, 2, 4. S: 2, 4, 4 | 101 102 103 |
| Timeout | Timed retry, then none | 2, next in 209 s | 0, 1, 4 | 101 102 103 |
| Success | None | None | 1, 1, 4 | 101 102 103 |
| Tenth try | Ended retry | 10, none scheduled | 1, 1, 0 | Nothing until `recover` |
| Bind or unbind elsewhere | Timed retry, nothing queued, then none | 1, next in 179 s | 0, 1, 4 | 101 102 103 |
| Unbind | Timed retry, then none | 1, next in 299 s | D5, DL: 0, 1, 4. S: 0, 0, 0 | D5, DL: refused, then 101 102 103. S: unbound, nothing dispatched |
| Restart | None, the wait is discarded | None | 2, 2, 4 | 101 102 103 |
| Newer message | Timed retry, then none | 1, next in 298 s | 0, 1, 5 | 101 102 103 104 |
| Older message | Timed retry, then none | 1, next in 298 s | 0, 1, 4 | 101 102 103 |

Main never reaches this state: it hands the thread to the general recovery at the repeated 429.

### Ended on a 429, against ended on ten failures

Both rows give the same owner, count, reads and delivery order for every event, with one exception noted.

| Event | Owner after, then settled | Count after | Reads | Delivery order |
| --- | --- | --- | --- | --- |
| 429 | `recover` clears the marker, then the general recovery (`thread enrollment`) reads under the limit | None | 15, then D5 and S 18, DL 17, history 8 | 101 102 103 once the limit clears |
| 503 | General recovery (`ordinary-bind follow-up`) | None | 6, then D5 and S 8, DL 7, history 4 | 101 102 103 |
| Timeout | A new timed retry from the recovery deadline, then none | 0, next in 31 s | 0, 1, 4 | 101 102 103 |
| Success | None | None | D5, S: 2. DL: 1. History 4 | 101 102 103 |
| Tenth try | Ended retry | 10 | 0, 0, 0 | Nothing |
| Bind or unbind elsewhere | D5, DL: ended retry. S: general recovery (`thread enrollment`) | D5, DL: 10 | D5, DL: 0, 0, 0. S: 19, 22, 8 | D5, DL: nothing. S: 101 102 103 |
| Unbind | D5, DL: none after `recover`. S: ended retry | D5, DL: none. S: 10 | D5: 2. DL: 1. S: 0. History D5, DL 4, S 0 | D5, DL: refused, `recover` delivers 101 102 103, then unbound. S: unbound, nothing accepted |
| Restart | None | None | 2, 2, 4 | 101 102 103 |
| Newer message, then `recover` | None | None | D5: 2. DL: 1. S: 3 here, 2 after ten failures. History 5 | 101 102 103 104 |
| Older message, then `recover` | None | None | D5: 4. DL: 3. S: 2. History 4 | 101 102 103 |

The exception: a retry that ended on a 429 leaves the thread pending, so a live message is accepted at once, and on the start-up route the recovery that delivers it reads the thread once more. After ten failures the thread is unavailable and the message waits in history until `recover` reads it.

Not covered: a 403 or 404 during a rate-limited wait. The deletion and refusal columns above start from the route failure, not from a 429.
