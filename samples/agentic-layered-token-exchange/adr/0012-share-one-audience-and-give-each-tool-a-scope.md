<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# ADR-0012: Share one audience and give each tool its own scope

- Status: Proposed
- Date: 2026-12-08
- Deciders: Dave Roberts (SA)

## Context
An exchanged token holds scopes for one audience, a registered resource server. In a chain of exchanges, only the first, from the user's token, can choose the audience. An exchange of an exchanged token can keep or reduce scopes inside its audience and cannot change the audience: asking for another audience fails with "Requested scopes are not permitted for this subject token". The omitted-`Scopes` behaviour is stated once, in the specification §6.3. The agent gateway exchanges first and the tool gateway exchanges second, so the tool gateway cannot give each tool its own audience.

Decision drivers: the tool gateway must narrow without going back to the user's token (P-1); a tool must still refuse another tool's token.

## Options considered
### Option 1: One audience, one scope per tool
All tools share the audience `tools`; each has a uniquely named scope (`tools/reports.read`). Pros: works with a two-hop chain; the narrowing at the tool gateway is a scope reduction, which Cognito allows. Cons: a tool cannot rely on `aud` alone to refuse another tool's token; it must check its scope.

### Option 2: One audience per tool, exchanged at the agent gateway
The agent gateway exchanges once per tool from the user's token, each with that tool's audience; the agent holds one token per tool. Pros: `aud` alone separates tools, which an MCP server that must refuse tokens not issued for it needs. Cons: N exchanges at the agent gateway per invocation; the tool set is fixed at the first hop; the tool gateway cannot refine a token for another audience.

### Option 3: One audience per tool, exchanged at the tool gateway from the user's token
Pros: same separation as Option 2 with exchange late. Cons: the user's token must reach the tool gateway, which breaks P-1.

## Decision
Option 1. It is the only option that keeps the user's token at the agent gateway and narrows again at the tool gateway. The specification states the limit as a Known limitation and offers Option 2 as the variant for tools that are separate MCP servers. The `audience` prop lets a consumer run that variant.

## Consequences
Every tool checks `aud` is `tools` and that the token's scope claim is exactly the one scope the operation needs, with the client and `act` checks of P-6. Scope names are unique across the deployment (validated at synth), because the scope is the only thing that tells tools apart. The Cognito behaviour is checked in each integration run, so a change by Cognito shows as a failed step. Revisit if Cognito lets a later exchange change the audience.
