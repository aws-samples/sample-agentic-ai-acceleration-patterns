<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Exchange at the agent ingress in an API Gateway Lambda

- Status: Rejected
- Date: 2026-12-09
- Deciders: Dave Roberts (SA)

## Context
The first exchange must happen where the user's token enters the agent platform and before the agent runs. The component that does it holds the user's token for the length of the call and the exchanging client's secret. Cognito's `GetDerivedToken` API and the token endpoint both serve the exchange; every component of this sample calls the token endpoint. An actor token for the agent comes from a client-credentials grant on the agent's own client. The actor token is a plain bearer token with no proof of possession.

Who holds each agent's client secret decides who can speak as that agent: whoever holds it can make a token that names the agent. The question is answered in the agent interceptor's favour (open-questions Q-2, closed).

Decision drivers: the user's token must stay at the ingress (P-1); a token must not be accepted at an entrance it was not made for (P-9); the number of components that can speak as an agent should be small.

## Options considered
### Option 1: The ingress fetches each agent's actor token
API Gateway with a Lambda authorizer in front of one Lambda. The authorizer verifies the token and refuses any token with `act` or `aud` and any client outside `signInClientIds`. The Lambda owns the exchange, the tenant check and the audit line, takes the agent's token from its cache or requests it, and hands the agent both the hop-1 token and its token. Pros: the agent holds no client secret; one component holds all the secrets. Cons: the Lambda holds every agent's client secret, so its compromise lets it speak as every declared agent (threat T-19); the agent holds a bearer credential valid for 5 minutes (T-20).
### Option 2: Each agent fetches its own actor token
Each agent runtime holds its own client secret and requests its own actor token for the tool calls. The ingress still needs an actor token for the hop-1 exchange, so it asks the agent runtime for its token in an authenticated call before it exchanges; the call carries no user token. Pros: a secret per agent, held by that agent's runtime, so the ingress cannot speak as an agent whose runtime it does not call; fits a runtime with its own workload identity. Cons: an extra hop at each invocation; every agent runtime holds a long-lived secret in the agent zone; the demo agent would need Secrets Manager access, which breaks its role of invoking the gateway only.
### Option 3: An AgentCore Gateway with the built-in exchange
Pros: no code. Cons: `act` names the gateway's client, not the agent (see [run-the-tool-ingress-exchange-in-a-gateway-interceptor](./run-the-tool-ingress-exchange-in-a-gateway-interceptor.md)), and the agent would still need a way to receive the token.
### Option 4: The agent exchanges the user's token itself
Cons: the agent would hold the user's token, which P-1 forbids.

## Decision
Rejected on 2026-12-09: the agent's door is an AgentCore Gateway with a request interceptor, which keeps the one-component-holds-the-secrets property of Option 1 and also closes the direct path to the Runtime and binds each session to its user (see [put-the-agent-door-on-an-agentcore-gateway-with-a-request-interceptor](./put-the-agent-door-on-an-agentcore-gateway-with-a-request-interceptor.md)). The agent gateway's interceptor takes over the secret-holding role that Option 1 gave the ingress Lambda: it reads the agent-ingress secret and the agent client secrets by name and nothing else in Secrets Manager, with an alarm on a read by any other principal.

## Consequences
The component that makes tokens for every declared agent is security-critical whatever hosts it, and the replacing record carries that consequence. An agent that must hold its own identity (an agent runtime with its own workload identity) would need Option 2. This record is not revisited unless the agent gateway is dropped.
