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
ingress, agents); hop-1 and hop-2 tokens; the tenant claim; the audit lines.

## Trust boundaries

Ingress zone (identity provider, agent ingress, secrets), agent zone (agent),
tool zone (gateway, interceptor, tools). See specification §2.2.

## Threats and mitigations

| Id | Threat | Mitigation | Status |
|---|---|---|---|
| T-1 | The agent, or code in it, leaks or misuses the user's token | M-1: the user's token is never passed to the agent; the agent holds a hop-1 token only | planned |
| T-2 | A tool accepts a token meant for another tool | M-2: unique scope per tool, each tool checks its scope and `aud` | planned |
| T-3 | A hop-1 token issued to agent 1 is replayed with agent 2's token | M-3: the interceptor compares the agent token's `client_id` with the inbound `act.client_id` | planned |
| T-4 | A call reaches a tool without passing the interceptor | M-4: the tool's authorizer accepts only audience `tools` tokens issued to the tool-ingress client; the target's own credential is a placeholder that carries no scope | planned |
| T-5 | An exchange is made with no actor, so the token has no `act` and looks like the user | M-5: both exchanging clients are delegation-only; the test asserts the refusal | planned |
| T-6 | A token names no tenant, or two | M-6: the pre token generation trigger writes one `tenant_id`; every receiver refuses none or several | planned |
| T-7 | A tenant's token reads another tenant's data | M-7: tools compare the token's tenant with the data's tenant and refuse (403) | planned |
| T-8 | A client secret leaks from code, logs or environment | M-8: secrets in Secrets Manager, read by the one role that needs each; never logged; scripts follow `CONVENTIONS.md` | planned |
| T-9 | The agent ingress mints a token for an undeclared agent | M-9: the agent comes from the path and the declared map only; undeclared is 403 | planned |
| T-10 | The exchange rate limit is exhausted by one tenant and denies the others | M-10: token cache per user, agent and scope; `throttled` fails the one call; a per-tenant limit is a hardening item | partly planned |
| T-11 | A stale grant: the user's rights change while a cached token lives | M-11: token lifetime bound by `accessTokenValidity` (default 5 minutes); the trigger reads attributes at each exchange | planned |
| T-12 | The agent's header (`x-agent-token`) reaches the tool | M-12: the interceptor removes it; the gateway does not forward it by default; the test asserts absence at the tool | planned |
| T-13 | Audit lines are forged or incomplete | M-13: lines are written by the ingress components from verified claims, not from request fields; one line per hop; refusals logged | planned |
| T-14 | A token or claim lands in a log | M-14: audit lines carry identifiers only; a unit test fails on any `eyJ` string in a captured line | planned |
| T-15 | Another client in the pool holds the impersonation flag and strips `act` | M-15: README hardening item: keep the list of impersonation clients empty or short | accepted, documented |
| T-16 | The consumed pool is changed by the construct beyond what it added | M-16: names carry the deployment prefix; delete removes only those; the test checks the pool afterwards | planned |
| T-17 | The user's token is held at the ingress for the length of the call | accepted: the ingress holds it in memory for one request and does not log it | accepted |

## Mitigation to ADR

| Mitigation | Record |
|---|---|
| M-1 | `exchange-the-token-at-every-isolation-boundary` |
| M-2, M-4 | `share-one-audience-and-give-each-tool-a-scope`, `run-the-tool-ingress-exchange-in-a-gateway-interceptor` |
| M-3, M-12 | `match-the-agent-before-exchanging`, `run-the-tool-ingress-exchange-in-a-gateway-interceptor` |
| M-5 | `use-delegation-only-exchanging-clients` |
| M-9 | `exchange-at-the-agent-ingress-in-an-api-gateway-lambda` |
| M-10, M-11 | `cache-exchanged-tokens-per-user-agent-and-scope` |
| M-13, M-14 | `join-audit-lines-on-the-token-identifier` |
| M-16 | `consume-a-pool-and-add-the-exchange-resources-to-it` |
| M-6, M-7, M-8 | specification P-3, P-6; code locations after the build |

## To complete after the build

Map each mitigation to its code location or suppression; disposition the
ProtoShield and Automated Security Helper findings; add the cdk-nag
suppressions with reasons; decide T-10's per-tenant limit with the owner.
