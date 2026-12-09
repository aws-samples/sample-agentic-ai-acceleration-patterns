<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Pass the exchanged token and the agent token in custom headers

- Status: Proposed
- Date: 2026-12-09
- Deciders: Dave Roberts (SA)

## Context
The agent needs two tokens to call the tool gateway: the hop-1 token as bearer and its own token, which the tool-ingress interceptor uses as the actor. The agent-ingress interceptor holds the agent's client secret and obtains the agent's token. With IAM inbound auth the Runtime does not pass an `Authorization` header to the agent (S-6), so neither token can travel as a bearer. The agent must hold no client secret (P-1). Spike S-5 (2026-12-08) showed the agent's own token never reached the Runtime when the interceptor used it only as actor.

Decision drivers: the agent holds no client secret; the user's token never reaches the agent; the headers must be on the Runtime's request header allowlist and cannot be set by the client.

## Options considered
### Option 1: The agent fetches its own token with its own client secret
Pros: nothing travels. Cons: every agent holds a long-lived secret in the agent zone; the demo agent would need a Secrets Manager permission. S-6 did this for hop 2 as a spike shortcut with a tool-client secret; it is not the design.
### Option 2: The interceptor passes both tokens in custom headers
Header names with the prefix `X-Amzn-Bedrock-AgentCore-Runtime-Custom-`: `...-User-Token` carries the hop-1 token and `...-Agent-Token` carries the agent's token; both are on the Runtime's request header allowlist (maximum 20 entries). The interceptor drops every inbound header of that prefix first and sets both. Pros: the agent holds no secret; the user's token is gone; S-6 showed the agent received both with the right claims, and the client's own values under the same names were replaced. Cons: the agent token is a bearer credential in transit for up to 5 minutes (T-20); the header name `User-Token` carries the hop-1 token, so a reader must read the contract.
### Option 3: Only the hop-1 token travels; the interceptor of the tool gateway fetches the agent token
Cons: the tool-ingress interceptor would need every agent's secret to produce an actor token, and could not check that the caller is the agent the token was issued to (the agent match, ADR [match-the-agent-before-exchanging](./match-the-agent-before-exchanging.md)).

## Decision
Option 2. Plain header names were not tried, so the documented prefix is used. The header values are never logged.

## Consequences
The agent-token header, the hop-1 header and the session id header are the Runtime's allowlist entries; the allowlist holds exactly the two token names. The agent calls the tool gateway with the hop-1 token as bearer and the agent token in `x-agent-token`, as before. A token in a header can reach a log through request logging, so no gateway request log, trace or access log records headers (integration step). A model-driven agent that keeps tokens across calls is out of scope. Revisit if plain header names work, or if the platform passes a signed identity of the caller to the agent.
