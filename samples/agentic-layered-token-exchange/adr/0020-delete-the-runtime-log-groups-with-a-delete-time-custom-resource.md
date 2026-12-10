<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# ADR-0020: Delete the Runtime log groups with a delete-time custom resource

- Status: Proposed
- Date: 2026-12-09
- Amends: [ADR-0010](./0010-re-implement-the-gateway-wiring-instead-of-importing-it.md)
- Deciders: Dave Roberts (SA)

## Context
The platform creates an agent Runtime's log group on the first log line. The group is named `/aws/bedrock-agentcore/runtimes/<Runtime name>-<10 characters>-DEFAULT`, sits outside the stack, has no retention and survives `cdk destroy`. An earlier end-to-end run listed it as a leftover on 2026-12-09. The 10 characters are part of the Runtime id, which exists only after the Runtime does. The Runtime's role may create the group, so the group may also appear again after a delete if a late line arrives.

Decision drivers: a destroy leaves no log group of the sample; least privilege for the one function that deletes; no circular dependency; a failed cleanup must fail the delete visibly, not hang it.

## Options considered
### Option 1: Own the group in the stack by its name
The name needs the Runtime id, so the group must be created after the Runtime. CloudFormation then deletes the group before the Runtime, while the Runtime is still alive and can write. A log drain between the two cannot fix this, because the drain must sit after the Runtime on delete and before the group, and the group already depends on the Runtime (a cycle). The platform may also create the group first, so the stack's create fails with an existing group.
### Option 2: A delete-time custom resource that exists before the Runtime
The Runtime depends on the resource, so on delete the Runtime goes first and CloudFormation waits for it. The resource then waits 90 seconds for late lines and deletes every group that starts with `/aws/bedrock-agentcore/runtimes/<Runtime name>-`. The Runtime name is known at synth and holds a hash of the construct path, so the prefix reaches no other Runtime. Pros: works whatever the id is; one function for all agents; one explicit grant per Runtime. Cons: a Lambda function and a 90 second wait on delete; the grant is a name prefix, not an exact name.
### Option 3: Leave the group and document it
Pros: nothing to build. Cons: every destroy leaves a group with no retention, which the sample's own destroy check reports.

## Decision
Option 2. `RuntimeLogCleanup` (`src/observability/runtime-log-cleanup.ts`) holds one function and one custom resource per Runtime. The role may call `logs:DeleteLogGroup` on the prefix of each Runtime name and `logs:DescribeLogGroups` on all log groups, which the API cannot narrow; the function asks for one prefix and checks the name again before deleting. A group that is already gone is not an error. Any other error answers FAILED at once, so the stack's delete stops with a reason instead of waiting an hour. The function has no permission to write logs, so it creates no group itself. Each wildcard has an acknowledgment that says what it still allows (threat-model T-36).

## Consequences
A destroy leaves no Runtime log group; the leftover phase of `scripts/integ.sh` is the check (a surviving log group of the demo stack's agents fails the run). The delete takes about 90 seconds longer than the Runtime alone. A Runtime log group has no retention while the stack lives; a deployment that needs one sets it on the group after the first call, or adds a log-group subscription of its own. If the platform names the group differently in a later version, the cleanup finds nothing and the leftover phase reports the leftover, so the check holds the decision in place. A unit test runs the function's source with a fake SDK for create, delete, an already-deleted group and a failure.
