<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Use a deterministic demo agent

- Status: Proposed
- Date: 2026-12-08
- Deciders: Dave Roberts (Partner Solutions Architect)

## Context
The pattern is about the tokens the agent holds, not about what it decides. A model call adds cost, latency, throttling and non-determinism to a test that must assert exact refusals.

## Options considered
### Option 1: A Lambda that runs the tool calls it is given
Pros: deterministic; cheap; no model quota; an agent can be made to misbehave on purpose (use another agent's token, skip the header) to test refusals. Cons: not an agent runtime.
### Option 2: An agent on AgentCore Runtime with a model
Pros: realistic. Cons: model access, quota and cost in every run; refusals depend on what the model chooses to do; overlaps `agentic-runtime-isolation`.

## Decision
Option 1. The agent's role may invoke the tool gateway and do nothing else. The construct treats the agent as a caller identified by its client id, so replacing it with a Runtime is a change of caller, not of the construct.

## Consequences
The test can prove the agent holds no more than its token by giving it no other credential. The README states the demo agent is a stand-in. Revisit when a sample needs a model in the loop for the exchange itself.
