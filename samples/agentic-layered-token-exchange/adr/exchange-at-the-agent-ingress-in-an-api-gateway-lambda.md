<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Exchange at the agent ingress in an API Gateway Lambda

- Status: Proposed
- Date: 2026-12-08
- Deciders: Dave Roberts (Partner Solutions Architect)

## Context
The first exchange must happen where the user's token enters the agent platform and before the agent runs. The component that does it holds the user's token for the length of the call and the exchanging client's secret. Cognito's `GetDerivedToken` API and the token endpoint both serve the exchange. An actor token for the agent comes from a client-credentials grant on the agent's own client.

## Options considered
### Option 1: API Gateway with a Cognito authorizer in front of one Lambda
Pros: the authorizer validates the user's token before any code runs; the Lambda owns the exchange, the tenant check and the audit line; no gateway feature beyond API Gateway. Cons: the Lambda holds the agent client secrets so it can obtain the agent's actor token.
### Option 2: An AgentCore Gateway with the built-in exchange
Pros: no code. Cons: `act` names the gateway's client, not the agent (see `run-the-tool-ingress-exchange-in-a-gateway-interceptor`), and the agent would still need a way to receive the token.
### Option 3: The agent obtains its own actor token and the ingress passes only the user's token
Cons: the agent would hold the user's token, which P-1 forbids.

## Decision
Option 1. The ingress Lambda obtains each agent's client-credentials token itself, uses it as the actor, and hands the agent both the hop-1 token and its own token. The agent therefore holds no client secret. The Lambda's role can read the agent-ingress secret and the agent client secrets and nothing else in Secrets Manager.

## Consequences
The ingress is the one component that can make a token that names any declared agent, so it is security-critical: it takes the agent name from the path and from the declared map only, refuses an undeclared agent, and logs every exchange. An agent that must hold its own identity (an agent runtime with its own workload identity) needs the variant in which the agent obtains its own token; that variant is an open question for the owner. Revisit when the demo agent is replaced by a runtime that has its own credentials.
