<!-- Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved. -->
<!-- SPDX-License-Identifier: MIT-0 -->
# Pin the `agentcore` runtime to a named endpoint, and keep endpoint updates to the release role

- Status: Accepted
- Date: 2026-12-26
- Deciders: Dave Roberts (Partner Solutions Architect)
- Links: [issue 152](https://github.com/aws-samples/sample-agentic-ai-acceleration-patterns/issues/152); SRA for generative AI, [Agent execution and actions](https://docs.aws.amazon.com/prescriptive-guidance/latest/security-reference-architecture-generative-ai/agent-execution-and-actions.html), "Govern configuration changes"

## Context

The `agentcore` backend invoked and stopped sessions with no qualifier, so
every call went to the runtime's `DEFAULT` endpoint. AgentCore moves
`DEFAULT` to each new runtime version as soon as it is created, so a new
runner image or configuration reached every tenant's sandbox at once, made
by a deploy or by any principal allowed `UpdateAgentRuntime`. A runtime
resource policy covers only the invoke and stop actions, not
`UpdateAgentRuntime` or `UpdateAgentRuntimeEndpoint`
([resource-based policies](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/resource-based-policies.html),
read 2026-12-26). The same change is made in `agentic-runtime-isolation`
(its record `pin-each-agent-to-a-named-runtime-endpoint`).

Decision drivers: a new runtime version reaches tenants only through a
release; the code never calls `DEFAULT`; no new configuration for the
tool and reaper functions.

## Options considered

### Option 1: Keep `DEFAULT`, restrict `UpdateAgentRuntime`

No code change, but the version a deploy makes is live for every tenant in
the same moment.

### Option 2: A named endpoint, its name a constant shared by the construct and the run-time class

The construct adds endpoint `live` with the version this deployment
creates (the L2 `addEndpoint` defaults to version `1`, so it is set
explicitly). `InvokeAgentRuntime` and `StopRuntimeSession` name it. The name
is `AGENTCORE_ENDPOINT_NAME` in `src/protocol.ts`, so no environment
variable is added.

### Option 3: Option 2 with the name in an environment variable

Lets a deployer rename it without a code change, at the cost of one more
variable to set and validate. Nothing needs a second name today.

## Decision

Option 2. A new version made outside the stack reaches no tenant, and the
stack moves the endpoint only when it deploys. The endpoint is part of the
backend's drain order, so CloudFormation keeps it until the drain has
stopped every session that has a row (the stops name it). Keeping
`UpdateAgentRuntime` and `UpdateAgentRuntimeEndpoint` to the release role
is a deployer action in IAM, listed in the hardening checklist.

## Consequences

- One more resource; the runtime writes to the `<name>-<id>-live` log group,
  already covered by the role's `<name>-*` log grants and the log cleanup
  prefix.
- The tool and reaper grants keep `<runtime>/runtime-endpoint/*`, which
  still allows the runtime's `DEFAULT` endpoint. Code, not IAM, keeps every
  call on `live`; the cdk-nag reason says so. Naming only `live` in the
  grant is left for a later change: it needs the grant test changed and a
  live check of which ARN each action authorises against.
- On upgrade, sessions started on `DEFAULT` before the endpoint existed are
  not found by a stop on `live`; they end at `idleRuntimeSessionTimeout`.
- Held in place by `test/agentcore.test.ts` and `test/agentcore.cdk.test.ts`
  ("the pinned endpoint"): the name is never `DEFAULT`, run and stop pass
  it, the endpoint is pinned to the runtime's own version and waits on the
  drain.
- Not run live: unit and synth tests only.
- Revisit if a staged rollout per tenant is wanted (a second endpoint), or
  if resource policies gain control-plane actions.
