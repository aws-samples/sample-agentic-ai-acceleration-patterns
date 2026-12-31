<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Layered token exchange for agentic applications

An agent that acts for a tenant user without ever holding the user's token. Two
Amazon Bedrock AgentCore Gateways each swap the token at their door with an
Amazon Cognito token exchange (RFC 8693). The agent gateway's interceptor
trades the user's token for a token that names the agent in `act` and pins the
agent's AgentCore Runtime session to the user. The tool gateway's interceptor
trades that for a token with exactly one scope. Every tool then receives a
token that names the tenant, the user, the agent and the one scope it needs.
The sample ships as the `LayeredTokenExchange` CDK construct, with a demo stack
of two agents and two tools.

What this sample is NOT: it is not an identity provider (the pool comes from the
consumer); not a model-driven agent (the demo agent is deterministic and makes
no model call); not an entitlement system (which agent may use which tool is
declared at deploy time); not data-layer isolation (the demo tools read
synthetic in-memory data); not a tool-per-audience design (all tools share the
audience `tools` and differ by scope); and not a replacement for the checks each
tool makes itself.

> [!IMPORTANT]
> This sample deploys AWS resources that cost money. See
> [Observability and costs](#observability-and-costs).
> It is sample code: deploy it in a non-production account with synthetic
> data, and review and harden it before you reuse any of it. No warranty is
> implied.

## Contents

- [Architecture](#architecture)
- [How it works](#how-it-works)
- [Deploy](#deploy)
- [Deployment integration test](#deployment-integration-test)
- [End-to-end demo](#end-to-end-demo)
- [Observability and costs](#observability-and-costs)
- [Security notes](#security-notes)
- [Known limitations](#known-limitations)
- [Production hardening checklist](#production-hardening-checklist)
- [Design trail](#design-trail)

## Architecture

![Components of the layered token exchange](diagrams/agentic-layered-token-exchange.components.drawio.svg)

A tenant user's token enters the agent gateway, the agent interceptor swaps it
for a hop-1 token and starts the user's Runtime session, the agent calls the
tool gateway with that token and its own, the tool interceptor swaps them for
a one-scope token, and the tool answers.

![AWS architecture of the layered token exchange](diagrams/agentic-layered-token-exchange.drawio.svg)

The same path on AWS: Amazon Cognito issues and exchanges the tokens, two
AgentCore Gateways with AWS Lambda request interceptors guard the agents and the
tools, AgentCore Runtime runs the agents, and Amazon API Gateway with AWS Lambda
serves the tools.

| Component | What it does |
|---|---|
| Agent gateway and agent interceptor | The door for agents. The interceptor verifies the user token, matches the path to a declared agent, exchanges the token, and derives the session and user ids (ADR-0005, ADR-0015, ADR-0018). |
| Agent (AgentCore Runtime) | Receives a hop-1 token and its own token in two headers for one call. Holds no client secret. Its Runtime accepts the gateway role only (ADR-0019). |
| Tool gateway and tool interceptor | The door for tools. The interceptor verifies both tokens, matches the agent, exchanges per tool call, and removes the agent's header (ADR-0011). |
| Tools (API Gateway HTTP API, Lambda) | Check the client, `act`, the tenant and exactly one scope (ADR-0012). |
| Cognito user pool (consumed) | Issues user tokens and runs the exchange. The construct adds the resource servers and app clients to it (ADR-0003). |
| Audit log and observability | One structured line per hop joined on `jti`, alarms, Contributor Insights and saved queries (ADR-0006, ADR-0021). |

The components, roles, data model and workflows are described in
[architecture.md](architecture.md).

## How it works

1. A tenant user signs in to the pool and calls
   `POST <agent gateway url>/<agent>/invocations` with the access token. The
   tenant comes from a verified claim, never from the request.
2. The agent interceptor checks the token and the exact path, exchanges the
   token for a hop-1 token (audience `tools`, the agent's declared scopes, the
   agent in `act`), and logs one audit line. It builds the request again from an
   allow-list and sets the session and user ids itself. The user's token goes no
   further.
3. The gateway calls the agent's Runtime. The Runtime's resource policy admits
   the gateway role only, and the platform refuses a different user on the same
   session.
4. The agent calls the tool gateway with the hop-1 token and its own token. The
   tool interceptor verifies both, checks that they name the same agent, and
   exchanges the hop-1 token for a token with the one scope that tool needs. It
   removes the agent's token header and logs one audit line.
5. The tool checks the client, `act`, the tenant and the scope, answers, and
   logs one audit line. No log of this sample holds a token or a secret.

The audit lines of one call join on `jti` back to the user's sign-in token. The
cache in the tool interceptor helps only repeated calls to one tool inside one
agent call, because every call gets a new hop-1 token. The agent interceptor
caches the agent's own token across calls. More detail is in
[architecture.md](architecture.md).

How this differs from [`agentic-runtime-isolation`](../agentic-runtime-isolation/):
that sample mints its own signed transaction token from an entitlement store and
keeps its tools behind its own ingress. This sample uses Cognito as the issuer,
carries the agent in `act` per hop, and keeps grants in Cognito scopes. A
deployment whose grants do not fit scopes should use the other design. The two
share no code.

## Deploy

### Prerequisites

- An AWS account for testing that is not production, bootstrapped for the AWS
  CDK in the Region you use.
- Node.js 24 or later, npm, Docker running (the arm64 agent images are built on
  your host), `jq`, curl 7.75 or later, and the
  [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html)
  version 2. `aws sts get-caller-identity` must work.
- A Region that supports AgentCore Gateway with interceptors, AgentCore Runtime
  and Cognito token exchange. The sample was verified in `us-west-2` only.
- Permission to create the resources of the stack: IAM roles and policies,
  Cognito app clients and resource servers on the pool, Secrets Manager secrets,
  Lambda functions, API Gateway, CloudWatch alarms and log groups, EventBridge
  rules, Amazon ECR assets, and AgentCore gateways and Runtimes.
- One consumed sample: [`tenant-identity`](../tenant-identity/), topology
  `shared-pool`, in the same account and Region. The construct needs a user pool
  with the Essentials or Plus plan and a pre token generation trigger that writes
  one `tenant_id`. Deploy it from `samples/tenant-identity`:

  ```bash
  npm ci
  export AWS_PROFILE=<test account profile> AWS_REGION=us-west-2
  npx cdk deploy TenantIdentity-shared-pool --context topology=shared-pool
  ```

  The demo stack reads `/application-plane/shared/identity/userPoolId` and
  `/application-plane/shared/identity/appClientId` from that deployment. It
  adds a managed login domain (version 2) to the pool, because the token
  endpoint needs one, and removes the domain again when it is destroyed.
- One deployment of this sample per pool. The resource server identifiers
  `tools` and `agent` are fixed, so a second deployment on the same pool fails.

### Build and deploy the demo stack

The demo stack takes no context input: it reads the pool from the parameters
above. [`scripts/demo.sh`](scripts/demo.sh) deploys it, runs the demo and
removes it (see [End-to-end demo](#end-to-end-demo)). To deploy it alone:

```bash
cd samples/agentic-layered-token-exchange
npm ci
npx projen build
export AWS_PROFILE=<test account profile> AWS_REGION=us-west-2
export CDK_DEFAULT_ACCOUNT=<test account id> CDK_DEFAULT_REGION=us-west-2
npx cdk deploy --exclusively LayeredTokenExchangeDemo
```

Measured in a non-production test account on 2026-12-10 in `us-west-2`: the
integration test's stacks, which hold the demo stack and three test-only
gateways and Runtimes, deployed in 893 s and were destroyed in 1132 s. A Runtime
takes about 3 minutes to create. The demo stack alone was not timed.

### Teardown

```bash
export AWS_PROFILE=<test account profile> AWS_REGION=us-west-2
export CDK_DEFAULT_ACCOUNT=<test account id> CDK_DEFAULT_REGION=us-west-2
npx cdk destroy --exclusively --force LayeredTokenExchangeDemo
```

The destroy removes the stack's resources, including the managed login domain,
and leaves the consumed pool as found. An AgentCore Runtime stays in the
deleting state for about 5 minutes after the rest is gone, and the sample's
cleanup resource then removes the Runtimes' log groups. Check that nothing is
left:

```bash
aws cloudformation describe-stacks --stack-name LayeredTokenExchangeDemo
aws logs describe-log-groups --log-group-name-prefix /aws/bedrock-agentcore/runtimes/
```

The first command must report that the stack does not exist. The second must
list no log group of this sample's Runtimes. Remove the tenants and scopes you
created on the `tenant-identity` deployment through its `/platform/*` API.
`scripts/demo.sh` does this itself. To remove the `tenant-identity` deployment,
follow its README.

### Use the construct in your own app

```ts
import { UserPool } from 'aws-cdk-lib/aws-cognito';
import { LayeredTokenExchange } from '<path to this sample>/src';

const exchange = new LayeredTokenExchange(this, 'Exchange', {
  userPool: { pool: UserPool.fromUserPoolId(this, 'Pool', poolId), managedLoginDomain: 'example.auth.us-west-2.amazoncognito.com' },
  signInClientIds: [signInClientId],
  tools: [{ name: 'reports_read', scope: 'reports-read', target: reportsFunction }],
  agents: [{ name: 'analyst', tools: ['reports_read'] }],
});
```

The props, their defaults and their checks are in section 3.3 of the
[specification](design/agentic-layered-token-exchange.spec.md) and in
[`src/props.ts`](src/props.ts). Synth fails with the name of the prop for each
invalid input. The read-only properties are `agentGatewayUrl`, `toolGatewayUrl`,
`agentIngressClientId`, `toolIngressClientId`, `auditLogGroupNames` and
`alarms`. The alarms have no action: attach one with `alarm.addAlarmAction`
([docs/runbook.md](docs/runbook.md)).

### Published interface

The demo stack, not the construct, writes one JSON parameter under the sample's
namespace in [ARCHITECTURE.md §5.1](../../ARCHITECTURE.md#51-parameter-namespace).

| Parameter | Fields |
|---|---|
| `/application-plane/shared/token-exchange/layered` | `version`, `agentGatewayUrl`, `toolGatewayUrl`, `audience`, `toolScopes`, `agentIngressClientId`, `toolIngressClientId`, `auditLogGroupNames` |

### Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| The deploy fails on a resource server `tools` or `agent` that already exists | Another deployment of the sample, or a leftover of an earlier run, is on the pool | Destroy that deployment first. The identifiers are fixed per pool. |
| The first calls after the deploy answer 403 `insufficient_scope` | The producer's scope catalogue refreshes every minute | Wait 60 seconds after the deploy. `scripts/demo.sh` does. |
| `scripts/demo.sh` stops with "stack LayeredTokenExchangeDemo exists already" | A hand-made or interrupted deploy of the demo stack is in the Region | Destroy that stack, then rerun. The demo destroys only what it deployed. |
| `scripts/demo.sh` or the integration test stops with "exists already" for a demo tenant or scope | An interrupted earlier run left the fixed demo tenants (`...0A`, `...0B`) or the scopes `tools/reports-read`, `tools/billing-read` on the pool | For an integration run, run `scripts/integ.sh cleanup <run id>` with the id of the earlier run (`.integ/<run id>/`); the refused run deletes nothing. For the demo, delete the two tenants and the two scopes through the producer's platform API (`DeleteTenant`, `DeleteScope`), then rerun. The scripts never delete what they did not create. |
| The destroy waits for several minutes | The Runtimes leave the deleting state about 5 minutes after the rest | Wait. The log group cleanup runs after that. |

The runbook ([docs/runbook.md](docs/runbook.md)) has a row for each alarm and
for stopping a session, rotating a client secret and a Runtime that is slow to
leave the deleting state.

## Deployment integration test

`AWS_REGION=us-west-2 INTEG_EXPECTED_ACCOUNT=<test account id> npx projen integ`
deploys a `tenant-identity` deployment of its own and the sample, runs 27 steps
against the live gateways, Runtimes and tools, and removes everything. The last
full run took about 55 minutes for its three timed phases (893 s to deploy, 1277 s
for the steps and 1132 s to destroy), plus the producer deployment. Its cost was
not metered. What it stands up, its
steps, its knobs and its test-only shortcuts are in
[integration-test.md](integration-test.md).

## End-to-end demo

[`scripts/demo.sh`](scripts/demo.sh) walks the flow against a deployed
`tenant-identity` deployment, deploys the demo stack, checks each response, and
cleans up what it created on exit, also on failure. It needs the prerequisites
above and refuses to run unless the caller's account equals
`DEMO_EXPECTED_ACCOUNT`.

```bash
AWS_REGION=us-west-2 DEMO_EXPECTED_ACCOUNT=<test account id> scripts/demo.sh
```

| Step | Call | Expected result |
|---|---|---|
| 1 | Register the tool scopes and onboard two demo tenants with one user each | `200` for each scope, `201` for each tenant, `200` for each grant |
| 2 | Deploy the demo stack, wait 60 seconds | The published parameter holds `agentGatewayUrl` |
| 3 | Tenant A and tenant B each call the analyst agent for `reports_read` | `200`, and each answer holds the caller's own report ids (`rpt-a-...` or `rpt-b-...`) and none of the other tenant's |
| 4 | Tenant A asks the analyst agent for `billing_read` | The answer holds no billing data: the analyst's token holds only the reports scope |
| 5 | Exit | The stack, the tenants and the scopes are removed |

## Observability and costs

Observability: `tenant` is a field in every audit line and in each component's
structured log, read from the verified claim. Each hop writes one line, and the
lines join on `jti`. Contributor Insights rules show the top tenants by
exchanges and by refusals. Per-tenant CloudWatch metrics are off by default,
because custom metrics grow with the number of tenants: turn them on with
`perTenantMetrics`. The construct creates twelve alarms, with no action. The
[runbook](docs/runbook.md) lists them.

| Resource | Billed by | Always on |
|---|---|---|
| Amazon Cognito token exchange and client-credentials requests | request | no, per call |
| AgentCore Gateway (two) and AgentCore Runtime (one per agent) | usage | no, per call and session |
| AWS Lambda (two interceptors, the tools, the log group cleanup) | request and duration | no |
| Amazon API Gateway HTTP API | request | no |
| AWS Secrets Manager (four kinds of secret) | secret per month | yes |
| Amazon CloudWatch Logs, alarms, Contributor Insights rules | ingestion, alarm, rule | alarms and rules yes |
| Amazon ECR (agent images) | storage | yes |

The secrets, the alarms and the Contributor Insights rules keep charging until
the teardown. Estimate your own load with the
[AWS Pricing Calculator](https://calculator.aws/). The price of a Cognito
exchange is on the Amazon Cognito pricing page and is not stated here.

Per-tenant cost: Cognito exchanges are billed to the pool, so the sample counts
them per tenant. The attribution is a tenant's exchanges, without the cache hits,
times the pool's price per request. The agents' client-credentials requests and
the fixed costs (gateways, secrets, log retention) belong to no tenant, and a
vendor apportions them by its own rule. The longer account is in
[architecture.md](architecture.md#cost-attribution).

## Security notes

- Identity: the callers are tenant users with a pool token, agents with their own
  client-credentials token, and the two interceptors with their client secrets.
  The tenant is the verified `tenant_id` claim, never a request field.
- Trust boundaries: the agent never holds the user's token or a client secret.
  Only the gateway role can invoke an agent's Runtime (a resource policy that
  denies every other principal every data-plane action; an optional session
  operator role may stop a session and nothing else). A tool accepts only the
  tool-ingress client's token with `act`, the right tenant and exactly one scope.
  Each interceptor's role reads only its own secrets.
- Data: the sample stores no tenant data. The demo tools hold synthetic records.
  Secrets are in AWS Secrets Manager, and no log of this sample holds a token or
  a secret. The platform's own Runtime logs list header names.
- Threats and mitigations: [threat-model.md](threat-model.md).

## Known limitations

- One audience for all tools. A deployment where each tool must refuse a token not
  issued for it needs one exchange per tool (specification §2.4).
- No rate limit at the agent gateway. A burst reaches the Cognito token endpoint,
  and one tenant can use up the exchange rate for the others.
- Session flooding. A user opens as many Runtime sessions as it has unique
  conversation ids, up to the account's limits, which all tenants share. The
  sample sets no per-user session cap.
- A user token with seconds left produces a hop-1 token that can expire during the
  call, and the tool gateway then refuses the agent's call.
- An agent that returns its two token headers hands the caller a hop-1 token and
  an agent token, which together can call the tool gateway for up to 5 minutes.
  The demo agent returns none. No response interceptor exists.
- What the agent gateway does when its interceptor fails was observed on one day:
  a 400 and no call to the Runtime in every variant. No second barrier exists
  (T-30), so the design does not rely on it. The gateway sets no body limit of
  its own.
- The resource policy closes the data plane only. A principal that can write or
  delete the policy, or update the Runtime or its endpoint, can reopen the path or
  swap the image (T-34, accepted).
- A principal with `lambda:InvokeFunction` on an interceptor obtains tokens through
  it (T-19, accepted). No alarm is built, because Lambda invocations are data
  events that a trail must record.
- The `sessionOperatorRole` identity policy requirement (`StopRuntimeSession` and
  nothing else on the Runtime) is documentation only. The construct neither checks
  nor warns.
- A session lasts at most 8 hours and 15 minutes idle by default.
- The Lambda functions run on Node.js 24 (`nodejs24.x`), the tested baseline.
  aws-cdk-lib 2.280 knows `nodejs26.x`, so cdk-nag `AwsSolutions-L1` is
  acknowledged on each of the sample's functions. The move to Node.js 26 is its
  own change, with an integration run.
- The control-plane alarm fires on a hand-made `PutResourcePolicy` call when the
  account has no trail of its own. The secret-read alarm has not been confirmed
  on a read
  ([ADR-0021](adr/0021-raise-operations-alarms-from-metrics-and-event-rules-without-actions.md)).
- Verified in `us-west-2` only. Eight checks of the last live integration run
  were skipped
  ([integration-test.md](integration-test.md#known-items-of-the-last-run)).
- Header injection is shown by header name only. Integration step 20 shows that
  the agent sees no client `Authorization`, `X-Conversation-Id` or `X-Amz-*`
  header and the same names as on an honest call, but the agent logs names, so a
  client value under `WorkloadAccessToken` or `Baggage` is not shown to be
  replaced (T-26). The agent gateway merges the interceptor's headers into the
  client's, and the Runtime's header allowlist drops the others. For the tool
  gateway, whether a client-sent `x-agent-token` is dropped is untested; integration
  step 13 is not run (T-12). Step 20 sends JWT-shaped forged values under the
  custom token headers, so it does not show that a client value is replaced
  (T-35).
- That the agent never receives the user's token is shown by the interceptor's
  unit tests, the agent client's scopes and the agent role's permissions, and by
  the header names the agent sees in step 20. The integration check that scans
  what the agent receives for the user's token was skipped (T-1).
- Each gateway role trusts the AgentCore service for any gateway in the account
  whose name starts with the deployment's gateway name prefix. The tool
  interceptor's Lambda permission names the tool gateway role without a source
  ARN, so another gateway with that name prefix can invoke it. The two signed
  tokens an event must carry limit what a forged event does. No test tried another
  role against the trust (T-24, T-29). The tool gateway role's policy allows
  workload tokens for any workload identity in the account's default
  directory, and no test shows whether the service also checks the credential
  provider (T-24).
- The two exchanging clients have the OAuth code flow enabled, with a callback on
  a reserved example domain, because the exchange was exercised only with that
  flow (ADR-0014). No sign-in page is built for them and redeeming a code needs
  the client secret, but nothing enforces that no one uses the flow.
- `initialize` and `tools/list` requests reach the tool gateway with the client's
  own headers, because the tool interceptor passes them on unchanged (specification
  §2.3, R-10). No test shows what the gateway does with those headers.
- The demo agent has two test modes, `stream` (holds a response open for up to
  600 seconds) and `report: "session"` (returns the session id and call counter).
  Any user who passes the gateway can use them. A real agent does not carry them
  (T-36).
- The three test-only Runtimes of the integration test leave their platform log
  groups behind, and the driver does not delete them.

## Production hardening checklist

What to add before you use the pattern in production.

- [ ] Keep the list of impersonation clients in the pool short (T-15, ADR-0014).
- [ ] Restrict each interceptor role to its own secrets by name, and alarm on
      secret reads by any other principal (T-19; the sample's alarm is built and
      not confirmed live).
- [ ] Restrict the resource-policy, Runtime-update and endpoint-update actions on
      the agent Runtimes to the deployment role. That permission is as sensitive as
      reading the client secrets (T-34).
- [ ] Give the session operator role an identity policy of `StopRuntimeSession` and
      nothing else on the Runtime.
- [ ] Grant `lambda:InvokeFunction` on the two interceptors to the gateways only, and
      record Lambda data events if invocations must be alarmed (T-19, T-29).
- [ ] Add a per-tenant rate limit and a per-user session cap in front of the agent
      gateway (T-10, T-32).
- [ ] Treat the agent token as a bearer credential. A real agent must not trust the
      two token headers as proof of identity or return them to the caller (T-20,
      T-33), and a response scrub is worth adding.
- [ ] Turn off header logging on both gateways (T-22).
- [ ] Attach an action to each alarm of the construct.

## Design trail

- Specification: [design/agentic-layered-token-exchange.spec.md](design/agentic-layered-token-exchange.spec.md)
- Decisions: [adr/](adr/), indexed in [adr/README.md](adr/README.md)
- Implemented state: [architecture.md](architecture.md)
- Threats: [threat-model.md](threat-model.md)
- Integration test: [integration-test.md](integration-test.md)
- Operations: [docs/runbook.md](docs/runbook.md)
- Script conventions: [scripts/CONVENTIONS.md](scripts/CONVENTIONS.md)
