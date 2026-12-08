<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Cache exchanged tokens per user, agent and scope

- Status: Proposed
- Date: 2026-12-08
- Deciders: Dave Roberts (SA)

## Context
`GetDerivedToken` impersonation requests sustained roughly 10 to 14 requests per second in one test pool before Cognito answered `TooManyRequestsException`, and two clients in the pool did not double the rate in most runs. The limit may be per pool or per account, and its documented value is not on the Cognito quotas page. The rate of the token endpoint, which every component of this sample calls, is not measured yet (checkpoint S-4). An exchange on every tool call would cap the tool-call rate of the whole deployment. An exchanged token lives until the earlier of the subject token's expiry and the exchanging client's access-token validity, and has no refresh token.

The agent ingress makes a new hop-1 token for every invocation, so the hop-1 `jti` that keys the interceptor's cache changes with each invocation. An invocation therefore costs one exchange at the ingress, one request for the agent's client-credentials token when none is cached, and one exchange per distinct tool it calls.

## Options considered
### Option 1: No cache
Pros: no stale-grant window, no state. Cons: the whole deployment is capped near 10 invocations per second, fewer with several tools.
### Option 2: Caches in function memory
At the interceptor, key `(inbound jti, agent client id, scope)`; entry dropped `tokenCacheCutoffSeconds` (default one minute) before its `exp`; at most 256 entries. At the agent ingress, the agent's client-credentials token, key the agent client id, dropped one minute before `exp`. Pros: no extra service; the inbound `jti` ties an interceptor entry to one hop-1 token, so an entry never serves a different user or agent; the agent's token is not user-specific, so sharing it across invocations is safe. Cons: one cache per Lambda execution environment, so a burst across environments makes several requests; the interceptor's cache helps only repeated calls to one tool inside one invocation.
### Option 3: A shared cache in DynamoDB or ElastiCache
Pros: one request per key across environments. Cons: a store holding bearer tokens, with its own encryption, access and cleanup; more to deploy and destroy.

## Decision
Option 2, on by default, off by the `tokenCache` prop for the interceptor. The interceptor verifies the agent token (signature, `iss`, `exp`, `token_use`, declared agent client), matches the agent and looks up the scope before it reads the cache, so a cache hit never skips a check (ADR [match-the-agent-before-exchanging](./match-the-agent-before-exchanging.md)). A refused exchange is not cached. A throttled exchange returns `throttled` to the caller and is not retried inside the interceptor. A stage throttle on the agent ingress, set below the observed exchange limit, turns a burst into a 429 at the edge.

## Consequences
The caches hold bearer tokens in function memory for at most the token lifetime; the README says so, and says the interceptor's cache helps only repeated calls inside one invocation. The integration test makes the interceptor run with reserved concurrency 1, counts exchanges for 30 calls by one user, agent and scope and expects one, sets `tokenCacheCutoffSeconds` high enough to see an eviction without a long wait, and checks the agent's token is requested once across two invocations. Checkpoint S-4 counts exchanges per invocation (ingress plus interceptor) and measures the token endpoint's rate, which sets the default of `ingressThrottle`. A deployment that sees `throttled` lengthens `accessTokenValidity` as far as its risk allows, or moves to Option 3. Revisit if Cognito publishes a quota for the call or a shared cache is needed.
