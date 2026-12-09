<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Derive the Runtime session and user id in the interceptor

- Status: Proposed
- Date: 2026-12-09
- Deciders: Dave Roberts (SA)

## Context
Each AgentCore Runtime session runs in its own microVM. The session is chosen by a session id header, at least 33 characters, and the platform can bind it to a user id header. On platform version V2 a session is pinned to the user id that created it and a call that names another user id on that session is refused. A client that picks the session id can land in another user's microVM unless the platform refuses it, and a client that picks the user id can name another user.

Spike S-6 (2026-12-09) tested this through the agent gateway: the client sent its own values under all four header names and the agent saw only the interceptor's; a session id supplied by the client did not choose the microVM.

Decision drivers: the caller must not pick the session or the user (P-10); two users, two tenants or two conversations never share a microVM; the cost of a guessed session id must be a refusal.

## Options considered
### Option 1: The client sends the session id
Pros: no code. Cons: the client chooses the microVM; a guessed or shared id puts users in one session unless pinning catches it.
### Option 2: The interceptor derives both ids from verified claims
Session id: SHA-256 of `<tenant>|<user sub>|<agent client id>|<conversation id>`, 64 hex characters. The conversation id is the client's `X-Conversation-Id` and defaults to `default`. User id: `<tenant>_<user sub>`. Every inbound `X-Amzn-Bedrock-AgentCore-Runtime-*` header is dropped first. Pros: separates users, tenants, agents and conversations by construction; the hash is not guessable from outside; the pinning refuses reuse under another user id even if a hash were guessed. Cons: a few lines of interceptor code; the conversation id is a client value, so a client can open as many sessions as it likes for itself.
### Option 3: The platform assigns the session
The gateway returns a session id when none is sent and the client reuses it. Pros: no derivation. Cons: the client carries the id and can send another; separation then rests on pinning alone.

## Decision
Option 2. S-6 results: same user and conversation gave the same microVM (call counter 1, 2, 3); a second user in the tenant with the same conversation id gave a new microVM; a user in another tenant gave a new microVM; the same user with another conversation id gave a new microVM; with the session id fixed and the user id changed in a test switch of the interceptor, the call was refused with 403 `Access denied.` and returned to 200 with the real value.

## Consequences
If a target sets `allowedRequestHeaders`, it must also list the session id and user id headers: in our own test the gateway otherwise replaced the session id with its own value on every call, so every call landed in a new microVM. The design sets none. A session ends after 15 minutes idle or 8 hours, as the AgentCore documentation states (not tested here); a conversation longer than that needs a new conversation id (open-questions). A session keeps its container after a Runtime image update, so a test that needs the new code uses a new conversation id. The conversation id's allowed length and characters are fixed in the build and tested there. The agent never sees the user id header. A session created with no user id stays unpinned, so the interceptor always sets one. Revisit if pinning is not available on the platform version in use.
