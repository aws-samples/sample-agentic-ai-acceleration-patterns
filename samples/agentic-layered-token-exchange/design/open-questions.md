<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Open questions

Decisions the design leaves to the owner, each with a recommendation and whether
the owner must decide. This file is removed in U-6; the answers are in ADRs and
the specification.

## Closed

| # | Question | Answer |
|---|---|---|
| Q-2 | Who holds each agent's client secret? | The agent-ingress interceptor holds every agent's secret and obtains the agent's token; the agent holds none and receives its token in a header for one call (ADR [pass-the-exchanged-token-and-the-agent-token-in-custom-headers](../adr/pass-the-exchanged-token-and-the-agent-token-in-custom-headers.md), spec R-14). The interceptor is the one component that can speak as any declared agent (threat T-19). |

## Open

| # | Question | Recommendation | Owner decides? | Needed before |
|---|---|---|---|---|
| Q-1 | Which Region does the demo's own `tenant-identity` `shared-pool` deployment run in? It must hold no shared `tenant-identity` deployment (the producer's stack and parameter names are fixed per topology), must support AgentCore Gateway with interceptors, AgentCore Runtime and Cognito token exchange, and must be reserved for this sample's pool so no other sample's run adopts it. Nobody has checked which Regions support all three; the spikes ran in one Region, which is not chosen as the demo Region by that fact. | Check the three features against the service documentation for the candidate Regions, pick one that holds no fixture, reserve it in the test-account notes, and let the precheck stop with the short list. No Region is named here because none is verified. The alternative is a producer change that suffixes its stack and parameter names, with an ADR in the producer. | Yes: the Region and the reservation | U-2 (the first smoke deploy of the gateways and Runtime) |
| Q-3 | Build the audience-per-tool variant (spec §2.4) as code, or leave it to the README? | Leave it to the README as a Known limitation; the `audience` prop is the seam. | No (recommendation stands unless the owner objects) | U-1 |
| Q-4 | The agent door has no rate limit of its own and Cognito's exchange limit is shared by all tenants (threat T-10). What does the sample do? | Record a Known limitation, keep the agent-token cache, and list a per-tenant limit in the README's hardening checklist. Not built. | Yes: accept the limitation | U-3 |
| Q-5 | Who is the human peer reviewer before handover? | To be named by the owner. | Yes | U-6 |
| Q-6 | The price of Cognito token exchange and client-credentials requests for the cost section. | Read it from the Cognito pricing page at write time and date it; the specification states no figure. | No | U-6 |
| Q-7 | Build the gateway's built-in exchange as a second tool-ingress option, selectable by prop? | No. Document it in the README as the choice when each agent has its own gateway. | No | U-3 |
| Q-8 | Session lifetime against conversation length. The AgentCore documentation states an idle limit of 15 minutes and a maximum of 8 hours per session (not tested here). A conversation that outlives either needs a new session. | Document it. The client sends a new `X-Conversation-Id` after the limit, and the demo agent keeps no state a user needs across sessions. The README says conversation state that must survive a session belongs in a store, not the microVM. | Yes: accept that a longer conversation starts a new session | U-5 |
| Q-9 | Do plain header names (without the `X-Amzn-Bedrock-AgentCore-Runtime-Custom-` prefix) work in the Runtime's request header allowlist? The spikes used the documented prefix only. | Keep the prefix. Test plain names once in U-2's smoke deploy and change only if they work and the prefix gets in the way; the prefixed names are tested. | No | U-2 |
| Q-10 | Does the gateway's target-name rule accept every valid agent name (`^[a-z][a-z0-9-]{0,31}$`)? The agent name is the target name and the first path segment. | Test in U-2's smoke deploy; if a name is refused, narrow the agent name pattern in the Smithy model and in synth validation. | No | U-2 |
| Q-11 | How does the construct close the circular reference: the gateway role's trust names the gateway ARN, the Runtime's resource policy names the gateway role, and the role must exist before the gateway? Nothing was deployed through CDK or CloudFormation. | Create the role with the account condition and a fixed gateway name pattern in the trust, and tighten the trust to the exact ARN in a second pass if CloudFormation cannot express the exact ARN in one template. Measure in U-2 first, before any other U-2 work. | Yes if a second pass is needed (it adds a manual or custom-resource step) | U-2 |
| Q-12 | `StopRuntimeSession`, `GetAgentCard` and the endpoint's resource policy are not covered by the deny policy (threat T-27). Extend the policy, or accept? | Test both actions against the policy in U-2, extend the deny to cover them if they allow another principal in, and keep the README honest until then. | Yes if the gap cannot be closed | U-2 |
| Q-13 | Q-3, Q-6, Q-7, Q-9 and Q-10 are taken as recommended unless the owner says otherwise before the named unit. | None needed. | No | the named units |
