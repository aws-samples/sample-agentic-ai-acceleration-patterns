<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# ADR-0009: Publish one JSON parameter

- Status: Accepted
- Date: 2026-12-08
- Deciders: Dave Roberts (SA)

## Context
Parameter Store allows three `PutParameter` transactions per second per account by default (Systems Manager quotas page, read 2026-12-09), and test stacks that publish many parameters have failed on delete. The samples map in `ARCHITECTURE.md` records one JSON document per sample.

## Decision
The demo stack publishes one parameter, `/application-plane/shared/token-exchange/layered`, holding the document in specification §6.4. The construct writes nothing. The integration test's stack publishes nothing; the integ app reads the construct's read-only properties for the values the test needs.

## Consequences
A consumer parses one document and checks its `version`. A new field is added under the same `version` only when optional. A CDK test asserts the construct writes no parameter and the demo stack writes exactly one; integration step 25 checks none is left after teardown.
