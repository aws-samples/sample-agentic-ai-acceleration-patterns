<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Use IAM inbound auth on the Runtime with a gateway-only policy

- Status: Proposed
- Date: 2026-12-09
- Deciders: Dave Roberts (SA)

## Context
The agent's Runtime sits behind the agent gateway, where the first exchange happens. A caller that reaches the Runtime directly with a token the Runtime accepts skips the exchange, the agent match and the session derivation. Spike S-5 (2026-12-08) ran the Runtime with a JWT authorizer (`allowedAudience` = the shared audience) and left the direct path open: anyone holding a valid exchanged token could call the Runtime. The restriction `allowedWorkloadConfiguration` that could limit a JWT-authorized Runtime to gateway traffic was not tested.

Spike S-6 (2026-12-09) ran the Runtime with IAM inbound auth (no authorizer), a gateway target with outbound credential type `GATEWAY_IAM_ROLE` (SigV4), and a resource policy on the Runtime.

Decision drivers: the direct path must be closed for tokens and for IAM principals alike (P-11); the control must be testable with a positive control; the Runtime must receive the session and user ids (ADR [derive-the-runtime-session-and-user-id-in-the-interceptor](./derive-the-runtime-session-and-user-id-in-the-interceptor.md)).

## Options considered
### Option 1: JWT authorizer on the Runtime, open to any valid token
Pros: the Runtime sees the bearer token. Cons: the direct path is open (S-5); the agent would see the exchanged token in `Authorization`, not the agent's own token.

### Option 2: JWT authorizer on the Runtime with `allowedWorkloadConfiguration`
Intended to admit only the gateway's workload. Pros: stays in the token world. Cons: not tested; it does not remove the need to carry the agent's own token in another header.

### Option 3: IAM inbound auth with a resource policy that names the gateway role
The Runtime has no authorizer. A resource policy allows `InvokeAgentRuntime` and `InvokeAgentRuntimeForUser` for the gateway role and denies the same two actions for every principal whose `aws:PrincipalArn` is not that role. The gateway's role has the same two actions in its identity policy. Pros: tested closed (below); a bearer token is refused by the auth method; the user id header works (`InvokeAgentRuntimeForUser`). Cons: the deny covers two actions only; the endpoint's resource policy is untested.

## Decision
Option 3. The gateway role's trust names the AgentCore service principal with `aws:SourceAccount` and `aws:SourceArn` set to the gateway's ARN, so another gateway or account cannot assume it. In S-6 the gateway was reached normally (200); a direct `InvokeAgentRuntime` from an Admin role, with and without a user id, failed with `AccessDeniedException` from the explicit deny; a direct HTTPS call with a valid exchanged token or the user token as bearer returned 403 `Authorization method mismatch`. The resource policy was written in 0.2 s.

## Consequences
`StopRuntimeSession` and `GetAgentCard` are not in the policy, and the endpoint resource policy was not tested: both stay open items in the threat model and the README must not call them safe. Another role assuming the gateway role is untested (the trust is set, not attacked). In a template the role must exist before the gateway, and its trust names the gateway ARN, while the resource policy names the role: a circular reference that plan U-2 solves, by an account condition and a fixed gateway name pattern in the trust or by a second pass. An integration step per deny case, each with a positive control first, holds the decision in place. Revisit if `allowedWorkloadConfiguration` is tested and found to close the direct path as well.
