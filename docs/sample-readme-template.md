# Sample README template

A copy-ready skeleton for a sample's `README.md`. It follows the section
order of [the Sample Standard §7](sample-standard.md#7-sample-readme) and
adds the habits that make a public sample easy to deploy, check and remove:
the steps most of the most-starred repositories in
[aws-samples](https://github.com/aws-samples) leave out, and the model README
of serverless-patterns (see [Where the habits come
from](#where-the-habits-come-from)). Where this template and the Sample
Standard differ, the Sample Standard wins.

The goal: a stranger deploys the sample, sees that it works, and removes it
completely, using only the README and the files it links.

## How to use it

1. Copy the block under [The template](#the-template) into
   `samples/<name>/README.md`.
2. Replace every `<placeholder>`. Delete each section or subsection marked
   `(optional)` that does not apply, and the API section when the sample has
   no API. Keep Observability and costs, and keep Known limitations unless
   the sample has none. Remove the deleted sections from the Contents list,
   and drop "(optional)" from the headings you keep.
3. Keep the section order. Keep the section names: other samples, the root
   README and review comments link to them. A section only this sample
   needs (for example "Who may report usage" in tenant-usage-metering) goes
   between Architecture and Deploy.
4. Check the result against [§9 of the Sample Standard](sample-standard.md#9-definition-of-done),
   which decides whether the sample is done, and the
   [README checks](#readme-checks) below, which are advice beyond it.

## Where the habits come from

The habits come from a read of the README headings of the 20 most-starred
non-archived repositories in `aws-samples` (snapshot 2026-12-01). Most of
them skip the steps that matter most to a stranger: a cleanup section, a cost
warning of its own, prerequisites with tool versions, the time to deploy, and
the output to expect after a step. The exception is
[serverless-patterns](https://github.com/aws-samples/serverless-patterns),
where the examples follow one model README with deploy, test and cleanup
sections. This template is that model for this repository.

## Where this template differs from other aws-samples READMEs

| Habit in other repositories | What this template does instead | Why |
|---|---|---|
| Status banner for maintenance mode | Left out | A known gap goes under Known limitations. |
| One architecture diagram as a PNG in `docs/images/` | Two draw.io diagrams in `diagrams/`, components first, then the AWS-icon diagram, each with its exported SVG and a one-sentence data path | Sample Standard §3 |
| Separate Test section | Two sections: Deployment integration test (one paragraph, details in `integration-test.md`) and End-to-end demo (`scripts/demo.sh`) | Sample Standard §5.2, §5.3, §7 |
| Separate Prerequisites, Clean up and Troubleshooting sections, where they exist | Subsections of Deploy (Troubleshooting is an optional addition) | Sample Standard §7 item 4 puts prerequisites and teardown in Deploy |
| Cost section | "Observability and costs", after the API section, with per-tenant cost attribution | Sample Standard §4.4 and the paragraph after §7 item 10 |
| Known limitations section | Top level, before the production hardening checklist | Sample Standard, paragraph after §7 item 10 |
| Security section that points to `CONTRIBUTING.md` | Security notes: identity model, trust boundaries, link to `threat-model.md` | Sample Standard §6, §7. Reporting a vulnerability is in the root `CONTRIBUTING.md`. |
| Contributing and License sections in each README | Left out. The header comment names the license, and the sample has a `LICENSE` file. | Sample Standard §1, §4.1. The root README covers contributing. |
| Examples index for a collection | Left out | The root README is the index (Sample Standard §8) |
| A generic title | A title that names the pattern and says "agentic" | Every sample in the repository is about agentic applications |
| "Customer", "end user" for the actors | "Vendor" and "tenant" (and "tenant users") | Sample Standard, Terminology |

## The template

````markdown
<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# <Pattern name> for agentic applications

<One paragraph: what the sample builds, which AWS services carry it, who calls
it (the vendor, a tenant, a tenant user, an agent), and the one thing it
guarantees about tenants.>

What this sample is NOT: <the explicit limits of the scope, one clause each.
Copy the list from section 1 of the specification.>

> [!IMPORTANT]
> This sample deploys AWS resources that cost money. See
> [Observability and costs](#observability-and-costs).
> It is sample code: deploy it in a non-production account with synthetic
> data, and review and harden it before you reuse any of it. No warranty is
> implied.

## Contents (optional)

- [Architecture](#architecture)
- [How it works](#how-it-works)
- [Deploy](#deploy)
- [Deployment integration test](#deployment-integration-test)
- [End-to-end demo](#end-to-end-demo)
- [API](#api)
- [Observability and costs](#observability-and-costs)
- [Security notes](#security-notes)
- [Known limitations](#known-limitations)
- [Production hardening checklist](#production-hardening-checklist)
- [Design trail](#design-trail)

## Architecture

![Components of the <pattern>](diagrams/<name>.components.drawio.svg)

<One sentence: the data path through the components, from the caller on the
left to the downstream target on the right.>

![AWS architecture of the <pattern>](diagrams/<name>.drawio.svg)

<One sentence: the data path through the deployed AWS resources.>

| Component | What it does |
|---|---|
| <Component name, with its service> | <One line: its job and the pattern it carries ([<adr-file>](adr/<adr-file>.md)).> |

The components, roles, network and data model are described in
[architecture.md](architecture.md).

## How it works

1. <A caller starts the flow: who, what it sends, where the tenant comes from
   (a verified claim, never the request body).>
2. <The next component does one thing and passes on one thing.>
3. <The result comes back, and what is recorded (never a secret, a token or
   a caller payload).>

The workflows (<for example onboarding, steady state, offboarding,
teardown>) are in the Workflows section of [architecture.md](architecture.md).

## Deploy

### Prerequisites

- An AWS account for testing that is not production, CDK-bootstrapped in the
  Region you use.
- <Node.js version>, <Docker running if an image is built at synth>, and the
  [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html)
  <version> or later. `aws sts get-caller-identity` must work.
- <Service access to enable first, for example model access in Amazon
  Bedrock for <model> in <Region>, and any service quota the sample needs.>
- The IAM actions the deploying identity needs: <list, or link to the file
  that holds the policy>.
- Each consumed sample: <name, linked>, the topology or options it needs, and
  how to deploy it. Say "none" if the sample needs no other sample.

### Build and deploy the demo stack

The demo app deploys the construct with the sample's own settings. It takes
these context inputs and fails at synth when one is missing or malformed:

| Context | Values | Default | Meaning |
|---|---|---|---|
| `<name>` | <values> | <default> | <what it changes> |

```bash
npm ci
npx projen build
export AWS_PROFILE=<profile> AWS_REGION=<region>
npx cdk deploy <StackName> --context <name>=<value>
```

Run every command in this README from `samples/<name>`.

Measured times in a non-production test account (<date>, <Region>):

| Step | Time |
|---|---|
| Deploy | <N> minutes |
| Destroy | <N> minutes |

### Teardown

```bash
export AWS_PROFILE=<profile> AWS_REGION=<region>
npx cdk destroy <StackName> --context <name>=<value> --force
```

<What the delete removes and what it waits for. The delete leaves nothing
behind; then show the check: the command, and the output that means clean.
If a leftover cannot be removed by the stack (a key in its deletion window,
a log group written after the delete), say so under Known limitations, with
how to remove it.>

### Use the construct in your own app

```ts
import { <Construct> } from '<package-name>';

const x = new <Construct>(this, '<Id>', {
  <prop>: <value>,
});
```

<Where the props, their defaults and their checks are listed (the
specification's deployment inputs), and the read-only properties a consumer
wires onward.>

### Published interface

The demo stack, not the construct, writes its parameters under the sample's
namespace in
[ARCHITECTURE.md §5.1](../../ARCHITECTURE.md#51-parameter-namespace):
normally one JSON parameter, not one per value.

| Parameter | Fields |
|---|---|
| `<parameter name from ARCHITECTURE.md §5.1>` | <each field's name, shape and meaning> |

### Troubleshooting (optional)

| Symptom | Cause | Fix |
|---|---|---|
| <exact error text> | <cause> | <fix> |

## Deployment integration test

<One paragraph. The command, `AWS_REGION=<region> npx projen integ`; its
runtime and cost in one sentence. Then: "What it stands up, its steps, its
knobs and its test-only shortcuts are in
[integration-test.md](integration-test.md).">

## End-to-end demo

[`scripts/demo.sh`](scripts/demo.sh) walks the flow against a deployed stack,
checks each response, and cleans up what it created on exit, also on failure.
<What it needs deployed first.>

```bash
AWS_REGION=<region> scripts/demo.sh
```

| Step | Call | Expected result |
|---|---|---|
| 1 | <the call, in words> | <the status or output that means success> |
| 2 | <a call that must fail> | <the refusal, for example `403 <code>`> |

## API

<Only when the sample has an API. The operations and the status machine,
derived from the Smithy model in [model/](model/).>

## Observability and costs

Observability: <where the verified `tenantId` appears (structured logs,
access logs, per-tenant metrics for requests, errors, latency and cost
drivers), and where a component cannot carry it and what to join on
instead.>

| Resource | Billed by | Always on |
|---|---|---|
| <service> | <unit> | <yes or no> |

Always-on resources (<for example a NAT gateway, a collection, a key>) keep
charging until the teardown. Estimate your own load with the
[AWS Pricing Calculator](https://calculator.aws/).

Per-tenant cost: <which resources carry a `TenantId` cost allocation tag,
which usage is metered per tenant and by which component, the formula
(metric times the service's unit price), and the part that cannot be
attributed with the rule a vendor would use to split it. For a pooled Amazon
Bedrock call: say that the model cost is attributed from the bill by
`iamPrincipal/TenantId` (Sample Standard §4.4).> The longer account is in
[architecture.md](architecture.md).

## Security notes

- Identity: <who the callers are, how each is authenticated, and where the
  tenant comes from. It is a verified claim or a session tag, never the
  request.>
- Trust boundaries: <the boundaries the sample enforces, one line each, with
  the mechanism (a role, a key policy, a network rule).>
- Data: <what is stored, where, and how it is encrypted. Synthetic data
  only.>
- Threats and mitigations: [threat-model.md](threat-model.md).

## Known limitations

- <A shortcut, an untested Region or option, or a leftover a delete can
  leave. Say when to replace it.>

## Production hardening checklist

What to add before you use the pattern in production. Each item names the
mitigation it supports.

- [ ] <Item> (<threat-model mitigation M-n>)

## Design trail

- Specification: [design/<name>.spec.md](design/<name>.spec.md)
- Decisions: [adr/](adr/), indexed in [adr/README.md](adr/README.md)
- Implemented state: [architecture.md](architecture.md)
- Threats: [threat-model.md](threat-model.md)
- Integration test: [integration-test.md](integration-test.md)
````

## README checks

Use these with the README lines of [§9](sample-standard.md#9-definition-of-done).
They are advice for a better README, not a merge gate; §9 and §10 decide
that.

- The title says what the pattern is and includes "agentic".
- Prerequisites name tool versions, the IAM actions the deployer needs, the
  Region, and any service access to enable first.
- Every `--context` input is in the table, with its default.
- Each command block holds only commands, with no `#` comments, and says
  which directory it runs from.
- The cost notice sits right after the summary, before the table of contents.
- Deploy and destroy times are measured, with the date and Region.
- The demo table gives the expected result of each call, including the calls
  that must be refused.
- Teardown has a check that nothing is left behind. Anything it cannot
  remove is listed under Known limitations.
- The README names no AWS account number, access key, non-public URL,
  non-public tool name or real organisation. Test data is synthetic, and
  email examples use `example.com`.
- Links resolve, images load, and code blocks carry a language tag.
- Someone who did not write the sample deployed it from the README alone,
  ran the demo, and removed it.
