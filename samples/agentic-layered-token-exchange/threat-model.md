<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Threat model: Agentic Layered Token Exchange (outline)

An outline written before the code. Each mitigation points at an ADR now and
at a code location or cdk-nag suppression when the code exists. Security scan
findings are dispositioned here after the build.

## Assets

The user's access token; the exchanging client secrets (agent ingress, tool
ingress, agents, target fallback); agent tokens, hop-1 and hop-2 tokens; the
tenant claim; the audit lines.

## Trust boundaries

Ingress zone (identity provider, agent ingress, secrets), agent zone (agent),
tool zone (gateway, interceptor, tools). See specification §2.2.

## Threats and mitigations

| Id | Threat | Mitigation | Status |
|---|---|---|---|
| T-1 | The agent, or code in it, leaks or misuses the user's token | M-1: the user's token is never passed to the agent; the agent holds a hop-1 token and its own actor token only | planned |
| T-2 | A tool accepts a token meant for another tool | M-2: unique scope per tool, each tool checks that the scope claim is exactly its one scope, and `aud` | planned |
| T-3 | A hop-1 token issued to agent 1 is replayed with agent 2's token, or with a forged agent token while the cache is warm | M-3: the interceptor verifies the agent token (signature, `iss`, `exp`, `token_use`, declared agent client) before the match and before any cache read, then compares its `client_id` with the inbound `act.client_id` | planned |
| T-4 | A call reaches a tool without passing the interceptor, for example the agent sends its hop-1 token straight to the tool's HTTP API | M-4: the tool refuses unless `client_id` is the tool-ingress client, `act` is present and the scope claim is exactly its one scope; the target's own credential is the fallback client's token, which carries no tool scope, no `aud` and no `act` | planned |
| T-5 | An exchange is made with no actor, so the token has no `act` and looks like the user | M-5: both exchanging clients are delegation-only; the test asserts the refusal | planned |
| T-6 | A token names no tenant, or two | M-6: the pre token generation trigger writes one `tenant_id`; every receiver refuses none or several | planned |
| T-7 | A tenant's token reads another tenant's data | M-7: tools compare the token's tenant with the data's tenant and refuse (403) | planned |
| T-8 | A client secret leaks from code, logs or environment | M-8: secrets in Secrets Manager, read by the one role that needs each; never logged; scripts follow `CONVENTIONS.md` | planned |
| T-9 | The agent ingress mints a token for an undeclared agent | M-9: the agent comes from the path and the declared map only; undeclared is 403 | planned |
| T-10 | The exchange rate limit is exhausted by one tenant and denies the others | M-10: token caches at the ingress and the interceptor; a stage throttle on the agent ingress below the observed exchange limit, so a burst gets a 429 at the edge and not a Cognito `throttled`; `throttled` fails the one call; a per-tenant limit is a hardening item | partly planned |
| T-11 | A stale grant: the user's rights change while a token lives | M-11: hop-2 never outlives hop-1; staleness is at most `accessTokenValidity` (default 5 minutes), cached entries drop before `exp`; the trigger reads attributes at each exchange | planned |
| T-12 | The agent's header (`x-agent-token`) reaches the tool | M-12: the interceptor removes it; the gateway does not forward it by default; the test asserts absence at the tool | planned |
| T-13 | Audit lines are forged or incomplete | M-13: lines are written by the ingress components from verified claims, not from request fields; one line per hop; refusals logged | planned |
| T-14 | A token or claim lands in a log | M-14: audit lines carry identifiers only; a unit test fails on any `eyJ` string in a captured line | planned |
| T-15 | Another client in the pool holds the impersonation flag and strips `act` | M-15: README hardening item: keep the list of impersonation clients empty or short | accepted, documented |
| T-16 | The construct changes the consumed pool beyond what it added | M-16: names carry the deployment prefix; delete removes only those; the construct never creates the managed login domain, the demo stack does on a pool of its own; the test checks the pool afterwards | planned |
| T-17 | The user's token is held at the ingress for the length of the call | accepted: the ingress holds it in memory for one request and does not log it | accepted |
| T-18 | An exchanged token (hop-1 or hop-2) is replayed at the agent ingress as if it were a user token, naming another declared agent in the path | M-18: the ingress authorizer refuses any token with `act`, any token with `aud`, any `client_id` outside `signInClientIds` and any `token_use` other than `access`; the test replays both hops | planned |
| T-19 | The agent ingress is compromised and can speak as every declared agent | M-19: the ingress role reads the agent secrets by name only and nothing else in Secrets Manager; an alarm on `GetSecretValue` by any other principal; one secret per client | planned |
| T-20 | An agent token is stolen and used as a bearer for the length of its life | M-20: agent clients issue tokens valid for 5 minutes; the token grants only `agent/invoke` and no user right, so alone it reaches no tool; with a hop-1 token it acts as that agent until the hop-1 token expires | planned |
| T-21 | The interceptor fails, times out or is skipped and the gateway forwards the request | M-21: the target's outbound credential is the fallback client's token, which every tool refuses; the interceptor handles `tools/call` only and refuses an unknown tool name; the test forces a throw and a timeout and asserts no tool output | planned |
| T-22 | The `x-agent-token` header or a token lands in a gateway request log, a trace or an access log | M-22: no request or header logging on the gateway and the ingress stage; tracing off on the interceptor and the ingress; the no-secret step covers all of them | planned |

## Mitigation to ADR

| Mitigation | Record |
|---|---|
| M-1 | [exchange-the-token-at-every-isolation-boundary](adr/exchange-the-token-at-every-isolation-boundary.md) |
| M-2, M-4 | [share-one-audience-and-give-each-tool-a-scope](adr/share-one-audience-and-give-each-tool-a-scope.md), [run-the-tool-ingress-exchange-in-a-gateway-interceptor](adr/run-the-tool-ingress-exchange-in-a-gateway-interceptor.md), [accept-one-token-kind-at-each-entrance](adr/accept-one-token-kind-at-each-entrance.md) |
| M-3, M-12 | [match-the-agent-before-exchanging](adr/match-the-agent-before-exchanging.md), [run-the-tool-ingress-exchange-in-a-gateway-interceptor](adr/run-the-tool-ingress-exchange-in-a-gateway-interceptor.md) |
| M-5 | [use-delegation-only-exchanging-clients](adr/use-delegation-only-exchanging-clients.md) |
| M-9, M-19, M-20 | [exchange-at-the-agent-ingress-in-an-api-gateway-lambda](adr/exchange-at-the-agent-ingress-in-an-api-gateway-lambda.md) |
| M-10, M-11 | [cache-exchanged-tokens-per-user-agent-and-scope](adr/cache-exchanged-tokens-per-user-agent-and-scope.md) |
| M-13, M-14 | [join-audit-lines-on-the-token-identifier](adr/join-audit-lines-on-the-token-identifier.md) |
| M-16 | [consume-a-pool-and-add-the-exchange-resources-to-it](adr/consume-a-pool-and-add-the-exchange-resources-to-it.md) |
| M-18 | [accept-one-token-kind-at-each-entrance](adr/accept-one-token-kind-at-each-entrance.md) |
| M-21 | [run-the-tool-ingress-exchange-in-a-gateway-interceptor](adr/run-the-tool-ingress-exchange-in-a-gateway-interceptor.md) |
| M-6, M-7, M-8, M-22 | specification P-3, P-6, §7; code locations after the build |

## To complete after the build

Map each mitigation to its code location or suppression; disposition the
ProtoShield and Automated Security Helper findings; add the cdk-nag
suppressions with reasons; decide T-10's per-tenant limit with the owner.
