<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Accept one token kind at each entrance

- Status: Proposed
- Date: 2026-12-08
- Deciders: Dave Roberts (SA)

## Context
Cognito lets an exchanged token be exchanged again, and every token it issues comes from the same pool and carries the same issuer. An authorizer that checks the issuer and the audience alone accepts more than one kind of token. A hop-1 token (audience `tools`, client the agent-ingress client, all of an agent's scopes) passes a tool's authorizer that checks only the audience. The same hop-1 token, held by the agent, also passes an authorizer on the agent gateway that checks issuer and audience, where the agent interceptor would treat it as a user token and mint a token for another declared agent. An HTTP API JWT authorizer matches `aud` or `client_id`, not both. An AgentCore Gateway's JWT authorizer can limit the allowed clients but cannot check `act` or `aud` (spike S-5, 2026-12-08).

Decision drivers: a token must be useful at one entrance only (P-9); each receiver must check its own kind rather than trust the sender (P-6); the check must be testable with a refusal and a positive control.

## Options considered
### Option 1: Rely on issuer and audience
Cons: the agent skips the interceptor, the agent match and the one-scope rule by calling a tool directly, and can call the agent gateway with an exchanged token.
### Option 2: Each entrance checks the kind of token it takes
The agent gateway takes a sign-in token: its authorizer admits only `client_id` values in `signInClientIds` (its `allowedClients`), and the agent interceptor checks the client again and refuses any token with `act` or `aud` and any `token_use` other than `access`. The tool gateway takes a hop-1 token (authorizer: client = the agent-ingress client, audience `tools`). The tool takes a hop-2 token: `client_id` the tool-ingress client, `act` present, one tenant, the scope claim exactly its one scope. Pros: a token valid at one entrance is refused at the others; in S-5 a swapped token was refused by the gateway authorizer (403) or, with the exchanging client also allowed, by the interceptor (`already exchanged`) with no Runtime call. Cons: the agent gateway splits its check between the authorizer and the interceptor, and the tool carries code the authorizer cannot express.
### Option 3: Make the tool reachable only by the gateway
Pros: the direct path is closed in the network. Cons: not a substitute for the token checks; some services cannot restrict the caller; the check is the part that travels with the pattern.

## Decision
Option 2. The sample relies on no network restriction at the tool. The agent's Runtime is closed to direct calls by its resource policy, not by token checks; the resource policy closes the data plane only, and is tested for one Admin role and a bearer token (spec P-11, threat T-34) (ADR [use-iam-inbound-auth-on-the-runtime-with-a-gateway-only-policy](./use-iam-inbound-auth-on-the-runtime-with-a-gateway-only-policy.md)). Each check is a unit test and an integration step: a hop-1 token straight to a tool, an exchanged token at the agent gateway, a token from a client outside `signInClientIds`, and the target fallback token at a tool, each refused with no output, each after a positive control.

## Consequences
`signInClientIds` is a required prop. The tool's checks stay in the tool (P-6). A deployment with several sign-in clients lists them all. The gateway's 403 text is the same for a wrong pool, an expired token and a client outside the list. Integration step 16 holds the decision in place, including the agent token and the fallback token at the agent gateway. Revisit if the HTTP API authorizer can require both `aud` and `client_id`, or if Cognito exposes the token's origin in a claim.
