<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Open questions

Decisions the design leaves to the owner, each with a recommendation. This file
is removed when the questions are answered and the answers are in ADRs.

| # | Question | Recommendation | Why it matters |
|---|---|---|---|
| Q-1 | Does the shared `tenant-identity` pool run its pre token generation trigger on `TokenGeneration_TokenExchange` and keep `tenant_id`? Does a scope granted through its `/platform/*` API count as held by the subject token in an exchange? | Answer with spike S-1 before U-1. If either is no, the demo creates its own pool and the construct stays as it is. | Decides whether the sample composes with `tenant-identity` or stands alone. |
| Q-2 | May the demo add a resource server, clients and a managed login domain to the long-lived shared pool? | Yes, with names carrying the run prefix, removal at the end, and spike S-2 showing the pool is left as found. Otherwise use Q-1's fallback. | The shared pool is used by every other sample's run. |
| Q-3 | ADR file naming: the request said no numbers, the standard (§2.2) says `NNNN-` prefixes and `ADR-NNNN` citations. The other samples use numbers. | Keep unnumbered names for this sample, and amend the standard §2.2 and `adr/README.md` rules in the same pull request, or add a numbered copy. | Reviewers check the sample against the standard. |
| Q-4 | Where do ADRs and the threat model live: the standard puts `adr/` and `threat-model.md` at the sample root; the request said `design/`. | Root, as the standard says; `design/` holds the spec, plan, test outline and this file. | Links in the README and standard. |
| Q-5 | Does the agent get its own client secret (the agent's identity is its own) or does the ingress fetch the agent's token for it (ADR `exchange-at-the-agent-ingress-in-an-api-gateway-lambda`)? | The ingress fetches, for the demo agent. A runtime with its own credentials would fetch its own. | Decides who can speak as the agent. |
| Q-6 | Include the audience-per-tool variant (spec §2.4) as built code, or leave it to the README? | Leave it to the README as a Known limitation; the `audience` prop is the seam. | Scope and build time. |
| Q-7 | Per-tenant exchange limit at the ingress (threat T-10)? The pool's limit is shared by all tenants. | Not built; listed in the hardening checklist. `agentic-runtime-isolation` has a fixed-window counter that could be reused as a pattern. | One tenant can exhaust the shared exchange rate. |
| Q-8 | The price of Cognito token exchange and client-credentials requests for the cost section. | Read it from the Cognito pricing page at write time and date it; the specification states no figure. | Cost attribution formula. |
| Q-9 | Should the sample also build the gateway's built-in exchange as a second tool-ingress option, selectable by prop? | No. Document it in the README as the choice when each agent has its own gateway. | The built-in exchange names the gateway, not the agent. |
| Q-10 | Who is the human peer reviewer before handover? | To be named by the owner. | The review bar of the pull request. |
| Q-11 | Blog link: the post's sample link is a TODO. Which repo path should it point to? | `samples/agentic-layered-token-exchange` once merged. | The post and the sample cite each other. |
