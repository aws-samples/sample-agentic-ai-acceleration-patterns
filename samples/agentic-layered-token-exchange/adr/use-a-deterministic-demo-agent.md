<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Use a deterministic demo agent

- Status: Proposed
- Date: 2026-12-08
- Deciders: Dave Roberts (SA)

## Context
The pattern is about the tokens the agent holds, not about what it decides. A model call adds cost, latency, throttling and non-determinism to a test that must assert exact refusals. The agent's door is an AgentCore Gateway with a Runtime target per agent (ADR [put-the-agent-door-on-an-agentcore-gateway-with-a-request-interceptor](./put-the-agent-door-on-an-agentcore-gateway-with-a-request-interceptor.md)), so the demo agent is a Runtime and the session and user handling is the platform's.

Decision drivers: exact, repeatable assertions of refusals; no model quota or cost in a test run; the real Runtime path (IAM inbound auth, resource policy, session pinning) is what the test exercises; the agent holds nothing beyond its two tokens.

## Options considered
### Option 1: A container on AgentCore Runtime that runs the tool calls it is given
A linux/arm64 image, no model call, deterministic. It reads the hop-1 token and the agent token from two headers, calls the tool gateway with them, and keeps a per-session id and a call counter so a test can tell sessions apart. Pros: deterministic; cheap; no model quota; an agent can be made to misbehave on purpose (use another agent's token, skip the header) to test refusals; the real Runtime path (IAM inbound auth, resource policy, session pinning) is what the test exercises. Cons: not a model-driven agent; the Runtime takes about 185 s to create and to update (S-5, S-6).
### Option 2: A Lambda behind the door
Pros: deploys in seconds. Cons: not an agent runtime; none of the session, user id or resource-policy behaviour the design relies on could be shown.
### Option 3: An agent on AgentCore Runtime with a model
Pros: realistic. Cons: model access, quota and cost in every run; refusals depend on what the model chooses to do; overlaps `agentic-runtime-isolation`.

## Decision
Option 1. The agent holds no client secret and never sees the user's token. Its role holds the platform's own execution permissions for a Runtime (image pull, log delivery, workload identity; the list is fixed in plan U-2) and nothing else: the tool gateway takes a bearer token, not an IAM permission, and the role has no Cognito, Secrets Manager or data permission, which a unit test asserts. It treats the two token headers as opaque data and does not verify them, because the tool gateway is the verifier. The construct treats the agent as a caller identified by its client id, so replacing it with a model-driven agent is a change of caller, not of the construct. The second hop runs in the tool interceptor; the agent makes no exchange. S-6 did not test this arrangement (there the agent exchanged with a tool-client secret), so it is first observed in the U-3b smoke.

## Consequences
The test can prove the agent holds no more than its tokens by giving it no other credential (integration step 6, which also scans the agent's response for JWT-shaped values). The image is built for linux/arm64; a COPY-only Dockerfile builds on an amd64 host without emulation (S-5). A running session keeps the container it started with after an image update, so a test that needs new code uses a new conversation id (S-6). The README states the demo agent is a stand-in. Revisit when a sample needs a model in the loop for the exchange itself.
