<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Drive the integration test with integ-runner

- Status: Proposed
- Date: 2026-12-08
- Deciders: Dave Roberts (Partner Solutions Architect)

## Context
The sample deploys one stack of its own and reuses the `tenant-identity` shared pool, which the test never owns or destroys. Standard §5.2 offers integ-runner, and the CDK CLI driver for tests with several independent stacks.

## Decision
integ-runner with `--force` and `--update-on-failed`, one test file `test/integ.layered.ts`, assertions in a `postDeploy` hook that run the step table of `integration-test.md`. One stack gives the CDK CLI driver nothing to parallelise. The task fails when `AWS_REGION` is unset. If the shared pool is missing, the task stops with the command that deploys it; it does not deploy it, because the shared pool is a fixture a run must never own.

## Consequences
Revisit and move to the CDK CLI driver if a second stack of the sample's own (a second region, a second pool) is added.
