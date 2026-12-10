<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# ADR-0019: Use IAM inbound auth on the Runtime with a gateway-only policy

- Status: Accepted
- Date: 2026-12-09
- Deciders: Dave Roberts (SA)

## Context
The agent's Runtime sits behind the agent gateway, where the first exchange happens. A caller that reaches the Runtime directly with a token the Runtime accepts skips the exchange, the agent match and the session derivation. Spike S-5 (2026-12-08) ran the Runtime with a JWT authorizer (`allowedAudience` = the shared audience); it did not close the direct path and did not test it. The restriction `allowedWorkloadConfiguration` that could limit a JWT-authorized Runtime to gateway traffic was not tested either.

Spike S-6 (2026-12-09) ran the Runtime with IAM inbound auth (no authorizer), a gateway target with outbound credential type `GATEWAY_IAM_ROLE` (SigV4), and a resource policy on the Runtime that allowed the gateway role and denied the two invoke actions to other principals.

The AgentCore quotas page (read 2026-12-09) lists seven data-plane APIs: `InvokeAgentRuntime`, `InvokeAgentRuntimeCommand`, `InvokeAgentRuntimeWithWebSocketStream`, `InvokeAgentRuntimeCommandShell`, `StopRuntimeSession`, `GetAgentCard` and `GetRuntimeProtectedResourceMetadata`; `InvokeAgentRuntimeForUser` is the IAM action behind the user id header. The command and shell actions run a command inside a session's microVM, which holds a user's two tokens while a call is in flight.

Decision drivers: the direct path must be closed for tokens and for IAM principals alike (P-11); the control must be testable with a positive control; actions the policy does not name, including actions the platform adds later, must not be open; a deploy and a teardown must not be locked out; an operator must be able to stop a session while the resource policy denies it every invoke action; the Runtime must receive the session and user ids ([ADR-0015](./0015-derive-the-runtime-session-and-user-id-in-the-interceptor.md)).

## Options considered
### Option 1: JWT authorizer on the Runtime, open to any valid token
Pros: the Runtime sees the bearer token. Cons: the direct path was not closed (S-5); the agent would see the exchanged token in `Authorization`, not the agent's own token.

### Option 2: JWT authorizer on the Runtime with `allowedWorkloadConfiguration`
Intended to admit only the gateway's workload. Pros: stays in the token world. Cons: not tested; it does not remove the need to carry the agent's own token in another header.

### Option 3: IAM inbound auth with an allow for the gateway role and a `NotAction` deny for everyone else
Statement A allows the gateway role the two actions `InvokeAgentRuntime` and `InvokeAgentRuntimeForUser` only. Statement B is a Deny with `NotAction` (the control-plane list), a `StringNotEquals` condition on `aws:PrincipalArn` naming the gateway role (and the session operator role when one is set), and not `NotPrincipal`; it denies every other principal every `bedrock-agentcore` action that is not on the list, which holds the read, list, update and delete actions of the Runtime and its endpoint and the read, write and delete actions of the resource policy (specification R-15). Statement C, only when the optional construct prop `sessionOperatorRole` is set, denies that role every action that is not `StopRuntimeSession` or on the control-plane list, so the resource policy denies it every invoke action. Pros: every data-plane action is denied, including ones added later; the control plane stays governed by identity policies, so a deploy and a teardown are not locked out; a bearer token is refused by the auth method (S-6); an operator can stop a session and the resource policy denies it every invoke action; no deployment role is named by ARN. Cons: the `NotAction` deny and the control-plane list are untested and may lock something out; the control-plane action names must be read from the Service Authorization Reference; the control plane stays open to any principal whose identity policy allows it (see the residual in Consequences).

### Option 4: IAM inbound auth with a deny of the two invoke actions only
What S-6 tested. Pros: tested for one Admin role. Cons: every other action stays open to any principal whose identity policy allows it, including the command and shell actions.

## Decision
Option 3. The policy shape is the one in specification R-15. The smoke deploy (2026-12-09, `sessionOperatorRole` unset; statement C is first tested in step 19) tested it: statement B is accepted on the Runtime and on the endpoint ARN, five data-plane actions were refused live for an Admin role and for a throwaway role with a broad identity policy, three others at the policy level only, and a deploy, an update and a teardown work under statement B. Two changes came out of it: each policy names only its own resource, and the control-plane list is the nine actions whose resource type is the Runtime or its endpoint (the service refuses the others in a resource policy), read from the Service Authorization Reference on 2026-12-09. If statement B locks something out, the fallback is Option 4 extended with a deny of the eight named actions plus each further action a test shows open. The break-glass for stopping a session is to set `sessionOperatorRole` and deploy; no principal is added by hand to the invoke path. The policy closes the data plane and nothing more: the residual is stated in Consequences.

The gateway role's trust names the AgentCore service principal with `aws:SourceAccount` and `aws:SourceArn` set to the gateway's ARN, so another gateway or account cannot assume it. What S-6 observed (Option 4's policy): the gateway was reached normally (200); a direct `InvokeAgentRuntime` from an Admin role, with and without a user id, failed with `AccessDeniedException` from the explicit deny; a direct HTTPS call with a valid exchanged token or the user token as bearer returned 403 `Authorization method mismatch`. The resource policy was written in 0.2 s.

## Consequences
Residual: the resource policy closes the data plane. Any principal whose identity policy lets it write or delete the Runtime's resource policy, or update the Runtime or its endpoint, can reopen the path or swap the image, so that permission is as sensitive as reading the client secrets, and the sample does not restrict it (threat T-34). The README's hardening checklist restricts those actions to the deployment role, and the construct's documentation of `sessionOperatorRole` says the operator's identity policy must grant `StopRuntimeSession` and nothing else on the Runtime, because the resource policy cannot narrow what the identity policy grants inside the control-plane list. An alarm covers resource-policy writes and deletes and on Runtime and endpoint updates by every principal, with no exclusion, so a deploy raises it.

Statement C, the three actions checked at the policy level only, and a live call refused by the endpoint policy alone are untested; the README does not call the Runtime safe from direct calls beyond the tested claim (spec §6.5). Another role assuming the gateway role is untested (the trust is set, not attacked). In a template the role must exist before the gateway, and its trust would name the gateway ARN, while the resource policy names the role: a circular reference that the construct solves with the account condition and the pattern `gateway/<name>-*` in the trust, in one template. The decision is held in place by integration step 19 (each deny case with a positive control first, each of the eight actions, on the endpoint ARN and with a non-Admin role; each throwaway role, in the cases that rely on the resource policy, holds a broad `bedrock-agentcore` identity policy on the Runtime, so only the resource policy can refuse; one case records, with the broad operator role, that a resource policy write is not refused by statement C, the residual above) and the smoke deploy. Revisit if `allowedWorkloadConfiguration` is tested and found to close the direct path as well.
