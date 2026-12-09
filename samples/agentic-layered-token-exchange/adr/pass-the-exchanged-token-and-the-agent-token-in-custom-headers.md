<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Pass the exchanged token and the agent token in custom headers

- Status: Proposed
- Date: 2026-12-09
- Deciders: Dave Roberts (SA)

## Context
The agent needs two tokens to call the tool gateway: the hop-1 token as bearer and its own token, which the tool interceptor uses as the actor. The agent interceptor holds the agent's client secret and obtains the agent's token. In S-6 the agent received no `Authorization` header when the interceptor dropped the client's, and what IAM inbound auth does with one that arrives is untested, so the design does not rely on `Authorization` reaching the agent. The agent must hold no client secret (P-1). Spike S-5 (2026-12-08) showed the agent's own token did not reach the Runtime when the interceptor used it only as actor.

Decision drivers: the agent holds no client secret; the user's token never reaches the agent; the headers must be on the Runtime's request header allowlist and cannot be set by the client.

## Options considered
### Option 1: The agent fetches its own token with its own client secret
Pros: nothing travels. Cons: every agent holds a long-lived secret in the agent zone; the demo agent would need a Secrets Manager permission. S-6 did this for hop 2 as a spike shortcut with a tool-client secret; it is not the design.
### Option 2: The interceptor passes both tokens in custom headers
Header names with the prefix `X-Amzn-Bedrock-AgentCore-Runtime-Custom-`: `...-User-Token` carries the hop-1 token and `...-Agent-Token` carries the agent's token; both are on the Runtime's request header allowlist (the allowlist takes at most 20 names, per the CloudFormation reference as read for S-6). The interceptor builds the outgoing request from an allow-list, so no client value under these names is forwarded, and sets both. Pros: the agent holds no secret; the user's token is gone; S-6 showed the agent received both with the right claims, and the client's own values under the same names were replaced. Cons: the agent token is a bearer credential in transit for up to 5 minutes (T-20); the header name `User-Token` carries the hop-1 token, so a reader must read the contract.
### Option 3: Only the hop-1 token travels; the tool interceptor fetches the agent token
Cons: the tool interceptor would need every agent's secret to produce an actor token, and could not check that the caller is the agent the token was issued to (the agent match, ADR [match-the-agent-before-exchanging](./match-the-agent-before-exchanging.md)).

## Decision
Option 2. Plain header names were not tried, so the documented prefix is used (open-questions Q-9). The header values are never logged.

## Consequences
The Runtime's request header allowlist holds exactly two entries, the two token names; the session id header is not on the list and arrived in S-6. The agent calls the tool gateway with the hop-1 token as bearer and the agent token in `x-agent-token`. A token in a header can reach a log through request logging, so no gateway request log, trace or access log records headers (integration step 18). An agent that keeps the tokens across calls, or returns them, defeats the five-minute bound (spec §8, threat T-33); a model-driven agent is out of scope. The decision is held in place by integration steps 6 and 20 and the U-2 unit tests of the outgoing request. Revisit if plain header names work, or if the platform passes a signed identity of the caller to the agent.
