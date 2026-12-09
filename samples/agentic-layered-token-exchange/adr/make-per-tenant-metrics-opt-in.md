<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Make per-tenant metrics opt-in

- Status: Proposed
- Date: 2026-12-08
- Deciders: Dave Roberts (SA)

## Context
A per-tenant CloudWatch custom metric multiplies by tenants. Three metrics (exchanges, refusals, latency) at two hops come to six per tenant, so ten thousand tenants make tens of thousands of custom metrics. The standard asks for per-tenant observability where practical.

## Decision
Per-tenant EMF metrics are off by default (`perTenantMetrics`), and the construct warns about the cost at synth when they are on. With them off, the same figures are top-level fields of the structured audit lines, and a Contributor Insights rule keyed on `tenant` gives the top tenants by exchanges and by refusals at a rate per rule and matched event, not per tenant.

## Consequences
A deployment with few tenants turns the metrics on; one with many keeps the rules. Both read the verified `tenant` field only. A CDK test asserts no per-tenant metric resource exists with the prop off and that the synth warning appears with it on.
