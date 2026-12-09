<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# ADR-0006: Join audit lines on the token identifier

- Status: Proposed
- Date: 2026-12-08
- Deciders: Dave Roberts (SA)

## Context
An auditor needs, for every tool call, the agent, the user and the tenant. In a chain of exchanges each token keeps `sub` and `tenant_id` but carries only the actor of its own hop in `act`; `act` does not nest, so no token holds the whole chain. Every token carries its own `jti`. AWS CloudTrail does not show the contents of JWT claims, so it cannot name the agent.

Decision drivers: a tool call must trace back to the user's sign-in (P-7); the record must hold no token content; the record must come from verified claims, not request fields; the join must work across components and log groups.

## Options considered
### Option 1: Rely on the last token alone
Pros: no logging beyond the tool. Cons: the tool's token names the agent only because the interceptor passed the agent as the actor; nothing shows the earlier hops or ties the call to the sign-in.
### Option 2: One audit line per hop with the `jti` received and the `jti` issued
Pros: following `jti` values links a tool call to the agent interceptor's line and to the user's sign-in token; works across components and log groups; holds no token content. Cons: three log groups to query; the join is a query, not a stored relation.
### Option 3: A trace id passed in a header
Pros: standard tooling. Cons: the header is caller-supplied and can be dropped or forged; the `jti` comes from the issuer.

## Decision
Option 2. Each hop writes one JSON line (fields in specification §6.2) with `process.stdout.write`, so the fields are top-level under the Lambda JSON log format. The sample ships a saved Logs Insights query that joins the three groups on `jti`. The tool logs the decision too, so a refused call is also on record.

## Consequences
The vendor's logs are the record of who acted; the README says CloudTrail is not. The chain starts at the user's `jti`, which the agent interceptor logs as `jti_in`, so the sign-in event is found by the pool's own logs only when the vendor keeps them. Log lines hold identifiers only, never tokens or claims beyond the audit fields. The agent interceptor's line also carries the derived session id (a hash, never the conversation id), so a session can be followed; the platform's own refusal of a pinned-session reuse is not in the sample's logs. Integration step 14 holds the decision in place: the saved query joins the three groups on `jti` back to the user's token and every refusal has a line; a unit test fails on any `eyJ` string in a captured line. Revisit if the issuer gains a claim that carries the chain.
