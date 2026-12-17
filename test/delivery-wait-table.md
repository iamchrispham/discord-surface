# Delivery wait table for issue 303

`peer_result` gives each delivery of the caller's own request a `waitReason`. One rule decides it, `deliveryWaitFor` in `src/state/delivery-wait.js`, from facts the store keeps. `test/delivery-wait-table.test.js` walks every combination of the stored facts below, 5376 in all: 2328 real combinations and 3048 impossible ones. It checks the invariants at the end of this page on each real combination. Impossible combinations are skipped and not counted as covered. A fact or message state added later joins the walk, and a word it makes false fails the test.

## Stored facts

| Fact | Values | Where the store keeps it |
| --- | --- | --- |
| Message state | every `MESSAGE_STATES` value | the message row |
| Binding | current, moved | `currentMessageBinding(message).current` |
| Acknowledged | yes, no | the native acknowledgment receipt for the message's generation |
| Parent channel ready | yes, no | the binding's readiness |
| Route ready | yes, no | the delivery route's readiness from `getMessageRoute` |
| Failed write recorded | yes, no | a not-submitted receipt, which `status` lists as `not_submitted` |
| Behind earlier work | yes, no | `status` counts the delivery in an earlier hold's `waiting` |
| Courier history | none; queued; forward claimed; retired, then a direct dispatch that is none, under way, written or not written | the latest courier attempt's delivery status, and the message state for the direct dispatch after a retired attempt |

A write under way is the `dispatching` state: `claimDispatch` sets it before the provider writes. A dispatch is refused for readiness only while the binding is current, because `claimDispatch` checks authorization first. A retired courier attempt returns the message to `accepted`, so a later `submitted` state records a later direct write.

## Impossible combinations

| Reason | Combinations |
| --- | --- |
| A route reads ready only while its parent binding is ready (`routeReady` in `src/state/thread-enrollment/handlers.ts`) | 1344 |
| Retired with no direct dispatch: retirement returns the message to `accepted`, and only a dispatch or a rejection moves it on, so the state is `accepted`, `rejected` or `dispatch_failed` | 432 |
| Retired, then a direct write under way: that is the `dispatching` state | 528 |
| Retired, then a direct write recorded: the message is `submitted` or in a state only a write reaches | 240 |
| Retired, then a direct dispatch that did not write: the message is `accepted` with its not-submitted record, or `dispatch_failed` | 504 |

## Rule, first match wins

| Facts | Word |
| --- | --- |
| state is not `accepted`, `dispatching`, `uncertain` or `submitted` | `null` |
| acknowledged under the current binding | `null` |
| courier forward claimed, or state `uncertain` or `dispatching` | `write_unknown` |
| state `submitted`, no courier attempt queued and unforwarded | `waiting_for_pickup` |
| state `submitted`, courier attempt queued and unforwarded, not acknowledged | `not_written` |
| state `submitted`, courier attempt queued and unforwarded, acknowledged under a binding that moved | `write_unknown` |
| state `accepted`, acknowledged under a binding that moved | `write_unknown` |
| state `accepted`, dispatch refused for readiness | `route_not_ready` |
| state `accepted`, failed write recorded | `not_written` |
| state `accepted`, behind earlier work | `held_behind_earlier_work` |
| state `accepted`, otherwise | `not_written` |

A retired or guard-refused courier attempt is not a fact of the rule: it says nothing about a write made after it, so the message state decides.

## Invariants checked on every real combination

Each one reads the stored facts, not the rule's own fact reader.

1. State `submitted`, not acknowledged under the current binding, and no courier attempt queued or claimed, reads `waiting_for_pickup`, and only that combination does. A retired courier attempt does not change this.
2. `not_written` only for a request nothing acknowledged, with no claimed courier forward, that is `accepted`, or `submitted` with its courier attempt queued and unforwarded.
3. For an `accepted` request not acknowledged under the current binding and with no claimed courier forward, `route_not_ready` exactly when a dispatch would be refused for readiness: the binding is current and the parent channel or the route is not ready. `claimDispatch` refuses a claimed forward before it reads readiness. No other state reads `route_not_ready`.
4. State `dispatching` or `uncertain`, or a claimed courier forward, reads `write_unknown` unless the request was picked up or ended.
5. State `submitted` with its courier attempt queued and unforwarded, and nothing acknowledged, reads `not_written`.
6. No word exactly when the state is not `accepted`, `dispatching`, `uncertain` or `submitted`, or the request was acknowledged under the current binding.
7. A request with an acknowledgment never reads `not_written`.
8. `held_behind_earlier_work` only for an `accepted` request behind earlier work.
9. Every word is one of the five in `DELIVERY_WAIT`, and the real combinations reach all five.
