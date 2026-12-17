# Delivery wait table for issue 303

`peer_result` gives each delivery of the caller's own request a `waitReason`. One rule decides it, `deliveryWaitFor` in `src/state/delivery-wait.js`, from the facts below. `test/delivery-wait-table.test.js` walks every combination of these facts, 3072 in all, and checks the invariants at the end of this page on each one. A fact or message state added later joins the walk, and a word it makes false fails the test.

## Facts and where they come from

| Fact | Values | Source |
| --- | --- | --- |
| Message state | every `MESSAGE_STATES` value | the message row |
| Binding | current, moved | `currentMessageBinding(message).current` |
| Acknowledged | yes, no | `hasNativeAcknowledgment(message)`; with a current binding it is a current acknowledgment, otherwise a stale one |
| Parent route ready | yes, no | the binding's readiness, read by `dispatchRouteNotReady`, the check `claimDispatch` refuses `binding-not-ready` with |
| Delivery route ready | yes, no | the route's readiness, read by the same check |
| Not submitted | yes, no | `status` lists the delivery as `not_submitted`: a write that failed before it reached the session, or a courier attempt |
| Behind earlier work | yes, no | `status` counts the delivery in an earlier hold's `waiting` |
| Courier | none, queued, claimed, retired | the latest attempt's courier delivery status: `queued_unforwarded`, `forward_claimed`, `retired` or `guard_refused` |

A dispatch is refused for readiness only while the binding is current, as `claimDispatch` checks authorization first. A write under way is the `dispatching` state: `claimDispatch` sets it before the provider writes, and the outcome moves it on.

## Rule, first match wins

| Facts | Word |
| --- | --- |
| state is not `accepted`, `dispatching`, `uncertain` or `submitted` | `null` |
| acknowledged under the current binding | `null` |
| courier forward claimed, or state `uncertain` or `dispatching` | `write_unknown` |
| state `submitted`, no courier step | `waiting_for_pickup` |
| state `submitted`, courier queued or retired, not acknowledged | `not_written` |
| state `submitted`, courier queued or retired, acknowledged under a binding that moved | `write_unknown` |
| state `accepted`, acknowledged under a binding that moved | `write_unknown` |
| state `accepted`, dispatch refused for readiness | `route_not_ready` |
| state `accepted`, listed as not submitted | `not_written` |
| state `accepted`, behind earlier work | `held_behind_earlier_work` |
| state `accepted`, otherwise | `not_written` |

## Invariants checked on every combination

1. `waiting_for_pickup` only for a write the store records as done: state `submitted` with no courier step pending.
2. `not_written` only when no write may have happened and nothing acknowledged the request.
3. For an `accepted` request not acknowledged under the current binding and with no claimed courier forward, `route_not_ready` exactly when a dispatch would be refused for readiness, whichever route caused it. `claimDispatch` refuses a claimed forward before it reads readiness, so that request reads `write_unknown`. No other state reads `route_not_ready`.
4. An unknown write, a write under way and a claimed courier forward read `write_unknown`, unless the request was picked up or ended.
5. A courier attempt not yet forwarded reads `not_written` while nothing acknowledged the request.
6. No word exactly when the request was picked up (acknowledged under the current binding) or ended.
7. A request the session acknowledged never reads `not_written`.
8. `held_behind_earlier_work` only for an `accepted` request behind earlier work.
9. Every word is one of the five in `DELIVERY_WAIT`, and the walk reaches all five.
