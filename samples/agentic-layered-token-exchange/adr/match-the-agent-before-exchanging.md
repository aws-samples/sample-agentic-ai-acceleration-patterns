<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Match the agent before exchanging

- Status: Proposed
- Date: 2026-12-08
- Deciders: Dave Roberts (Partner Solutions Architect)

## Context
An exchanged token names the agent it was issued to in `act.client_id`. Cognito does not bind the token to that actor. Any client that holds the token and has the delegation flag can exchange it with a different actor token, and the new token then names the second agent in `act` with `sub` and `tenant_id` kept. In a replay test, a second agent exchanged a token issued to the first and Cognito issued it. The `may_act` claim is neither written nor checked by Cognito, so it does not help.

## Options considered
### Option 1: Trust Cognito
Cons: a replayed token launders another agent's authority and the audit line names the wrong agent.

### Option 2: Compare the agent token's `client_id` with the inbound `act.client_id` in the interceptor
Pros: closes the replay at the tool ingress, before any exchange; costs two claim reads. Cons: the check lives in the vendor's code, not in Cognito.

### Option 3: Give each agent its own tool-ingress client
Pros: Cognito separates agents by client. Cons: one client and secret per agent, and the exchanging client count grows with the agents.

## Decision
Option 2. The interceptor refuses with `agent mismatch` when the two ids differ, and with `missing token` when either token is absent. An inbound token with no `act` is refused as well, so the check never passes on two missing values.

## Consequences
The check protects the tool ingress only. The agent ingress has no inbound `act` to compare, so it protects itself with the agent map (an agent not declared is refused) and the user's token check. The integration test replays a hop-1 token issued to agent 1 with agent 2's token and must see the refusal and no tool call, and sends the same replay straight to Cognito as a control to show the check is the barrier. Revisit if Cognito binds an exchanged token to its actor.
