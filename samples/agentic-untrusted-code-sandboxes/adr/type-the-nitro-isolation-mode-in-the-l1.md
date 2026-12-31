<!-- Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved. -->
<!-- SPDX-License-Identifier: MIT-0 -->
# Type the `nitro` isolation mode in the L1 on aws-cdk-lib 2.280.0

- Status: Accepted
- Date: 2026-12-31
- Deciders: Dave Roberts (Partner Solutions Architect)
- Amends: [ADR-0023](0023-ship-a-compiled-package-with-a-handler-tree-on-the-pinned-cdk-and-sdk.md)
- Links: [PR 171](https://github.com/aws-samples/sample-agentic-ai-acceleration-patterns/pull/171) (the Dependabot bump this change replaces)

## Context

ADR-0023 set the task definition's
`TrustedExecutionConfiguration.IsolationMode` with `addPropertyOverride`,
because the L1 at `aws-cdk-lib` 2.274.0 had no such property, and kept a
premise test that fails once a newer `aws-cdk-lib` types it. The sample now
moves to `aws-cdk-lib` 2.280.0 with `agentic-runtime-isolation`, and that
release's `CfnTaskDefinition` has `trustedExecutionConfiguration`
(`isolationMode`), so the premise test fails as designed.

## Decision

Set `trustedExecutionConfiguration: { isolationMode: 'ISOLATED_SANDBOX' }`
on the `CfnTaskDefinition` and drop the override. The
`CloudFormation-Validate::F3002` acknowledgment for the property goes too,
because the 2.280.0 schema knows it. The synthesised
`TrustedExecutionConfiguration` is unchanged. The premise test becomes a
test that the L1 types the property and that the task definition carries
exactly `{ IsolationMode: 'ISOLATED_SANDBOX' }`; the existing synth test
that asserts the property stays.

## Consequences

The task definition has no raw override left, so a typo in the property
name fails to compile. The sample needs `aws-cdk-lib` 2.280.0 or later.
