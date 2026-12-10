<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# ADR-0010: Re-implement the gateway wiring instead of importing it

- Status: Proposed
- Date: 2026-12-08
- Amended by: [ADR-0020](./0020-delete-the-runtime-log-groups-with-a-delete-time-custom-resource.md)
- Deciders: Dave Roberts (SA)

## Context
`agentic-runtime-isolation` builds a tools gateway with a REQUEST interceptor, a log drain and an ingress. Its package entry (`src/index.ts`) exports `ToolsGateway`, `ToolTarget` and the token constructs for consumers. Standard §1.1 allows build-time reuse through a producer's package entry, with an ADR for the first such dependency, and forbids importing by relative path.

Reading its source shows the exports are built around that sample's own design. `ToolsGateway` takes the ingress's OIDC issuer, the ingress role ARN that the interceptor requires as `act.sub`, and a KMS key that signs tenant contexts; its interceptor verifies a signed transaction token; its `ToolTarget` writes Cedar policies against an entitlement store. None of these exists here, where Cognito is the issuer, `act` names an agent client, and grants are scopes.

Decision drivers: no dependency on a design this sample deliberately differs from; no code in the sample that has no use here; the log group ownership and drain pattern must still be followed (a gateway and an API write logs late).

## Options considered
### Option 1: Import `ToolsGateway`, `ToolTarget` and the log drain
Pros: less code. Cons: the props would need the signing key, the ingress role and the policy engine, which this design does not have; the sample would depend on a design it deliberately differs from, and a change there would break this one.
### Option 2: Copy the files
Cons: duplication with no link to the source; the copies drift.
### Option 3: Re-implement the small parts this design needs
A gateway with a custom JWT authorizer, one REQUEST interceptor and one target per tool; the log drain pattern for the gateway and the APIs. Pros: no dependency; each part is a few dozen lines. Cons: the drain pattern exists twice in the repository.

## Decision
Option 3. The sample declares no dependency on `agentic-runtime-isolation`, shares no imports with it, and copies the log-group ownership and drain pattern of the sibling samples: `tenant-identity` ADR-0024 (one log drain) and `agentic-runtime-isolation` ADR-0019 (teardown leaves no log group). The copy is in `src/shared/log-drain.ts`. The README says how the two differ: that sample mints its own signed token from an entitlement store, and this one uses Cognito as the issuer with `act` per hop and grants in scopes.

## Consequences
A fix to the drain pattern in one sample is applied to the other by hand. The decision is held in place by the sample's `.projenrc.ts` (it declares no dependency on `agentic-runtime-isolation`, checked in the U-6 review) and by integration step 25 (the leftover check finds no orphaned log group after destroy). Revisit if the repository extracts the drain into a shared package. Known limitation: the platform creates each demo agent's Runtime log group (`/aws/bedrock-agentcore/runtimes/<id>-DEFAULT`) outside the stack, with no retention, and destroy leaves it behind; the stack owns and drains the tool API's access log group only, and the Runtime role's log grant stays a wildcard because the Runtime id does not exist before the role.

Note, 2026-12-10: [ADR-0020](./0020-delete-the-runtime-log-groups-with-a-delete-time-custom-resource.md) deletes the Runtimes' log groups at destroy, so destroy no longer leaves them behind for the demo stack's agents.
