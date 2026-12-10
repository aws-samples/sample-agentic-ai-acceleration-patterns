<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# ADR-0004: Drive the integration test with integ-runner

- Status: Superseded by [ADR-0022](./0022-drive-the-integration-test-with-the-cdk-cli.md)
- Date: 2026-12-08
- Deciders: Dave Roberts (SA)

## Context
The sample deploys one stack of its own on a `tenant-identity` `shared-pool` deployment that the test also deploys and destroys. Standard §5.2 offers integ-runner, and the CDK CLI driver for tests with several independent stacks. integ-runner runs assertions in `postDeploy` and destroys afterwards, so a step that checks what is left after the destroy cannot run inside it. The test also creates tenants, users and scope-catalogue entries through the producer's `/platform/*` API outside any stack, which a failed run leaves behind.

Decision drivers: a failed run must leave nothing behind that the sample created; the producer deployment must exist before the integ app synthesises and must be destroyed after the demo stack; ownership of a deployment must be decidable; the test uses only what a consumer could use.

## Options considered
### Option 1: integ-runner with a wrapper script
integ-runner deploys the demo stack, runs the assertions in `postDeploy` and destroys it; a wrapper script does what cannot sit inside it (the producer, the leftover check, the exit trap). Pros: the repository's default driver; one stack needs nothing more. Cons: the order of the producer and the demo stack lives in a script outside integ-runner.
### Option 2: The CDK CLI driver
A script deploys, tests and destroys each stack itself. Pros: full control of order and of the cleanup; fits several independent stacks. Cons: more script to own for one stack; no snapshot test.

## Decision
Option 1: integ-runner with `--force` and `--update-on-failed`, one test file `test/integ.layered.ts`, assertions in a `postDeploy` hook that run the step table of `integration-test.md`, wrapped by `scripts/integ.sh`. The wrapper runs integ-runner, then the leftover check (nothing the sample created remains, the consumed pool holds only what it held before the run), and removes the demo tenants and users from an exit trap, so a failed run cleans up too. `scripts/integ.sh cleanup` runs the same removal after an interruption. The task fails when `AWS_REGION` is unset. The test deploys the producer through its documented deploy path and reuses nothing it did not create. The run's own deployment carries a CloudFormation stack tag (the run id and `owner=layered-token-exchange`); the precheck and `cleanup` treat only tagged stacks as owned. A tagged leftover is removed by `cleanup`; an untagged producer deployment in the Region stops the task with a message, because adding a domain to a shared fixture is not allowed ([ADR-0003](./0003-consume-a-pool-and-add-the-exchange-resources-to-it.md)).

The wrapper runs in phases, because the integ app reads the pool at synth and the producer's pool holds the demo stack's domain and clients: (1) precheck; (2) deploy the producer and wait until it is ready; (3) integ-runner (deploy the demo stack and the test-only resources of steps 6, 17 and 22, run the steps in `postDeploy` in the execution order stated in the outline's driver wrapper section, destroy the demo stack and the test-only resources); (4) destroy the producer; (5) the leftover check and the removal of demo tenants and users, in an exit trap that also runs when an earlier phase fails.

## Consequences
One stack gives the CDK CLI driver nothing to parallelise. The integ app reads the construct's read-only properties, so the test uses only what a consumer could use. The decision is held in place by integration steps 1 (precheck) and 25 (leftover check after teardown, including an interrupted run followed by `cleanup`). Revisit and move to the CDK CLI driver if a second stack of the sample's own (a second region, a second pool) is added.
