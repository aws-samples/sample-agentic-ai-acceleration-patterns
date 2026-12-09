<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Exchange the token at every isolation boundary

- Status: Proposed
- Date: 2026-12-08
- Deciders: Dave Roberts (SA)

## Context
An agent that calls tools for a tenant user needs a credential the tools accept. The user's own access token carries every scope the user holds, is accepted by any service that trusts the pool, and does not tell a tool whether the user or an agent acted. The Model Context Protocol authorization specification adds that a server must not accept tokens not issued for it. Amazon Cognito offers OAuth 2.0 token exchange (RFC 8693) on the Essentials and Plus feature plans, with `GetDerivedToken` and the token endpoint's token-exchange grant.

Decision drivers: the agent must not hold the user's full token (P-1); a tool must learn the tenant, the user, the agent and one scope (P-6); the design should need no token-minting service of its own.

## Options considered
### Option 1: Give the agent the user's token
Pros: no exchange, no extra component. Cons: the agent and every tool hold every scope the user holds; a tool cannot tell user from agent; a leaked tool log or memory exposes the full token.

### Option 2: The agent exchanges the token for itself
Pros: one exchange, no gateway logic. Cons: the agent must first hold the user's full token, so the exposure in Option 1 exists inside the agent.

### Option 3: Exchange at each boundary the token crosses
The agent gateway swaps the user's token for a token with the agent's tool scopes; the tool gateway swaps that for a one-scope token. Pros: each component holds the least it needs; each exchange names the agent in `act` and keeps the tenant. Cons: two exchanges on a tool call (one per boundary) against Cognito's rate limit; the two interceptors hold client secrets.

### Option 4: A token-minting service of the vendor's own
Pros: free choice of claims and audiences, no Cognito rate limit. Cons: a signing key and an issuer to run. This is the design `agentic-runtime-isolation` keeps (its ADR-0051), and it fits grants that do not fit in Cognito scopes.

## Decision
Option 3. It is the only option with Cognito as the issuer in which no component holds more than it needs. Option 4 stays the answer for deployments whose grants live in an entitlement store, and the specification says so under "What this sample is NOT".

## Consequences
Easier: one trust anchor (the pool), `act` and the tenant on every token, a tool that can refuse by scope. Harder: the exchange rate limit shapes the tool-call rate (ADR [cache-exchanged-tokens-per-user-agent-and-scope](./cache-exchanged-tokens-per-user-agent-and-scope.md)); client secrets to protect (the two exchanging clients and the agents); the feature plan and the managed login domain become requirements of the consumed pool. Integration steps 5, 6 and 7 hold the decision in place (the claims at the tool, the user's token absent at the agent, one scope per call). Revisit if Cognito lets an exchange change the audience (ADR [share-one-audience-and-give-each-tool-a-scope](./share-one-audience-and-give-each-tool-a-scope.md)) or raises the exchange limit.
