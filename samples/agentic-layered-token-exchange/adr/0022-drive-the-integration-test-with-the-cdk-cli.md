<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# ADR-0022: Drive the integration test with the CDK CLI

- Status: Accepted
- Date: 2026-12-10
- Deciders: Dave Roberts (SA)
- Supersedes: [ADR-0004](./0004-drive-the-integration-test-with-integ-runner.md)

## Context
[ADR-0004](./0004-drive-the-integration-test-with-integ-runner.md) chose integ-runner because the sample had one stack, and named the trigger for revisiting: a second stack of the sample's own. The integration test now deploys six stacks from `test/integ.layered.ts`: the demo stack, a stack of test roles, a stack of test-only tool gateway and scratch resources, two stacks of test-only agent gateways with Runtimes (a throwing interceptor and a sleeping interceptor), and one stack with a Runtime for the direct-call step. They deploy two at a time (`--concurrency 2`). The steps need the stacks' outputs as a handles file, some steps change IAM policies mid-run, and the leftover check after the destroy cannot run inside integ-runner's `postDeploy`.

Decision drivers: a failed run must leave nothing behind that the sample created; the order of the producer, the stacks and the tenants is fixed by the driver and not by the tool; the test uses only what a consumer could use; the leftover check runs after the destroy.

## Options considered
### Option 1: integ-runner with a wrapper script
Pros: the repository's default driver. Cons: the steps run in `postDeploy`, before the destroy that they must be followed by; six stacks and the concurrency limit live outside it; the handles file would need a custom resource or a second pass.
### Option 2: The CDK CLI driver
`scripts/integ.sh` deploys the six stacks with `--exclusively --concurrency 2`, runs the step table with `test/integ/run.ts` (ts-node), destroys the stacks, and runs the leftover check, from an exit trap that also covers a failed run. Pros: full control of order, concurrency and cleanup; fits several independent stacks; standard §5.2 offers it for this case. Cons: more script to own; no snapshot test.

## Decision
Option 2. Phases and their order are in the header of `scripts/integ.sh` and in [integration-test.md](../integration-test.md). The producer is deployed with its own tag (`owner=layered-token-exchange`); the precheck treats only tagged stacks as owned and stops on an untagged producer unless `INTEG_USE_EXISTING_PRODUCER=1` says to consume it ([ADR-0003](./0003-consume-a-pool-and-add-the-exchange-resources-to-it.md)).

## Consequences
Everything ADR-0004 decided about ownership, the exit trap and `cleanup` still holds; only the driver changes. The decision is held in place by the leftover phase of `scripts/integ.sh`, which fails the run on any resource of the run that is left. Revisit when the integ-runner can run steps after the destroy.
