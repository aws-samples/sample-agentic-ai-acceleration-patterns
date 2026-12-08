<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Accept one token kind at each entrance

- Status: Proposed
- Date: 2026-12-08
- Deciders: Dave Roberts (SA)

## Context
Cognito lets an exchanged token be exchanged again, and every token it issues comes from the same pool and carries the same issuer. An authorizer that checks the issuer and the audience alone accepts more than one kind of token. A hop-1 token (audience `tools`, client the agent-ingress client, all of an agent's scopes) passes a tool's authorizer that checks only the audience. The same hop-1 token, held by the agent, also passes a Cognito authorizer on the agent ingress, where the ingress would treat it as a user token and mint a token for another declared agent. An HTTP API JWT authorizer matches `aud` or `client_id`, not both, and a REST Cognito authorizer given an access token needs method scopes and does not check `client_id`.

## Options considered
### Option 1: Rely on issuer and audience
Cons: the agent skips the interceptor, the agent match and the one-scope rule by calling a tool directly, and can invoke the ingress with an exchanged token.
### Option 2: Each entrance checks the kind of token it takes
The agent ingress takes a sign-in token: `token_use` `access`, `client_id` in `signInClientIds`, no `act`, no `aud`. The tool gateway takes a hop-1 token (authorizer: client = the agent-ingress client, audience `tools`). The tool takes a hop-2 token: `client_id` the tool-ingress client, `act` present, one tenant, the scope claim exactly its one scope. Pros: a token valid at one entrance is refused at the others. Cons: the ingress needs a Lambda authorizer, and the tool carries code the authorizer cannot express.
### Option 3: Make the tool reachable only by the gateway
Pros: the direct path is closed in the network. Cons: not a substitute for the token checks; some services cannot restrict the caller; the check is the part that travels with the pattern.

## Decision
Option 2, with the network restriction of Option 3 where the service supports it. Each check is a unit test and an integration step: a hop-1 token straight to a tool, an exchanged token at the ingress, a token from a client outside `signInClientIds`, and the target fallback token at a tool, each refused with no output.

## Consequences
`signInClientIds` is a required prop. The tool's checks stay in the tool (P-6). A deployment with several sign-in clients lists them all. Revisit if the HTTP API authorizer can require both `aud` and `client_id`, or if Cognito exposes the token's origin in a claim.
