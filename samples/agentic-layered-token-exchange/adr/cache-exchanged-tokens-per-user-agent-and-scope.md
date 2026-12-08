<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Cache exchanged tokens per user, agent and scope

- Status: Proposed
- Date: 2026-12-08
- Deciders: Dave Roberts (Partner Solutions Architect)

## Context
`GetDerivedToken` sustained roughly 10 to 14 requests per second in one test pool before Cognito answered `TooManyRequestsException`, and two clients in the pool did not double the rate in most runs. The limit may be per pool or per account, and its documented value is not on the Cognito quotas page. An exchange on every tool call would cap the tool-call rate of the whole deployment. An exchanged token lives until the earlier of the subject token's expiry and the exchanging client's access-token validity, and has no refresh token.

## Options considered
### Option 1: No cache
Pros: no stale-grant window, no state. Cons: the whole deployment is capped near 10 tool calls per second.
### Option 2: Cache in the interceptor's memory
Key `(inbound jti, agent client id, scope)`; entry dropped one minute before its `exp`; at most 256 entries. Pros: no extra service; the inbound `jti` ties an entry to one hop-1 token, so a cached entry never serves a different user or agent. Cons: one cache per Lambda execution environment, so a burst across environments makes several exchanges.
### Option 3: A shared cache in DynamoDB or ElastiCache
Pros: one exchange per key across environments. Cons: a store holding bearer tokens, with its own encryption, access and cleanup; more to deploy and destroy.

## Decision
Option 2, on by default, off by the `tokenCache` prop. The agent match and the scope lookup run before the cache is read, so a cache hit never skips a check. A refused exchange is not cached. A throttled exchange returns `throttled` to the caller and is not retried inside the interceptor.

## Consequences
The cache holds bearer tokens in function memory for at most the token lifetime; the README says so. The integration test counts exchanges for 30 calls by one user, agent and scope and expects one per environment. A deployment that sees `throttled` lengthens `accessTokenValidity` as far as its risk allows, or moves to Option 3. Revisit if Cognito publishes a quota for the call or a shared cache is needed.
