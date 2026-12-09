<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# ADR-0003: Consume a pool and add the exchange resources to it

- Status: Proposed
- Date: 2026-12-08
- Deciders: Dave Roberts (SA)

## Context
Token exchange needs, on the pool: a resource server for the tool scopes and one for the agent scope, four kinds of app client, and a managed login domain version 2. Users, tenants and the trigger that writes `tenant_id` are the identity provider's business. A consumer builds against a producer's published interface and never owns the producer's resources (standard §1.1).

The `tenant-identity` `shared-pool` deployment is a long-lived fixture that other samples' runs share. It has no managed login domain, no resource server, and keeps the exchange flows off on its own client (tenant-identity ADR-0039, threat M-12), so its pool has no token endpoint. A spike that added the resources to a copy of the pool showed the exchange works with the trigger code unchanged on topology `shared-pool`, where an exchanged token carries one `tenant_id`; on `shared-pool-multi-tenant` the trigger emits `tenants` instead. A new domain also refuses the token endpoint for about a minute, and parallel runs on one pool would race to create and remove it.

Decision drivers: no change to a pool another sample's runs depend on; the construct stays usable on any pool; the demo and the test show the composition with the producer's own code.

## Options considered
### Option 1: Add the resources to the shared fixture
Pros: nothing extra to deploy. Cons: changes a pool and its posture (a domain, exchange clients) for every other sample's run; a domain removed by one run breaks another.
### Option 2: The sample builds a pool of its own, with its own trigger
Pros: full control. Cons: duplicates the identity sample and re-implements the tenant and user model; shows no composition.
### Option 3: The construct takes any pool as a prop; the demo and the test deploy a `tenant-identity` `shared-pool` of their own and add the domain and the exchange resources to that copy
Pros: the pattern is one construct a consumer drops onto its own pool; the trigger is the producer's code unchanged; the fixture is never touched; the domain belongs to the stack that needs it. Cons: a second producer deployment costs deploy time; the producer's stack and parameter names are fixed per topology, so the second deployment runs in a Region where no fixture runs. The producer publishes its parameters in the Region's parameter store, and the repository's integration runs reuse a pool when those parameters exist, so another sample's run that starts in the same Region adopts this pool and its teardown then deletes it under this run.

## Decision
Option 3. The construct creates the resource servers, the clients and the secrets and removes them on delete. The clients and secrets carry the deployment's prefix. The two resource server identifiers (`tools` or the `audience` prop, and `agent`) are not prefixed, so one deployment of the construct exists per pool and a pool that already holds a resource server with either identifier makes the deploy fail with a clear message; the leftover check matches the identifiers the sample created. It never changes the pool's trigger, user attributes, users or existing clients, and it never creates the managed login domain, because a pool has one domain and removing it would break the consumer. The demo stack creates the domain on its own pool, and the integration test polls with a probe exchange until the token endpoint answers before it signs anyone in. The integration test is the reference for the composition: it deploys the producer through its documented deploy path, uses its `/platform/*` API and parameters, and tears down what it deployed.

What a `tenant-identity` deployment needs before the sample can consume it: topology `shared-pool` only, a managed login domain version 2, and the resource servers and clients the construct adds; the producer's own app client stays as it is and is the sign-in client.

## Consequences
M-16 (the consumed pool is left as found) is checked by a describe of the pool, clients and resource servers after teardown. The Region of the demo must hold no `tenant-identity` deployment the run did not create, and must support AgentCore Gateway with interceptors, AgentCore Runtime and Cognito token exchange; the precheck compares the Region with a short list of Regions known to support all three and stops with that list otherwise (no Region is verified yet, open-questions Q-1). The Region is reserved for this sample's own pool in the test account, so no other sample's run starts there while this one runs. A producer change that suffixes the stack and parameter names would lift that limit and needs an ADR in the producer (open question Q-1). Revisit if the producer publishes a domain.
