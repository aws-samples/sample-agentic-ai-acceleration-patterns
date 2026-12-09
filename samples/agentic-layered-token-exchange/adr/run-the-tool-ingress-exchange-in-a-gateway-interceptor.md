<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Run the tool-ingress exchange in a gateway interceptor

- Status: Proposed
- Date: 2026-12-08
- Deciders: Dave Roberts (SA)

## Context
The tool gateway narrows the agent's token to one scope. AgentCore Gateway offers two places for this: the gateway's built-in exchange in the target's credential provider, and a REQUEST interceptor. Each exchange sets `act` again from the actor passed on that hop. The built-in exchange uses its own client as the actor, so `act` names the gateway's client and a tool sees the gateway, never the agent. An interceptor can pass the agent's own token as the actor, so `act` names the agent. The built-in exchange reuses the exchanged token across calls with no code. The built-in exchange needs `subject_token_type` set to the access-token type and `actorTokenContent` set to `M2M` to work with Cognito.

Decision drivers: the tool must see the agent (P-4); the audit must name the agent (P-7); the exchange must be refusable by an agent check Cognito does not make.

## Options considered
### Option 1: The gateway's built-in exchange
Pros: no code, no secret to own in a function, cached by the gateway. Cons: `act` names the gateway's client, so one policy applies to every agent through the gateway; the J1 to J2 link is not in the vendor's logs; no place for an agent check.

### Option 2: A REQUEST interceptor that exchanges
Pros: `act` names the agent; the interceptor checks the agent before exchanging; it writes the audit line with both `jti` values; it can fail closed with a JSON-RPC error. Cons: a function and a client secret to own; an exchange per call unless cached.

### Option 3: The agent exchanges at the tool call
Cons: the exchange would run inside the component it is meant to constrain, and the agent would need the exchanging client's secret. Rejected on P-1.

## Decision
Option 2. A tool that must tell agents apart cannot use Option 1. The built-in exchange is documented in the README as the choice when each agent has its own gateway, because the gateway's client then stands for one agent. The sample does not build it. The agent gateway uses the same pattern (ADR [put-the-agent-door-on-an-agentcore-gateway-with-a-request-interceptor](./put-the-agent-door-on-an-agentcore-gateway-with-a-request-interceptor.md)); the two interceptors share the exchange code and differ in event shape, which is `mcp` at this gateway and `http` at the agent gateway (S-5).

## Consequences
The interceptor needs `passRequestHeaders` on and reads the agent's token from `x-agent-token`; it removes that header before the target sees it. Its Lambda permission should allow invocation by this gateway only; the principal form that works is untested for the tool gateway (open-questions Q-11; U-3 uses the gateway role as principal until the smoke deploy). Because that permission may only be able to name the gateway's role, the interceptor also verifies the inbound hop-1 token with the shared verifier and checks its `client_id` (the agent-ingress client), `aud` and `act` (a failure is refused with `invalid token`), instead of relying on the gateway's authorizer alone, so a forged event that does not carry two validly signed tokens is refused (threat T-29); the evidence for this line is unit tests only. Its `Authorization` header replaces the target's own credential, which is what the design relies on. Each target's own credential is a client-credentials token of the target fallback client, whose only scope is `agent/invoke`: it has no tool scope, no `aud` and no `act`, so a tool refuses it, and the integration test proves the interceptor's token replaces it. If the interceptor throws or times out, the gateway either returns an error or forwards the request with the fallback token, and no tool produces output in either case; the test forces both failures. The interceptor exchanges `tools/call` only. It passes `initialize`, `tools/list` and other methods that reach no target unchanged, and it refuses a `tools/call` whose name is not in the tool map, which is keyed by the name as the gateway lists it, `<target name>___<operation>` (three underscores; from the AgentCore documentation, no deploy has shown it), and also by the declared name. The interceptor's secret read, agent-token verification, cache and refusal paths are the security-critical code of the sample and carry a unit test for each refusal. Revisit if the built-in exchange can pass the agent as the actor.
