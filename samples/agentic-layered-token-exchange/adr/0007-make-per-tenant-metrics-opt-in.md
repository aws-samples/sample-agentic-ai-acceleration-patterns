<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# ADR-0007: Make per-tenant metrics opt-in

- Status: Proposed
- Date: 2026-12-08
- Deciders: Dave Roberts (SA)

## Context
A per-tenant CloudWatch custom metric multiplies by tenants. Three metrics (exchanges, refusals, latency) at two hops come to six per tenant, so ten thousand tenants make tens of thousands of custom metrics. The standard asks for per-tenant observability where practical.

## Decision
Per-tenant EMF metrics are off by default (`perTenantMetrics`), and the construct warns about the cost at synth when they are on. With them off, the same figures are top-level fields of the structured audit lines, and a Contributor Insights rule keyed on `tenant` gives the top tenants by exchanges and by refusals at a rate per rule and matched event, not per tenant.

## Consequences
A deployment with few tenants turns the metrics on; one with many keeps the rules. Both read the verified `tenant` field only. A CDK test asserts no per-tenant metric resource exists with the prop off and that the synth warning appears with it on.

Note, 2026-12-09: the decision is implemented. With the prop on, the two interceptors write an embedded-metric line (`Exchanges` and `Refusals`, dimensions `tenant` and `hop`) after each audit line and synth warns about the cost. Exchange latency is not emitted, because the call sites time nothing. The Contributor Insights rules (`Exchanges`, `Refusals`) exist with the prop off and on. The CDK test in `test/observability/observability.cdk.test.ts` holds it in place.
