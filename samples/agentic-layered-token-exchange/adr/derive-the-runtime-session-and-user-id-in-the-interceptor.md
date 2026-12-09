<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Derive the Runtime session and user id in the interceptor

- Status: Proposed
- Date: 2026-12-09
- Deciders: Dave Roberts (SA)

## Context
Each AgentCore Runtime session runs in its own microVM. The session is chosen by a session id header, at least 33 characters (documented on the AgentCore quotas page, read 2026-12-09), and the platform can bind it to a user id header. On platform version V2 a session is pinned to the user id that created it and a call that names another user id on that session is refused. A client that picks the session id can land in another user's microVM unless the platform refuses it, and a client that picks the user id can name another user.

Spike S-6 (2026-12-09) tested this through the agent gateway: the client sent its own values under all four header names and the agent saw only the interceptor's for three of them; a session id supplied by the client did not choose the microVM. The user id header is not visible to the agent, so its overwrite is inferred from pinning.

Decision drivers: the caller must not pick the session or the user (P-10); two users, two tenants or two conversations never share a microVM; the cost of a guessed session id must be a refusal; the client's input must have a fixed form; one user must not be able to take unlimited capacity unnoticed.

## Options considered
### Option 1: The client sends the session id
Pros: no code. Cons: the client chooses the microVM; a guessed or shared id puts users in one session unless pinning catches it.
### Option 2: The interceptor derives both ids from verified claims
Session id: SHA-256 of `<tenant>|<user sub>|<agent client id>|<conversation id>`, 64 hex characters. The conversation id is the client's `X-Conversation-Id`; it must match `^[A-Za-z0-9_-]{1,64}$`, absent means `default`, and anything else is refused with `invalid conversation id`. User id: `<tenant>_<user sub>`. The interceptor builds the outgoing request from an allow-list, so no client value under any AgentCore header name is forwarded. Pros: separates users, tenants, agents and conversations by construction; the hash is not guessable from outside; the pinning refuses reuse under another user id even if a hash were guessed. Cons: a few lines of interceptor code; the conversation id is a client value, so one user can open as many sessions as it has unique ids (spec §8).
### Option 3: The platform assigns the session
The gateway returns a session id when none is sent and the client reuses it. Pros: no derivation. Cons: the client carries the id and can send another; separation then rests on pinning alone.

## Decision
Option 2. S-6 results: same user and conversation gave the same microVM (call counter 1, 2, 3); a second user in the tenant with the same conversation id gave a new microVM; a user in another tenant gave a new microVM; the same user with another conversation id gave a new microVM; with the session id fixed and the user id changed for that session, the call was refused with 403 `Access denied.` and returned to 200 with the real value. The conversation id pattern and the refusal are a design rule, not a spike result.

## Consequences
If a target sets `allowedRequestHeaders`, it must also list the session id and user id headers: in our own test the gateway otherwise replaced the session id with its own value on every call, so every call landed in a new microVM. The design sets none. A session ends after 15 minutes idle or 8 hours, as the AgentCore quotas page states (read 2026-12-09, not tested here); a conversation longer than that needs a new conversation id (open-questions Q-8). One user can still open many sessions: the account has 5,000 active session workloads (2,500 outside US East (N. Virginia) and US West (Oregon)) and 25 new sessions per second by default, and the sample builds no per-user cap (open-questions Q-16); the README names a cap in its hardening checklist. A session keeps its container after a Runtime image update, so a test that needs the new code uses a new conversation id. The agent never sees the user id header. A session created with no user id stays unpinned, so the interceptor always sets one. The decision is held in place by U-2 unit tests (the derivation for fixed inputs, every conversation id rule, a user id header on every outgoing request) and integration steps 20 to 22 and 27; pinning itself is shown on a test-only Runtime, not through the interceptor. Revisit if pinning is not available on the platform version in use.
