<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# ADR-0014: Use delegation-only exchanging clients

- Status: Proposed
- Date: 2026-12-08
- Deciders: Dave Roberts (SA)

## Context
A Cognito app client opts into token exchange with `ALLOW_TOKEN_EXCHANGE_DELEGATION`, `ALLOW_TOKEN_EXCHANGE_IMPERSONATION`, or both. With an actor token the exchange is delegation and the issued token carries `act`; without one it is impersonation and the token carries no `act`. A delegation-only client refuses an exchange with no actor token. The client also needs an OAuth flow and allowed scopes, or every exchange fails.

Decision drivers: every issued token must name an agent (P-4); a forgotten actor token must fail loudly, not issue a token that looks like the user; a tool applies one rule about `act`.

## Options considered
### Option 1: Delegation only on both exchanging clients
Pros: every token the clients issue carries `act`, so a tool applies one rule: no `act` means the user acted, `act` means an agent did. Cons: the rule holds only while the list of clients with the impersonation flag stays short.
### Option 2: Both flags
Pros: one client can serve user-facing flows too. Cons: a call that forgets the actor token silently issues a token with no `act`.

## Decision
Option 1. The construct sets the flags and exposes no prop to change them. The integration test asserts that each exchanging client refuses an exchange with no actor token.

## Consequences
A deployment has to keep every other client in the pool free of the impersonation flag where those clients can reach a tool; the README's hardening checklist says so. The exchanging clients' secrets sit in Secrets Manager. Integration step 11 and a CDK test (the client flags) hold the decision in place. Revisit if Cognito binds delegation to a registered actor list.
