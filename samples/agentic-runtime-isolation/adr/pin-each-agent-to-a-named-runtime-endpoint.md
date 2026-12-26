<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Pin each agent to a named Runtime endpoint, and keep endpoint updates to the release role

- Status: Accepted
- Date: 2026-12-26
- Deciders: Dave Roberts (Partner Solutions Architect)
- Amends: ADR-0010, ADR-0024, ADR-0047
- Links: [issue 152](https://github.com/aws-samples/sample-agentic-ai-acceleration-patterns/issues/152); SRA for generative AI, [Agent execution and actions](https://docs.aws.amazon.com/prescriptive-guidance/latest/security-reference-architecture-generative-ai/agent-execution-and-actions.html), "Govern configuration changes"

## Context
Every agent ran on its Runtime's `DEFAULT` endpoint: `InvokeAgentRuntime` from the ingress named no qualifier and the Gateway target (ADR-0010) named `Qualifier: 'DEFAULT'`. The service moves `DEFAULT` to each new Runtime version the moment it is created. A new version therefore reached every tenant at once, whoever created it: a deploy, or any principal with `bedrock-agentcore:UpdateAgentRuntime` in the account. Nothing in the sample limited who may update a Runtime or its endpoints.

Facts this record rests on (AgentCore developer guide, [resource-based policies](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/resource-based-policies.html), read 2026-12-26):

- An endpoint points at one Runtime version; `DEFAULT` follows the latest.
- `InvokeAgentRuntime` is authorised against both the Runtime and the endpoint: the identity policy must allow both ARNs, and a resource policy on either can refuse it.
- A Runtime resource policy covers the data-plane actions only (`InvokeAgentRuntime*`, `StopRuntimeSession`, `GetAgentCard`). It cannot restrict `UpdateAgentRuntime` or `UpdateAgentRuntimeEndpoint`.
- Each endpoint logs to its own group, `/aws/bedrock-agentcore/runtimes/<id>-<endpoint>`.

Decision drivers: a new version reaches tenants only through a deliberate release; the invoke path cannot fall back to `DEFAULT`; no new runtime dependency for the ingress; a stack of 20 agents stays under CloudFormation's 500-resource limit; the change is enforceable where IAM can enforce it.

## Options considered
### Option 1: Keep `DEFAULT`, restrict `UpdateAgentRuntime` only
No code change. But `DEFAULT` still moves on any new version, and a version created by the deploy is live for every tenant in the same moment. It does not separate "deployed" from "released".

### Option 2: One named endpoint per agent, pinned to a version, its name in the registry entry
`AgentBackend` creates a `CfnRuntimeEndpoint` named `live` on its Runtime, with `agentRuntimeVersion` set explicitly: the version the deployment creates, or `agent.runtimeVersion` to hold the endpoint on an earlier approved version. The registry entry gains a required `qualifier`; the ingress passes it on `InvokeAgentRuntime` and the Gateway target names it. `DEFAULT` is refused at synth, when the entry is parsed, and before the invoke.

### Option 3: Option 2 with the qualifier in the ingress environment
One name for all agents in the ingress's own configuration. Simpler entry, but changing it redeploys the ingress (ADR-0024 keeps every backend detail out of it), and it cannot differ per agent.

## Decision
Option 2. A named endpoint separates deploying a version from releasing it: `UpdateAgentRuntime` creates a version that no tenant reaches until `UpdateAgentRuntimeEndpoint` moves `live` to it, and the hardening checklist keeps both actions to the release role. The qualifier lives in the registry entry, beside the Runtime ARN it qualifies, so the ingress stays free of backend detail (ADR-0024) and a backend can move endpoints without an ingress deploy. The entry field is required: an entry without it would invoke `DEFAULT`, so it is refused (`registry_entry_invalid`, 502) rather than served. Enforcement of the release role is IAM, not the Runtime resource policy, because that policy cannot name control-plane actions; a live check on 2026-12-26 showed the sample's `Deny bedrock-agentcore:*` resource policy does not stop the CloudFormation deploy role. A probe stack with the backend and its resource policy was deployed three times in a test account: the first deploy made Runtime version 1 with `live` on 1; a second deploy with a changed environment made version 2 and moved `live` to 2; a third with another change and `runtimeVersion: '2'` made version 3 while `live` stayed on 2 and `DEFAULT` moved to 3. Every update ran under the deploy role with the Deny in place. The integration run of the same day invoked every agent through `live` on both ingresses (step `9-endpoint`), and a direct `InvokeAgentRuntime` on `live` by another principal was refused.

## Consequences
- Easier: a deployer can hold tenants on version N while version N+1 is deployed and checked (`agent.runtimeVersion: 'N'`), then release by moving the prop. A version made outside the stack (console, CLI) reaches no tenant.
- The `ri:ingress` tag is set on the endpoint as well as the Runtime, because the ingress role's grant (ADR-0024, M-30) is conditioned on it and the invoke authorises the endpoint ARN.
- ADR-0047 amended: the log group resource settles both `<id>-DEFAULT` (the service creates it) and `<id>-live` (where the agent now writes), in one resource; a second resource per agent put the 20-agent stack test at 501 resources.
- ADR-0010 amended: the Gateway target's `Qualifier` is the endpoint name, never `DEFAULT`.
- ADR-0024 amended: the entry is `{ runtimeArn, qualifier, needs, tools, delegatesTo, version, status }`. Upgrade order for an existing deployment: deploy the backend stacks first (they write `qualifier`; an older ingress ignores the field), then the ingress, which refuses an entry without it.
- Harder: one more resource per agent and a second log group per Runtime. Pinning to an explicit `agent.runtimeVersion` means the deployer must move it to release; a wrong number fails the deploy.
- Held in place by: `test/runtime-endpoint.cdk.test.ts` (an endpoint per agent with a pinned version, the entry's `Qualifier`, no `DEFAULT` in the template), `test/backend/runtime-qualifier.test.ts` (parse and invoke refuse `DEFAULT`, the invoke passes the qualifier), and integration step `9-endpoint`.
- Revisit if AgentCore resource policies gain control-plane actions (the release-role restriction could then sit on the Runtime itself), or if per-tenant canary endpoints are wanted (a second named endpoint, chosen per tenant at the ingress).
