<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Cache exchanged tokens per user, agent and scope

- Status: Proposed
- Date: 2026-12-08
- Deciders: Dave Roberts (SA)

## Context
`GetDerivedToken` impersonation requests sustained roughly 10 to 14 requests per second in one test pool before Cognito answered `TooManyRequestsException`, and two clients in the pool did not double the rate in most runs (an earlier spike run of this sample, date not recorded, so the figure is unverified). The limit may be per pool or per account, and its documented value is not on the Cognito quotas page. The rate of the token endpoint, which every component of this sample calls, is not measured (checkpoint S-4). An exchange on every tool call would cap the tool-call rate of the whole deployment. An exchanged token lives until the earlier of the subject token's expiry and the exchanging client's access-token validity, and has no refresh token.

The agent interceptor makes a new hop-1 token for every call it forwards, so the hop-1 `jti` that keys the tool interceptor's cache changes with each call. A call therefore costs one exchange at the agent gateway, one request for the agent's client-credentials token when none is cached, and one exchange per distinct tool it calls. The agent gateway has no stage throttle (ADR [put-the-agent-door-on-an-agentcore-gateway-with-a-request-interceptor](./put-the-agent-door-on-an-agentcore-gateway-with-a-request-interceptor.md)), so the caches are the only protection of the token endpoint's rate that the sample builds.

Decision drivers: the deployment's tool-call rate must not be capped by the exchange limit (P-8); a cache hit must never skip a check (P-4); a cached token must never outlive the subject's token; no new service to deploy and destroy.

## Options considered
### Option 1: No cache
Pros: no stale-grant window, no state. Cons: the whole deployment is capped near 10 invocations per second, fewer with several tools.
### Option 2: Caches in function memory
At the tool interceptor, key `(inbound jti, agent client id, scope)`; entry dropped `tokenCacheCutoffSeconds` (default one minute) before its `exp`; at most 256 entries. At the agent interceptor, the agent's client-credentials token, key the agent client id, dropped `tokenCacheCutoffSeconds` before `exp`; the interceptor hands a cached agent token on only while at least that long remains, so the agent has time to finish its tool calls before the token expires (a call is bounded by the agent token's remaining life). Pros: no extra service; the inbound `jti` ties an interceptor entry to one hop-1 token, so an entry never serves a different user or agent; the agent's token is not user-specific, so sharing it across invocations adds no user right (a stolen agent token is user-independent, threat T-20). Cons: one cache per Lambda execution environment, so a burst across environments makes several requests; the tool interceptor's cache helps only repeated calls to one tool inside one agent call.
### Option 3: A shared cache in DynamoDB or ElastiCache
Pros: one request per key across environments. Cons: a store holding bearer tokens, with its own encryption, access and cleanup; more to deploy and destroy.

## Decision
Option 2, on by default, off by the `tokenCache` prop for the interceptor. The interceptor verifies the agent token (signature, `iss`, `exp`, `token_use`, declared agent client), matches the agent and looks up the scope before it reads the cache, so a cache hit never skips a check (ADR [match-the-agent-before-exchanging](./match-the-agent-before-exchanging.md)). A refused exchange is not cached. An entry never outlives the hop-1 token it came from. A throttled exchange returns `throttled` to the caller and is not retried inside the interceptor.

## Consequences
The caches hold bearer tokens in function memory for at most the token lifetime; the README says so, and says the tool interceptor's cache helps only repeated calls inside one agent call. Integration step 15 holds the decision in place: the tool interceptor runs with reserved concurrency 1 and 30 tool calls inside three invocations make one exchange per hop-1 token (three), `tokenCacheCutoffSeconds` is set high enough to see an eviction without a long wait, and, with the agent interceptor at reserved concurrency 1 too, the agent's token is requested once across two calls. Checkpoint S-4 counts exchanges per call (agent gateway plus tool gateway) and measures the token endpoint's rate. The missing door-level rate limit is a Known limitation (spec §8). A deployment that sees `throttled` lengthens `accessTokenValidity` as far as its risk allows (a call is still bounded by the agent token's 5 minutes), or moves to Option 3. Revisit if Cognito publishes a quota for the call or a shared cache is needed.
