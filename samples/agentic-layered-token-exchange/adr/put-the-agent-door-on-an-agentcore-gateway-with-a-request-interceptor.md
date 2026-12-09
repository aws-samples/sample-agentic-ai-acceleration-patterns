<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Put the agent door on an AgentCore Gateway with a request interceptor

- Status: Proposed
- Date: 2026-12-09
- Deciders: Dave Roberts (SA)
- Links: [exchange-at-the-agent-ingress-in-an-api-gateway-lambda](./exchange-at-the-agent-ingress-in-an-api-gateway-lambda.md), the other proposal for this decision, Rejected in favour of this record

## Context
The first exchange happens where the user's token enters the agent platform (the agent door) and before the agent runs. The component that does it holds the user's token for the length of the call and the exchanging clients' secrets. It also decides which agent runs, so it is the place that can bind a conversation to a user (ADR [derive-the-runtime-session-and-user-id-in-the-interceptor](./derive-the-runtime-session-and-user-id-in-the-interceptor.md)).

The agent runs on AgentCore Runtime, which has its own session and user model and its own inbound authentication. A door built from API Gateway and Lambda has to invoke the Runtime itself and carry the session and user ids across, and it leaves the Runtime reachable by any caller that holds a token the Runtime's authorizer accepts. An AgentCore Gateway can sit in front of a Runtime as a target.

Two spikes ran the design on the AWS SDK. S-5 (2026-12-08) showed a gateway with a Runtime target and a REQUEST interceptor doing the first exchange, with streams of 150 s and 573 s uncut. S-6 (2026-12-09) showed IAM outbound auth, the session and user id handling and the direct-call denial.

Decision drivers: the user's token must stay at the door (P-1); a token must not be accepted at an entrance it was not made for (P-9); the caller must not pick the session (P-10); the Runtime's data plane must be meant to be closed to every principal except the door, by a resource policy that is tested against one Admin role and a bearer token and that leaves the control plane to identity policies (P-11, T-34); fewer components to run and a smaller code path to review.

## Options considered
### Option 1: A custom ingress on API Gateway and Lambda
A REST API with a Lambda authorizer and an ingress Lambda that exchanges the token and invokes a demo agent, as in the rejected record. Pros: full control of status codes, bodies and a stage throttle; no new service. Cons: the sample owns an authorizer, a Lambda and an API, and a second token-verification path; the Runtime still needs its own protection against direct calls; the session and user ids are the ingress Lambda's code; a Lambda authorizer's result cache can keep an expired token working unless it is set to zero.

### Option 2: An AgentCore Gateway with the built-in exchange
The gateway's credential provider exchanges the token and passes the result outbound. Pros: no code. Cons: the built-in exchange uses the gateway's own client as the actor, so `act` would name the gateway and never the agent (the finding of [run-the-tool-ingress-exchange-in-a-gateway-interceptor](./run-the-tool-ingress-exchange-in-a-gateway-interceptor.md), observed at the tool gateway); there is no place to derive the session id or to refuse a token that carries `act`. Not tried on a Runtime target.

### Option 3: An AgentCore Gateway with a REQUEST interceptor
A gateway with no protocol type, a custom JWT authorizer that allows only the sign-in clients, one REQUEST interceptor Lambda and one Runtime target per agent. The interceptor exchanges the token with the agent as actor, rewrites the headers and derives the session. Pros: `act` names the agent; one exchange pattern at both gateways; the gateway's authorizer refuses unknown, expired and wrong-client tokens before any code runs (S-5); the interceptor adds about 0.2 s warm and 0.6 to 0.9 s cold (S-5, measured with JWT passthrough outbound auth); streams pass. Cons: two gateways, because a Runtime target cannot sit on the MCP gateway; the gateway's status codes and bodies are its own, and its 403 text does not tell wrong pool, expired and wrong client apart; no stage throttle; the interceptor holds every agent's client secret; what the gateway does when the interceptor fails is untested and no second barrier exists there.

## Decision
Option 3. The agent gateway has no protocol type, a lowercase name, a custom JWT authorizer with `allowedClients` set to the sign-in clients, one REQUEST interceptor with `passRequestHeaders` on, and one Runtime target per agent. Clients call `POST <gateway url>/<target name>/invocations`. The interceptor does the first exchange, as specified in R-14. Option 1 is the rejected design; Option 2 cannot name the agent in `act`.

## Consequences
The agent gateway has no rate limit of its own: the stage throttle of Option 1 has no counterpart that any spike tested, so the sample records a Known limitation, keeps the agent-token cache and lists a per-tenant limit in the hardening checklist (spec §8). The interceptor is security-critical: it holds the agent-ingress secret and every agent's secret, so its role reads those secrets by name only, and an alarm fires on a read by any other principal (threat T-19, alarm in plan U-4). It checks the client, `act` and `aud` itself, because the gateway authorizer can only list clients, and it matches the request path exactly so the agent it exchanges for is the agent the gateway delivers to (threat T-31). A CDK or CloudFormation deploy of the gateway, targets and Runtime is untested; the resource types exist in the pinned CDK version and the CloudFormation reference lists the needed properties (plan U-2). Deploy time is about 235 s, 185 s of it the Runtime create; destroy is about 75 s plus about 5 minutes until the Runtime is gone (S-5, S-6, 2026-12-08 and 2026-12-09, SDK-created). The agent gateway sets no body limit of its own, so a client can make the interceptor invocation fail with an oversized body, and what the gateway does on any interceptor failure is untested (threat T-30). A principal that can invoke the interceptor function obtains tokens through it, so only the gateway should hold `lambda:InvokeFunction` on it (threat T-19). The decision is held in place by the U-2 sub-step 2 smoke deploy (first check: the three failure variants of spec §5.1 with forged headers, run on the built sub-construct, on a test-only agent gateway made from the same sub-construct and, for the oversized body, on the sample's own), the U-2 unit tests of R-14, and integration steps 4, 16, 17 and 26. If the gateway forwards a request in any failure variant, plan U-2 stops before sub-step 3 and the owner decides. Revisit if the gateway gains a rate limit per caller, if a built-in exchange can name the agent as actor, or if the gateway forwards a request when its interceptor fails.
