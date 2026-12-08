<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Open questions

Decisions the design leaves to the owner, each with a recommendation. This file
is removed in U-6; the answers are in ADRs and the specification.

| # | Question | Recommendation | Needed before |
|---|---|---|---|
| Q-1 | Where does the demo's own `tenant-identity` `shared-pool` deployment run? The producer's stack name and parameter names are fixed per topology, so a second deployment cannot sit beside a shared fixture in one account and Region. | Run the demo and the integration test in a Region where no shared fixture runs, through the producer's documented deploy path; the precheck refuses a Region that holds a deployment the run did not create. The alternative is a producer change that suffixes the stack and parameter names, with an ADR in the producer. | U-5 |
| Q-2 | Who holds each agent's client secret: the agent ingress (it fetches the agent's token and hands it over) or each agent (it fetches its own)? ADR [exchange-at-the-agent-ingress-in-an-api-gateway-lambda](../adr/exchange-at-the-agent-ingress-in-an-api-gateway-lambda.md) | The ingress fetches, for the demo agent, and the Proposed ADR says so. An agent runtime with its own workload identity would fetch its own. Whoever holds the secrets can speak as the agent, so this is a one-way door. | U-2 |
| Q-3 | Build the audience-per-tool variant (spec §2.4) as code, or leave it to the README? | Leave it to the README as a Known limitation; the `audience` prop is the seam. | U-1 |
| Q-4 | Per-tenant exchange limit at the ingress (threat T-10)? The pool's limit is shared by all tenants. | Not built. The agent-ingress stage throttle bounds the burst; a per-tenant counter is a hardening item. | U-3 |
| Q-5 | Who is the human peer reviewer before handover? | To be named by the owner. | U-6 |
| Q-6 | The price of Cognito token exchange and client-credentials requests for the cost section. | Read it from the Cognito pricing page at write time and date it; the specification states no figure. | U-6 |
| Q-7 | Build the gateway's built-in exchange as a second tool-ingress option, selectable by prop? | No. Document it in the README as the choice when each agent has its own gateway. | U-3 |
