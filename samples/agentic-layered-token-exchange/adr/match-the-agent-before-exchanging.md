<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Match the agent before exchanging

- Status: Proposed
- Date: 2026-12-08
- Deciders: Dave Roberts (SA)

## Context
An exchanged token names the agent it was issued to in `act.client_id`. Cognito does not bind the token to that actor. Any client that holds the token and has the delegation flag can exchange it with a different actor token, and the new token then names the second agent in `act` with `sub` and `tenant_id` kept. In a replay test, a second agent exchanged a token issued to the first and Cognito issued it. The `may_act` claim is neither written nor checked by Cognito, so it does not help.

The agent's token travels in the `x-agent-token` header. The agent receives it from the agent interceptor in a custom header, never from its own secret (ADR [pass-the-exchanged-token-and-the-agent-token-in-custom-headers](./pass-the-exchanged-token-and-the-agent-token-in-custom-headers.md)), and presents it to the tool gateway. The gateway's authorizer validates `Authorization` only, so the header is unverified when it reaches the interceptor. On a cache miss Cognito validates the token as the actor, so a forged one fails. On a cache hit there is no Cognito call, so a forged token with the right `client_id` would pass a comparison of claims alone.

Decision drivers: the audit line and the tool's `act` must name the agent that really acted (P-4); a forged or replayed token must fail on a cache hit as on a miss; the check must not cost an extra call to Cognito.

## Options considered
### Option 1: Trust Cognito
Cons: a replayed token launders another agent's authority and the audit line names the wrong agent.

### Option 2: Verify the agent token, then compare its `client_id` with the inbound `act.client_id`, in the interceptor
The interceptor verifies the agent token itself against the pool's keys (signature, `iss`, `exp`, `token_use` `access`, a `client_id` that is a declared agent client), and only then compares. Pros: closes the replay and the forgery at the tool gateway, before any cache read or exchange; costs a signature check and two claim reads. Cons: the check lives in the vendor's code, not in Cognito.

### Option 3: Give each agent its own tool-ingress client
Pros: Cognito separates agents by client. Cons: one client and secret per agent, and the exchanging client count grows with the agents.

## Decision
Option 2. The interceptor refuses with `invalid agent token` when verification fails, with `agent mismatch` when the two ids differ, and with `missing token` when either token is absent. An inbound token with no `act` is refused as well, so the check never passes on two missing values. Verification and the match run before the cache is read.

## Consequences
The check protects the tool gateway only. The agent gateway has no inbound `act` to compare; it protects itself with the agent map and the exact path match (an agent not declared is refused) and by accepting sign-in tokens only (ADR [accept-one-token-kind-at-each-entrance](./accept-one-token-kind-at-each-entrance.md)). A unit test refuses a forged agent token with a warm cache. Integration step 9 holds the decision in place: it replays a hop-1 token issued to agent 1 with agent 2's token and must see the refusal and no tool call, sends the same replay straight to Cognito as a control to show the check is the barrier, and repeats the replay with a forged token after a legitimate call warmed the cache. Revisit if Cognito binds an exchanged token to its actor.
