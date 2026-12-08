<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Consume a pool and add the exchange resources to it

- Status: Proposed
- Date: 2026-12-08
- Deciders: Dave Roberts (Partner Solutions Architect)

## Context
Token exchange needs, on the pool: a resource server with the tool scopes, three kinds of app client, and a managed login domain version 2. Users, tenants and the trigger that writes `tenant_id` are the identity provider's business. `tenant-identity` `shared-pool` is a long-lived fixture that every integration run reuses and never destroys. A consumer builds against a producer's published interface and never owns the producer's resources (standard §1.1).

## Options considered
### Option 1: The sample creates its own pool
Pros: full control of the trigger, the domain and the clients; nothing shared to damage. Cons: duplicates the identity sample; shows no composition; the tenant and user model would be re-implemented.
### Option 2: The construct takes any pool as a prop and adds the resource server, clients and secrets to it; the demo passes the `tenant-identity` shared pool
Pros: the pattern is one construct a consumer drops onto its own pool; the demo shows the composition. Cons: the construct changes a pool it does not own, so teardown must remove exactly what it added and the shared fixture must tolerate the additions; the shared pool's trigger must write `tenant_id` on exchange, which is checked by spike S-1.
### Option 3: Fall back to Option 1 only if spike S-1 fails
Pros: keeps Option 2 as the plan with a defined exit.

## Decision
Option 2 with Option 3 as the exit. The construct creates the resource server, the clients and the secrets with names carrying the deployment's prefix, and removes them on delete. It never changes the pool's trigger, user attributes, users or existing clients. If spike S-1 shows the shared pool's trigger does not run or does not write `tenant_id` on exchange, or that a scope granted through `tenant-identity` is not held in an exchange, the demo creates its own pool with a small trigger and the construct stays as it is.

## Consequences
The managed login domain is a pool-level resource: the construct requires one and creates none, because a pool has one domain and removing it would break the consumer. The demo adds one to the shared pool only when absent, records that it did, and removes it only then. Revisit after spike S-1.
