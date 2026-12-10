# Architecture Overview

The core concepts the samples in this repository share, and how the samples
fit together into one multi-tenant agentic application. Each sample's own
`architecture.md` describes what that sample deploys; this document describes
the system they are parts of. Where a sample and this document disagree, the
sample's implemented state wins and this document is corrected.

## Contents

1. [Actors and planes](#1-actors-and-planes)
2. [Tenant identity](#2-tenant-identity)
3. [Tenant isolation](#3-tenant-isolation)
4. [The control plane](#4-the-control-plane)
5. [How the parts connect](#5-how-the-parts-connect)
6. [Samples map](#6-samples-map)

## 1. Actors and planes

Two actor classes exist, and every sample uses these words for them:

- **Vendor**: the party that builds and runs the application. Vendor operators
  onboard tenants, manage cells, and run the platform.
- **Tenant**: an organisation the application serves. Its people are **tenant
  users**; some are **tenant admins** who manage their own tenant's users.

The system splits into two planes, each with its own identity and its own
trust boundary:

| Plane | Who calls it | What it does | Identity |
|---|---|---|---|
| **Control plane** | vendor operators | creates, places, provisions, and removes tenants and cells | vendor IdP or IAM; never a tenant token |
| **Application plane** | tenant users | runs the agents and serves tenant requests | tenant identity: a token that names exactly one tenant |

A tenant token can never reach a control-plane operation, and a control-plane
credential is never needed on a tenant request.

```mermaid
flowchart LR
  V[Vendor operator] -->|vendor IdP / IAM| CP[Control plane]
  CP -->|provisions| AP[Application plane]
  CP -->|onboards tenant + users| ID[Tenant identity]
  U[Tenant user] -->|signs in| ID
  ID -->|access token with tenant_id| U
  U -->|bearer token| AP
```

## 2. Tenant identity

**The tenant is a claim the identity provider signs.** A service learns which
tenant a caller acts for by reading a verified claim from the access token,
never from the request body, a query parameter, a client header, or a
per-request lookup. The vendor sets a user's tenant once, at onboarding, and
the user cannot change it.

### 2.1 Token contract

Every application-plane component that accepts a tenant request accepts an
access token with this shape, whichever provider issued it:

| Claim | Meaning |
|---|---|
| `iss`, `exp`, `client_id` (or `aud` for issuers that emit no `client_id`) | issuer, expiry, and app client in the allowlist, all verified |
| `token_use: "access"` (or the JWT header `typ: at+jwt`) | an access token, never an ID token |
| `sub` | the tenant user |
| `tenant_id` | the one tenant the token acts for |
| `scope` | space-separated API scopes |

`tenant-identity` emits the first form of each (`client_id`, `token_use`),
and every sample accepts it. The alternatives in brackets are accepted by
`tenant-encrypted-ingestion` (its ADR-0019) and, as construct options, by
`tenant-memory-isolation`, so their constructs take any OIDC issuer that
meets the rest of the contract;
`agentic-runtime-isolation` still requires `client_id` and `token_use`.

A token that names several tenants (a `tenants` claim) is first narrowed to
one through an RFC 8693 token exchange; a component that needs a single
tenant refuses a token that still carries `tenants`. Narrowing can also drop
scopes, so a client can hand an agent a token weaker than its own.

### 2.2 Where the tenant lives in the identity provider

Amazon Cognito has no tenant concept. `tenant-identity` overlays one in three
ways, chosen at deploy time, behind the same token contract:

| Topology | Tenant is | A user belongs to |
|---|---|---|
| `pool-per-tenant` | the user pool (the issuer) | one tenant |
| `shared-pool` | an immutable `custom:tenantId` attribute | one tenant |
| `shared-pool-multi-tenant` | a `t-<tenantId>` group | one or more tenants |

`tiered` runs `pool-per-tenant` and `shared-pool` side by side. Because every
topology emits the same claims, a consumer does not branch on the topology.

### 2.3 Vendor identity is separate

Vendor operators never use tenant tokens. The control plane validates tokens
from a dedicated vendor IdP and gates on a `role` claim; the tenant-identity
platform API authenticates the vendor with IAM (SigV4).

## 3. Tenant isolation

Isolation is what stops one tenant's request from touching another tenant's
compute, session, or data. Two vocabularies describe it.

### 3.1 Deployment models: what is shared

| Model | Shared across tenants | Separate per tenant |
|---|---|---|
| **Silo** | nothing | the whole stack |
| **Bridge** | underlying infrastructure (a database cluster, compute) | logical resources on it (a database per tenant) |
| **Pool** | everything | only the tenant key on each record or request |
| **Cell** | one shared deployment per cell | a per-tenant deployment inside the cell, up to `maxTenants` per cell |

A cell with `maxTenants: 1` is a dedicated tenant cell, a silo. The models compose: a system can pool
its agents, bridge its storage, and silo a premium tier.

### 3.2 Isolation styles: what enforces the boundary

- **Filtered**: the component holds broad access, and code scopes each
  query or call to the caller's tenant. One code bug crosses the boundary.
- **Enforced**: the component holds, or is handed, a credential or policy
  that can only reach the caller's tenant, so AWS refuses a cross-tenant call
  even when the code is wrong.

The samples prefer enforced isolation and say so when they fall back to
filtered. Policy engines such as Cedar answer "may this user do this action";
they are a useful check in front of the wall, but IAM remains the wall for
tenant data.

### 3.3 The isolation layers

Each layer is enforced on its own; a request passes all of them.

| Layer | Question | Enforced by |
|---|---|---|
| Identity | which tenant is this caller? | a signed `tenant_id` claim (§2) |
| Invocation | who may call the agent runtime? | a resource policy that trusts only the vendor's ingress |
| Session | which agent session may this request use? | a session id the ingress sets: fresh per request, or derived from validated `tenant_id` and `sub` when sessions map to users |
| Tools | which tools may this agent call for this tenant user? | at target grain, a Policy engine star permit on the transaction token's granted `scope`; per tool, a REQUEST interceptor that checks each call and hands the tool a signed tenant context; in `agentic-layered-token-exchange`, a tool interceptor that matches the agent token to `act` and a tool that checks client, tenant, scope and agent |
| Data | which tenant's data may this code reach? | tenant-scoped credentials: ABAC with a `TenantId` session tag, issued per request; for a tool, a tool-side TVM that assumes the tool's own tenant role from the signed tenant context; for pooled agent memory, a Gateway Policy that binds the actor and the namespace to the `tenant_id` claim, behind a resource policy that admits only the Gateway |
| Delegation | what may the agent do on the user's behalf? | the narrowest token that works: a short-lived transaction token the ingress mints with only the granted set; the identity token is never forwarded; in `agentic-layered-token-exchange` the user's token is exchanged at the agent gateway for a token that names the agent in `act`, and again at the tool gateway for a one-scope tool token |
| Execution | where does code written for this tenant run, and what can it reach? | a VM per tenant, chosen by the tool from the verified tenant: bytes in and out only, no route out (DNS aside, unless the DNS Firewall is on), no tenant credentials, every job bound to the VM by a start nonce (`agentic-untrusted-code-sandboxes`, a tools layer sample) |

Four rules hold at every layer:

1. **Tenant context comes only from the validated token.** No component trusts
   a tenant id it did not derive from a verified claim.
2. **The tenant cannot set its own scope.** Session tags, session ids, and
   key prefixes are set by vendor code from verified claims, never by the
   caller.
3. **Every layer can say which tenant it served.** Logs carry the verified
   `tenantId` as a field, metrics are emitted per tenant (requests, errors,
   latency, cost drivers), and traces name the tenant where the service
   allows (Sample Standard §4.4). Isolation that cannot be observed per
   tenant cannot be shown to hold, throttled fairly, or billed.
4. **Every tenant's cost can be attributed.** Dedicated resources carry a
   `TenantId` cost allocation tag; shared resources are metered per tenant
   on the consumption that drives their bill (requests, compute seconds,
   model tokens, bytes), with the formula documented (Sample Standard
   §4.4). For Amazon Bedrock in a pool, sign the model call with credentials
   carrying a `TenantId` session tag so CUR 2.0 attributes model cost to the
   IAM principal per tenant, instead of relying on the agent's self-reported
   usage. Tiering, fair-use limits, and pricing all depend on it.

## 4. The control plane

The control plane owns the account registry, the tenant lifecycle, and
placement; it knows nothing about tenant users or tokens.

- **Cells live in registered accounts**, the vendor's or the customer's. An
  operator registers an AWS account with a cell limit and an owner
  (control-plane ADR-024). A **vendor-owned** account holds one to many cells
  up to its limit; placement fills vendor accounts oldest first and moves on
  to the next registered one when every earlier one is full. A
  **tenant-owned** account is a customer's: it receives only tenants whose
  onboarding names it. The control plane's own account is registered like any
  other.
- **Onboarding** is one `POST /tenants`. Placement claims a slot in a cell with
  free capacity, or claims a cell slot on an eligible account and creates a
  cell there first. A Step Functions workflow then runs the vendor's
  provisioning scripts in AWS CodeBuild: the cell create script when a new
  cell is needed, then the tenant create script. When every eligible account
  is full, onboarding fails with a modelled error; capacity is never created
  implicitly.
- **Scripts run in the cell's account** under a role pair the account owner
  installs (`<fleet>-cell-provisioning`, `<fleet>-tenant-provisioning`,
  control-plane ADR-025). The pair trusts the control plane's build roles and
  API role, optionally behind an external id, and the owner can revoke it; the
  control plane holds no credentials for any account. Registration verifies
  the handshake by assuming both roles (ADR-027).
- **Provisioning is defined once**, at deployment, by a CellDefinition. Cells
  are homogeneous, and callers can never supply code.
- **Scripts publish what they create** to SSM Parameter Store in the cell's
  account (§5.1), which is how application-plane components find a cell's
  shared resources and a tenant's own state.

Tenant identity is an application-plane concern (control-plane ADR-004): the
control plane creates the tenant, and an identity component registers it with
the identity provider.

## 5. How the parts connect

Samples are composed, not copied (Sample Standard §1.1). A sample consumes
another through its **published interface**: its exported CDK construct at
build time, and its published SSM parameters at deploy time.

### 5.1 Parameter namespace

Every published parameter sits under one of these paths, owned by one writer.
The `/application-plane/*` paths exist **per account**: each account that
hosts cells has its own shared, cell, and tenant namespaces, and a cell's
scripts read and write only the namespaces of the account the cell lives in.

| Path | Written by | Holds |
|---|---|---|
| `/control-plane/*` | `control-plane` stack | the control-plane API URL |
| `/application-plane/shared/*` | shared application-plane stacks, one owner per sub-path | resources every cell and tenant uses |
| `/application-plane/shared/identity/*` | `tenant-identity` stack | `apiUrl`, `topology`, `platformInvokePolicyArn` (the managed policy that may call `/platform/*`; `agentic-runtime-isolation`'s integration driver uses it to register the vendor scopes), and for shared pools `userPoolId`, `appClientId` |
| `/application-plane/shared/agent-runtime/*` | `agentic-runtime-isolation`: the `SharedIngress` (its `registryPrefix`), each `AgentBackend` and each `ToolTarget` | `ingress`, one JSON document (`version`, `ingress`, `endpointUrl`, `baseUrl`, `ingressRoleArn`, `ingressId`, `tenantRoleArn`, `gatewayIdentifier` (Gateway ingress only), `issuer`, `jwksUrl`, `entitlementsTableName`, `entitlementsApiUrl`, `toolContextKeyId` (with a tools gateway), `toolsGateways: { <name>: { url, identifier, roleArn, policyEngineId } }`); registry rows `backends/<name>`, one per `AgentBackend`, and `tools/<target>`, one per `ToolTarget` |
| `/application-plane/shared/ingestion/*` | `tenant-encrypted-ingestion` demo stack | `apiUrl`, `bucketName`, `tenantRoleArns` (`upload,process,platform`, the roles a `tenant-key` key policy trusts), `consumerRoleArns` (or `none`), `eventBusArn`, `accessLogBucketName` |
| `/application-plane/shared/memory/*` | `tenant-memory-isolation` demo stack | `gateway`, one JSON document (`version`, `gatewayUrl`, `targetName`, `gatewayArn`, `memoryId`, `memoryArn`, `policyEngineArn`, `gatewayRoleArn`, `tenantClaim`, `sessionClaim`, `applicationLogGroup`, and `demoIssuer` with the bundled issuer) |
| `/application-plane/shared/metering/*` | `tenant-usage-metering` demo stack, in the metering account | `service`, one JSON document (`version`, `apiUrl`, `region`, `ingestBusArn`, `usageBusArn`, `emitterRoleNamePattern`); emitters in other accounts receive `apiUrl` as `METERING_API_URL` (with the control plane, a cell parameter) |
| `/application-plane/shared/front-door/*` | `tenant-front-door` main stack, in the edge account | `edge`, one JSON document (`version`, `appDomain`, `addressing`, `applicationId`, `distributionArn`, `registrarUrl`, `tenantClaim`, `reservedLabels`) |
| `/application-plane/applications/<applicationId>/shared/front-door` | the application's shared stack, in each cell account | the edge distribution's ARN as a plain string, which `CellRouteAccess` reads |
| `/application-plane/applications/<applicationId>/shared/front-door-hook` | `tenant-front-door` `RouteHookAccess` stack, in the control plane's account | one JSON document (`version`, `registrarUrl`, `appDomain`, `addressing`) that the route hook reads; kept when the stack is deleted |
| `/application-plane/shared/code-sandbox/*` | `agentic-untrusted-code-sandboxes` demo stack | `sandboxes`, one JSON document (`version`, `toolTarget`, `runCodeFunctionArn`, `backends`, `defaultBackend`, `registryTableName`, `inputBucketName`, `offboardFunctionArn`, and per backend `imageArn`, `clusterArn` and `taskDefinitionArn`, or `runtimeArn`) |
| `/application-plane/shared/token-exchange/*` | `agentic-layered-token-exchange` demo stack | `layered`, one JSON document (`version`, `agentGatewayUrl`, `toolGatewayUrl`, `audience`, `toolScopes`, `agentIngressClientId`, `toolIngressClientId`, `auditLogGroupNames`) |
| `/application-plane/cells/<cellId>/*` | the cell create script | a cell's shared deployment |
| `/application-plane/tenants/<tenantId>/<applicationId>` | the tenant create script | a tenant's own deployment state |

A new shared component takes a new sub-path under
`/application-plane/shared/<component>/*` and records it here. A sample
publishes one JSON parameter, not one parameter per value, because Parameter
Store allows 3 writes per second per account (agentic-runtime-isolation
ADR-0042); registry rows that a request resolves, one per resource, are the
exception.

### 5.2 Onboarding a tenant

```mermaid
sequenceDiagram
  participant V as Vendor operator
  participant CP as Control plane
  participant CB as CodeBuild scripts
  participant ID as Tenant identity
  V->>CP: PUT /accounts/{accountId} (once per account; verifies its role pair)
  V->>CP: POST /tenants (optionally naming the account)
  CP->>CB: cell create (if no free cell; claims the account's cell slot), then tenant create
  CB->>CB: assume the account's provisioning role
  CB->>CB: provision tenant resources, write /application-plane/tenants/<tenantId>/<applicationId>
  V->>ID: CreateTenant, create first tenant admin (IAM)
  ID-->>V: tenant registered in the identity provider
```

Today the vendor calls the two planes separately. The planned seam is a
tenant create script that calls tenant-identity's `CreateTenant`, so one
`POST /tenants` onboards the tenant end to end (tenant-identity spec,
extension "Control-plane mounting").

### 5.3 Serving a tenant request

```mermaid
sequenceDiagram
  participant U as Tenant user
  participant ID as Tenant identity
  participant IN as Ingress
  participant ES as Entitlement store
  participant TVM as TVM (STS)
  participant RT as AgentCore Runtime
  participant TG as Tools gateway
  participant TL as Tool
  U->>ID: sign in
  ID-->>U: identity token {sub, tenant_id or tenants, scope}
  U->>IN: POST /{backend}/invocations + bearer token (+ X-Tenant-Id)
  IN->>IN: verify identity token, select the tenant, resolve the agent (needs, tools) from the registry
  IN->>ES: read the tenant row (or its plan), the user's cut and the tool catalogue
  ES-->>IN: entitlements
  IN->>IN: grant = needs ∪ (agent tools ∩ tenant tools ∩ user tools)
  IN->>IN: mint transaction token (one tenant, user, agent; KMS Sign on a cache miss)
  IN->>TVM: AssumeRole on the tenant role, TenantId session tag
  TVM-->>IN: tenant-scoped credentials
  IN->>RT: InvokeAgentRuntime (ingress-set session id, transaction token, tenant credentials)
  RT->>TG: tools/call with the transaction token
  TG->>TG: REQUEST interceptor admits the one tool, signs a tenant context
  TG->>TG: AgentCore Policy admits the target
  TG->>TL: call with the signed tenant context
  TL-->>RT: result, read with the tool's own tenant role
  RT-->>IN: streamed response
  IN-->>U: streamed response
```

The ingress is the only principal the Runtime trusts, so a stolen token
cannot pick another tenant's session. The session id comes from the
verified claims alone: a fresh microVM session per request by default, or,
with `session` set, one per tenant (the default scope) or per user. The
identity token never leaves the ingress; the agent and the tools see only
the transaction token, and each reaches tenant data with credentials scoped
to the tenant the token names. On `api-gateway` every authoriser refusal is
403; on `agentcore-gateway` a refusal keeps its own status (401 for a bad
token, 404 for an unknown agent, 502 for an ingress fault, 403 for the
rest).

## 6. Samples map

| Sample | Concept | Consumes | Publishes |
|---|---|---|---|
| [`control-plane`](./samples/control-plane/) | control plane: account registry, cell and tenant lifecycle across vendor-owned and tenant-owned accounts | a vendor IdP; a role pair installed in every account that hosts cells (its `CellAccountStack`) | `/control-plane/tenant-api-url`; constructs `CellAccountRoles`, `CellAccountStack`; scripts write their own cell's `/application-plane/cells/<cellId>/*` and their own deployment's `/application-plane/tenants/<tenantId>/<applicationId>/*` in the cell's account |
| [`tenant-identity`](./samples/tenant-identity/) | tenant identity: the token contract on Cognito | nothing | `/application-plane/shared/identity/*` |
| [`agentic-runtime-isolation`](./samples/agentic-runtime-isolation/) | Agentic runtime isolation: the agent platform at scale. Enforced isolation at the invocation, delegation and data layers, with a Policy and interceptor check at the tools layer: one ingress, the only principal each AgentCore Runtime trusts, verifies the identity token, resolves the grant (agent needs ∪ agent tools ∩ tenant tools ∩ user tools) from an entitlement store, mints a 5-minute transaction token (the identity token never leaves the ingress) and invokes the agent's Runtime with tenant-scoped credentials from an always-on TVM, in a fresh microVM session per request by default (with `session` set, one per tenant, the default scope, or per user); one tools gateway by default (more optional), each with its own Policy engine, serves the tools: a REQUEST interceptor is the per-tool wall and signs a tenant context, Policy then admits the target, and each tool assumes its own tenant role; with `agentDelegation` on the `api-gateway` ingress, an agent hands the transaction to a declared target agent through `POST /{agent}/delegations`, and the ingress re-issues the token for that hop (the caller nested in `act`, `maxDepth` bounding the chain) | `tenant-identity` `shared-pool` (its parameters; the integration driver uses its `/platform/*` API to register scopes and create demo tenants) | constructs `SharedIngress`, `AgentBackend`, `ToolTarget`, `TokenSigner`, `EntitlementStore`; one JSON parameter `/application-plane/shared/agent-runtime/ingress` plus registry rows `backends/<name>` and `tools/<target>` |
| [`tenant-encrypted-ingestion`](./samples/tenant-encrypted-ingestion/) | data layer: per-tenant encrypted ingestion; one bucket and pipeline for every tenant, each tenant's documents encrypted with its own KMS key (vendor-owned `vendor-key` or tenant-owned `tenant-key`) bound to its prefixes by key policy, tenant-scoped roles with ABAC on `TenantId`, write-once presigned uploads, a deployer-extensible validator chain before anything lands, cryptographic offboarding | `tenant-identity` `shared-pool` (demo stack, integration test and demo only: its parameters and its `PUT|GET|DELETE /platform/scopes/{scope}`); the construct takes any issuer meeting §2.1, with `identityApi: 'none'` | construct `TenantEncryptedIngestion`; `/application-plane/shared/ingestion/*` |
| [`tenant-memory-isolation`](./samples/tenant-memory-isolation/) | data layer: tenant memory isolation; one pooled AgentCore Memory reached only through an AgentCore Gateway with the native Memory connector, Cedar in `ENFORCE` binding writes (`actorId` = `tenant_id`, `sessionId` = `sub`) and exact-namespace recall (`namespace` = `tenant_id`) to the token, a resource policy denying every data operation outside the Gateway role, per-tenant extraction telemetry keyed by actor id | nothing; the construct takes any issuer meeting §2.1 (tenant-identity `shared-pool` through demo context) | construct `TenantMemoryIsolation`; `/application-plane/shared/memory/gateway` |
| [`tenant-usage-metering`](./samples/tenant-usage-metering/) | metering: one vendor-owned service; emitters admitted by their SigV4 role `<fleet>-ue-<emitterId>` and their registered tenant bindings, written by a registrar such as the control plane's hooks, a replayable raw store behind an EventBridge Custom Event Bus and Firehose, hourly recounts under a run-time meter catalog, `ADJUSTMENT` records for late events, HTTP and export sinks, a usage bus | `control-plane` vendor hooks (ADR-044) for registrations, through its hook contract only; until they are released the integration test is the registrar | constructs `TenantUsageMetering`, `UsageSubscriber`; `/application-plane/shared/metering/service`; the hook script and emitter snippet |
| [`tenant-front-door`](./samples/tenant-front-door/) | edge routing: one CloudFront multi-tenant distribution in an edge account serves a shared single-page app and routes `/api/*` and `/agents/*` to the cell that hosts the tenant; a CloudFront Function reads the tenant from the token claim (`single`) or the host (`host`) and looks it up in a KeyValueStore route table that only a registrar writes, called from the control plane's global hooks after a read of the placement; the cell verifies the token and checks the route hint; optional dedicated domains behind a DNS challenge | `control-plane` global hooks (ADR-0044: `PutHook`, `<fleet>-global-hook`, `globalHookManagedPolicyArns`), its reader role and `vendorIdpClientIds`, and its `GetCell`, `GetDeployment` and `GetTenant`; an issuer meeting §2.1 (`tenant-identity` `shared-pool` or `shared-pool-multi-tenant` for the demo and the integration test); optionally the `agentic-runtime-isolation` ingress (`baseUrl`) for `/agents/*` | constructs `TenantFrontDoor`, `CellRouteAccess`, `RouteHookAccess`; `/application-plane/shared/front-door/edge` and the two per-application parameters in §5.1 |
| [`agentic-untrusted-code-sandboxes`](./samples/agentic-untrusted-code-sandboxes/) | tools layer: untrusted code execution; one `run_code` tool that runs Python for one tenant at a time in a per-tenant sandbox (Lambda MicroVM, Nitro Sandbox task on ECS Managed Instances, or AgentCore Runtime session), the tenant chosen by the tool from the signed tenant context or the vendor's own API, input read with a `TenantId`-tagged role and handed to the sandbox as bytes, no route out of the sandbox subnets, no tenant credentials in the sandbox, every job bound by a start nonce to the sandbox it was started for, an optional DNS Firewall | for the gateway entry only, `agentic-runtime-isolation`'s `SharedIngress` and tools gateway, through its `ToolTarget` construct (an optional peer dependency); the core entry consumes nothing; the integration test also uses `tenant-identity` `shared-pool` as its issuer | constructs `UntrustedCodeSandboxes`, `RunCodeToolTarget` (from the `gateway` subpath); `/application-plane/shared/code-sandbox/sandboxes` |
| [`agentic-layered-token-exchange`](./samples/agentic-layered-token-exchange/) | identity and tools layers: a token exchange at every boundary an agent crosses; an agent gateway (AgentCore Gateway, custom JWT authorizer) whose REQUEST interceptor exchanges the user's token through Cognito token exchange for a token limited to the agent's declared tool scopes with the agent in `act`, and derives the Runtime session and user id from the verified claims; one IAM-only AgentCore Runtime per agent, reachable by the gateway role alone; a tool gateway whose REQUEST interceptor verifies the agent token, matches it to `act`, and exchanges again for a one-scope tool token; tools behind an HTTP API that check client, tenant, scope and agent; one audit line per exchange, joined on the token identifier | `tenant-identity` `shared-pool` (its user pool: the sample adds a managed login domain, two resource servers and its exchanging clients to it) | construct `LayeredTokenExchange`; `/application-plane/shared/token-exchange/layered` |

`agentic-runtime-isolation` vends the data layer's tenant-scoped
credentials: its TVM is always on and signs every model call
(agentic-runtime-isolation ADR-0018), and each tool assumes its own tenant
role from the signed tenant context the interceptor hands it.
`tenant-encrypted-ingestion` is the first data-layer sample: documents land
under one KMS key per tenant, and a consumer role, assumed with the
tenant's `TenantId` session tag, reads only that tenant's prefix. The two
compose only when a deployer wires them: naming a TVM-assumed role in
`tenant-encrypted-ingestion`'s `consumerRoles` prop puts it in each new
key's policy (statement 2b), and the deployer grants the role's own read
of `documents/<t>/*`; nothing in either sample does that automatically, and
neither sample's integration test exercises it. `tenant-memory-isolation`
is the memory layer: its Gateway trusts any issuer meeting §2.1, so an agent
holding a tenant-identity access token reaches only its own tenant's memory.

`tenant-front-door` is the edge in front of the application plane. It routes
a request to a cell by its tenant: from the same tenant claim every other
sample reads, or in `host` mode from the tenant's own host. It learns where a
cell is from the control plane's hooks, so placement stays the control
plane's. It does not verify the token: the cell's API does.

`agentic-layered-token-exchange` consumes `tenant-identity` (`shared-pool`)
and adds its own managed login domain, resource servers and exchanging
clients to that pool. It shares no resources or code with
`agentic-runtime-isolation`: it swaps the user's token at each of two
AgentCore Gateways with Cognito token exchange, where the isolation sample
mints transaction tokens itself.
