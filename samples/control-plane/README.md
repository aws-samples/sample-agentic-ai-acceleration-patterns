# The Cell-Based Control Plane

A control plane that deploys a vendor's applications for tenants into cells
across either the vendor's or the customer's AWS accounts. An
**application** is registered through the API: a source, the scripts that
deploy it, and how many tenants share one deployment. A **tenant** is a
customer; each application it uses is a **deployment**, placed into a cell of
that application. A cell is one **shared application deployment** plus up to
`maxTenants` deployments, each a tenant's **own per-tenant deployment**
inside the cell; `maxTenants: 1` yields dedicated tenant cells. Accounts are
**registered through the API** too: a vendor account holds one to many cells
up to a cell limit, may be shared by every application or dedicated to some,
and when every vendor account an application may use is full the fleet moves
on to the next registered one; a customer account receives only the
deployments that name it. Each account is reached through a role pair
installed in that account, which the account owner can revoke. **Vendor
hooks** run the vendor's own code before or after each cell and deployment
script, and around each change to an application, a tenant or an account,
in the control plane account under roles no cell account holds, so a
downstream system (a route registrar, metering, an audit export, a policy
gate) can admit the vendor without admitting a tenant. One service, one API
(26 operations), one DynamoDB table, one Step Functions workflow, four shared
AWS CodeBuild projects (two run scripts, two run hooks), one role pair per
account — for any number of applications.

- Design: [`architecture.md`](./architecture.md)
- Decisions and their reasoning trail: [`adr/`](./adr/) (one file per ADR, indexed in [`adr/README.md`](./adr/README.md))
- Threats and mitigations: [`threat-model.md`](./threat-model.md)
- Working specification the sample was built from: [`design/control-plane.spec.md`](./design/control-plane.spec.md)

## Architecture

![Components: a vendor operator's JWT reaches the control-plane API, which passes a caller context to the tenant service; the service claims a tenant slot and a cell slot atomically and starts the provisioning workflow, which runs the cell build (new cell only) and then the tenant build; each build assumes the provisioning role pair in its account (Account A vendor-owned, or Account B tenant-owned) to write and read that account's SSM namespaces; at registration the tenant service itself probes both roles and discards the credentials; each box names the pattern it carries](./diagrams/control-plane.components.drawio.svg)

A control plane that places deployments into cells across accounts it never
holds credentials for: every account's owner installs one role pair, and
that trust policy is the only thing the builds can act through.

![Architecture: a vendor operator calls API Gateway (the Lambda Authorizer validates the vendor IdP JWT), which invokes the Tenant Service Lambda; the service writes the DynamoDB table of accounts, cells and tenants and starts Step Functions, which runs the cell-scripts and tenant-scripts CodeBuild projects; each project calls sts:AssumeRole (with an external id) into the cell-provisioning or tenant-provisioning role of Account A or Account B, which writes or reads and writes that account's SSM Parameter Store namespaces; the Tenant Service's own role also assumes both roles once at PutAccount as a registration probe](./diagrams/control-plane.drawio.svg)

What a cell runs comes from its **application**, registered with
`PutApplication`: a CodeBuild source (`type`, `location`, optional
`sourceVersion`), two script sets, `cellScripts` and `tenantScripts`, each
with `create`, `update` and `delete`, `maxTenants`, a
`placementStrategy` (`FILL` or `ROUND_ROBIN`), and optionally the
parameters its scripts take: `parameters` for tenant scripts and
`cellParameters` for cell scripts (ADR-039, ADR-040). Lifecycle operations run the
matching script: `CreateDeployment` runs cell create (new cell only) then
tenant create, `UpdateCell` and `UpdateDeployment` run the update scripts,
`DeleteCell` and `DeleteDeployment` the delete scripts. A full commit SHA in
`sourceVersion` pins the source; a branch or tag is accepted and
`PutApplication` logs a warning. The definition is stamped onto each cell at
creation, so a replaced definition applies to new cells only and existing
cells keep their version. One control plane serves any number of
applications: their cells share the registered accounts, each account's role
pair and the two provisioning projects. Diagram source:
[`diagrams/control-plane.drawio`](./diagrams/control-plane.drawio).

Application code and hook code both come from the vendor, never from a stack
input and never from a tenant. An application's scripts come from the
`source` registered with `PutApplication`; a hook's script comes from the
hook's own `source`, registered with `PutHook` for a global hook or in the
application's `hooks` for an application hook. CodeBuild fetches either
source at the start of every build, from a git repository or an S3 location
CodeBuild can reach, so a full commit SHA in `sourceVersion` is what fixes
the code that runs (ADR-020).

## How it works

```
PutApplication (202)   ─► register an application: source, cell and tenant
                          scripts, maxTenants, placementStrategy, hooks
PutHook (200)          ─► optionally, register a global hook that runs for
                          every application
PutAccount (202)       ─► register an account: verify its role pair (handshake),
                          record owner (VENDOR | TENANT), maxCells and the
                          applications it admits
CreateTenant (202)     ─► record a customer; nothing is provisioned
                       ─► Step Functions ─► per record event: pre hooks, then
                                            the commit, then post hooks
GetApplication, GetAccount,
GetTenant            ◄─ poll each until ACTIVE / CREATE_FAILED
CreateDeployment (202) ─► placement: claim a slot in an ACTIVE cell of the
                          application with capacity, or claim a cell slot on an
                          eligible account and create a new cell record there,
                          atomically (implicit creation)
                       ─► Step Functions ─► per event: pre hooks, then
                                            CodeBuild assumes the account's
                                            provisioning role and runs the
                                            script, then post hooks; the cell
                                            create event (new cell only)
                                            before the tenant create event
GetDeployment        ◄─ poll until ACTIVE / CREATE_FAILED
```

**Applications.** An application is registered with `PutApplication`
(ADR-032) and owns the definition every one of its cells is stamped from,
plus the authoritative count of those cells. Neither the definition nor the
application list is a deployment input: a new application needs no
redeploy. An application with cells cannot be deleted (409).
`PutApplication` and `DeleteApplication` answer 202 and run the
application's record event (see Hooks on applications, tenants and
accounts); a replaced definition takes effect when that event commits it.

**Parameters.** An application declares the values its scripts take per
deployment or per cell. A tenant parameter is `{name, required, default?,
description?}`; a cell parameter is `{name, default, description?}` and
always has a default, because placement creates cells with no operator
present. Names are upper case (`[A-Z][A-Z0-9_]{0,63}`), at most 20 per list,
and a name appears in one list only. `CreateDeployment` and
`UpdateDeployment` take `parameters` for the deployment, `UpdateCell` for
the cell; the values are checked against the declarations (an undeclared
name, a missing required value, a value over 1,024 bytes or holding a
control character is a 400) and stored on the record. Every build of that
record gets each stored value, plus the default of each declared name
without one, as `PARAM_<NAME>`. Defaults are resolved per build and never
stored, so a changed default reaches existing deployments and cells on
their next build. Values are plain text, readable in the table, the
workflow history and the build's environment: never put a secret there;
pass a secret's name and let the script read it (spec N-11).

**Hooks.** A hook is vendor code that the workflow runs before (`PRE`) or
after (`POST`) a cell or deployment script, on the events it names:
`CELL_CREATE`, `CELL_UPDATE`, `CELL_DELETE`, `DEPLOYMENT_CREATE`,
`DEPLOYMENT_UPDATE` and `DEPLOYMENT_DELETE` (ADR-044). A definition is
`{hookId, events, phase, source, script, timeoutMinutes}`, with a timeout of
5 to 30 minutes (default 10). **Global hooks** apply to every application and
are registered with `PutHook`, at most five; **application hooks** are part
of an application's definition (`hooks` on `PutApplication`, at most five)
and are stamped onto each new cell with the rest of it, so a changed list
reaches new cells only. For each event, pre hooks run global then
application, the script runs, and post hooks run application then global,
one at a time and within a scope in `hookId` order. A pre hook that fails on
create or update stops the operation before the script runs, and a post hook
that fails marks it `*_FAILED` with the script's changes in place; either
way `statusReason` names the scope and the hook. On delete a failing hook is
tried three times, 60 and 120 seconds apart, then logged, counted in an
alarmed metric and skipped, so a delete always reaches its script. Global
hooks are read when the operation is accepted, and `GetCell` and
`GetDeployment` report in `lastGlobalHooks` which global hooks ran for the
last event, at which revision and on which commit. No operation runs a hook
on demand.

A hook build receives `EVENT`, `PHASE`, `HOOK_ID`, `HOOK_SCOPE`,
`APPLICATION_ID`, `CELL_ID`, `CELL_ACCOUNT_ID`, `OPERATOR_ID`,
`EXECUTION_ID`, `ATTEMPT`, `HOOK_SCRIPT`, the record's `PARAM_<NAME>` values,
`TENANT_ID` and `TENANT_NAME` on deployment events, and, on `POST` only,
`SCRIPT_OUTPUTS`: the outputs the script wrote, as a compact JSON object. A
script hands its post hooks those outputs by writing a JSON object of string
values (printable ASCII, keys `[A-Za-z][A-Za-z0-9_]{0,63}`, each once, at most
4,096 bytes compact) to the path in `OUTPUTS_FILE`; `{}` when it writes none.
An invalid file fails a create or update and is dropped on a delete. Outputs
come from the cell's account, which a tenant may own, so a hook validates
every value it uses and takes the identity it acts on from the variables
above. Hook builds run in the control plane account, global hooks under
`<fleet>-global-hook` and application hooks under `<fleet>-app-hook`; they
assume no role and never see the external id or the pair.

**Hooks on applications, tenants and accounts.** Hooks also run on nine
record events: `APPLICATION_CREATE`, `APPLICATION_UPDATE`,
`APPLICATION_DELETE`, `TENANT_CREATE`, `TENANT_UPDATE`, `TENANT_DELETE`,
`ACCOUNT_CREATE`, `ACCOUNT_UPDATE` and `ACCOUNT_DELETE` (ADR-045).
`PutApplication`, `DeleteApplication`, `CreateTenant`, `UpdateTenant`,
`DeleteTenant`, `PutAccount` and `DeleteAccount` validate the request
(`PutAccount` also probes the handshake), make one conditional write and
answer 202 with the record. The workflow then runs the event's pre hooks,
commits the change, runs its post hooks and writes the record `ACTIVE` or
`*_FAILED`. No build runs in a cell account, and post hooks get
`SCRIPT_OUTPUTS` `{}`. A create inserts the record `CREATING`, and nothing
is placed into or against it until it is `ACTIVE`. An update stages the new
values in `pending`, which the `Get` operation returns, and the stored
values stay in force until the pre hooks pass, so a failing pre hook leaves
the record `UPDATE_FAILED` with its old values. A delete moves the record to
`DELETING`, under the same empty check as before, and the workflow deletes
it; delete hooks are retried and skipped as above, so a delete always
completes. An account's `externalId` is the one value never staged:
`PutAccount` writes it in the request, once the probe has passed, so no hook
can refuse or delay a rotation, and on an `UPDATING` account a put with the
values in flight writes only the new id and runs no hook.

Application events run the global hooks and the application hooks of the
definition being written (the stored ones on delete); tenant and account
events run global hooks only, and `PutApplication` refuses an application
hook that names one. A record event's hook build gets `EVENT`, `PHASE`,
`HOOK_ID`, `HOOK_SCOPE`, `HOOK_SCRIPT`, `OPERATOR_ID`, `EXECUTION_ID`,
`ATTEMPT` and the record's fields: `APPLICATION_ID`; `TENANT_ID` and
`TENANT_NAME`; or `ACCOUNT_ID`, `ACCOUNT_OWNER` and
`ACCOUNT_APPLICATION_IDS` (comma-separated, empty for a shared account). It
never gets an external id, a parameter, a source or a script.
`GetApplication`, `GetTenant` and `GetAccount` report `status`,
`statusReason`, `lastGlobalHooks` and `operationId`, the name of the last
operation's execution and its hooks' `EXECUTION_ID`.

A `CREATE_FAILED` application or account is put again or deleted, a
`CREATE_FAILED` tenant is deleted, an `UPDATE_FAILED` record takes another
update or a delete, and a `DELETE_FAILED` one another delete. When the
workflow cannot be started the call answers 500 and leaves the record
`*_FAILED`, except a first create that Step Functions refused, which leaves
no record. `PutHook` and `DeleteHook` stay synchronous and run no hook.

**Extending the control plane with hooks.** Hooks are how a vendor adds
its own steps to the control plane without changing it: a `PRE` hook can
check or prepare before a change and refuse it, and a `POST` hook can act on
what the change made. Each entity the control plane manages has its own
events, so a hook can attach where its job belongs:

| Entity | Events | Example `PRE` use | Example `POST` use | Scopes |
|---|---|---|---|---|
| Application | `APPLICATION_CREATE`, `_UPDATE`, `_DELETE` | check the application id against an approved list (a record hook gets ids, never the source or scripts) | publish the application to a catalogue | global, application |
| Tenant | `TENANT_CREATE`, `_UPDATE`, `_DELETE` | refuse a name or a customer that fails a check (CRM, sanctions list) | open a billing or CRM record; on delete, close it | global |
| Account | `ACCOUNT_CREATE`, `_UPDATE`, `_DELETE` | check an account against an approved list before it takes cells | add the account to an inventory or CMDB | global |
| Cell | `CELL_CREATE`, `_UPDATE`, `_DELETE` | check capacity or a change window | register the cell's endpoints (from `SCRIPT_OUTPUTS`) in DNS or monitoring | global, application |
| Deployment | `DEPLOYMENT_CREATE`, `_UPDATE`, `_DELETE` | check the tenant's entitlement to the application | register the tenant's route at a front door; start metering | global, application |

Use a global hook for a concern of the whole fleet (audit, metering,
inventory, policy) and an application hook for one application's own needs
(its route, its catalogue entry). On delete, `PRE` hooks run while the
record and what it made still exist, so a hook that removes a route or a
DNS record removes it before the script tears down what it points at. A
delete hook cannot refuse: it is retried and then skipped. On a cell or
deployment delete, put cleanup that must happen in the script and use the
hook for the outside world. An application, tenant or account delete runs
no script, so cleanup outside the control plane can only live in a hook,
and a skipped one leaves that state behind; the `HookSkipped` metric and
its alarm show it.
Two hooks to start from are in [`scripts/sample-hook/`](./scripts/sample-hook/):
`audit.sh`, a `POST` hook that logs one JSON line per event, and
`name-gate.sh`, a `PRE` hook on tenant events that refuses names outside a
house rule. The End-to-end demo registers both. A hook gets only the
permissions you attach to its scope's role (Deploy). Every hook of a scope
shares that one role, so a policy you attach for one global hook reaches
every global hook; give each scope the least its hooks need.

**Tenants and deployments.** A tenant (`CreateTenant`) is a customer record:
a name, a description, and the count of its deployments. Its operations
run no build and answer 202 (see Hooks on applications, tenants and
accounts). A **deployment** (`CreateDeployment` on
`/tenants/{tenantId}/deployments`) is that tenant in one application,
addressed by tenant and application id; it owns the cell placement and the
build state (ADR-037). A tenant has at most one deployment per application
(a second is a 409), and a tenant with deployments cannot be deleted (409).

**Accounts.** Every cell lives in an account an operator registered with
`PutAccount` (ADR-024). A **vendor-owned** account (`owner: VENDOR`) is fleet
capacity: an untargeted `CreateDeployment` places into vendor-owned accounts
that admit the application, up to each one's `maxCells`, so registering a
second account is how the fleet grows past the first. An account without
`applicationIds` is **shared** and admits every application; one with
`applicationIds` is **dedicated** to those (ADR-033). New cells go to
dedicated accounts before shared ones (ADR-035); inside each group the
application's `placementStrategy` decides: `FILL` fills the oldest registered
account first, `ROUND_ROBIN` picks the one with the fewest cells (ADR-036). A
**tenant-owned** account (`owner: TENANT`) is a customer's: placement never
chooses it, and a deployment lands there only when `CreateDeployment` names
it (`accountId`); naming an account that does not admit the application is a
400. When every eligible account is full, `CreateDeployment` fails with
`InsufficientCapacityError` (409) and writes nothing — capacity is an
operator decision, never created implicitly. The control plane's own account
is registered the same way.

**The role pair.** Every account that hosts cells — including the control
plane's own — installs two IAM roles, `<fleet>-cell-provisioning` and
`<fleet>-tenant-provisioning` (ADR-025). Each trusts the control plane's
matching build role and its API role, behind an external id (required for a
customer's account, optional for the vendor's own), and carries only the SSM
namespace grants below. A build tags its session with what it acts for
(ADR-0051): `CellId` on a cell build, and `CellId`, `TenantId` and
`ApplicationId` on a tenant build, all transitive. Each trust has three
statements: the API role's AssumeRole without tags, the build role's
AssumeRole with its tag keys and the external id, and the build role's
TagSession with those tags (STS does not evaluate the external id there).
The pair's own grants name each session's own namespace by its tags, so
through them cell 1's session cannot write cell 2's parameters in the same
account. This holds for defects and scripts that stay in their session.
A script that reaches the build role's credentials (a container escape or
`/proc` access to the agent) can assume the pair in any registered account
with any cell's or tenant's tags; the sample accepts that as the CodeBuild
trust boundary (threat model T29, M35). A stack the script deploys acts
through its CloudFormation execution role, which carries no tags
(Production hardening checklist, Accounts). The CodeBuild build assumes
the role before your script runs, so the script executes **in** the cell's
account with exactly what that account's owner installed. One pair serves
every application the account admits. A customer installs the pair with
the `CellAccountStack` in their own account, registers it (or
has the vendor register it) with the same external id, and can revoke the
control plane at any time by deleting the pair; the control plane holds no
customer credentials, only the account id. `PutAccount` checks the handshake
up front by assuming both roles and discarding the credentials, and proves
the pair enforces a supplied external id by assuming each role once more
without it and requiring a refusal (ADR-027, ADR-030).

Cells are homogeneous by construction per application: tenants and
deployments carry no source or scripts of their own, and a deployment is only
ever placed into a cell of its own application. There is no explicit
cell-create API — a cell is created implicitly when a deployment finds no
free capacity among its application's cells.

Scripts run in shared CodeBuild projects via per-execution `StartBuild`
overrides, under the cell account's provisioning role. Cell scripts receive
`APPLICATION_ID`, `CELL_ID`, `CELL_ACCOUNT_ID`, `OPERATION`, and
`OPERATOR_ID`; tenant scripts receive `TENANT_ID` (the same id in every
application the tenant uses), `TENANT_NAME` (the tenant's stored name, on
every operation — ADR-023), `APPLICATION_ID`, `CELL_ID`, `CELL_ACCOUNT_ID`,
`OPERATION`, `OPERATOR_ID`, and (on create) `ADMIN_EMAIL` for
application-plane user bootstrap. Every script gets `OUTPUTS_FILE`, the path
for its outputs (see Hooks). Each script also gets `PARAM_<NAME>` for
its own set only: cell scripts the cell's parameters, tenant scripts the
deployment's; a declared name with neither a value nor a default is unset,
not empty. All four SSM namespaces live in the cell's
account: both script sets read the account-wide `/application-plane/shared/*`
(infrastructure every application in the account may use, such as an
identity platform) and their application's
`/application-plane/applications/<applicationId>/shared/*` (ADR-034, ADR-038);
the cell create script publishes shared resource identifiers to
`/application-plane/cells/<cellId>/*`; tenant scripts read their own
cell's path and write their own state under
`/application-plane/tenants/<tenantId>/<applicationId>/*` (ADR-037).

Every API operation requires a JWT from your **vendor IdP**, validated by a
Lambda Authorizer. The token's `role` claim decides what the caller may do
(spec R-36): a value in `allowedRoles` (`operator` by default) holds every
operation, and a value in `readerRoles` (none by default) holds the twelve
`GET` operations only. A token whose role is in neither list is denied
(403), so configure your IdP to mint `role: "operator"` on operator tokens
(ADR-018) and your reader value on reader tokens (ADR-042).
Customer identity is an application plane decision made by
your provisioning scripts, not the control plane.

## Deploy

Prerequisites: an AWS account, Node.js 22+, the [Smithy CLI](https://smithy.io/2.0/guides/smithy-cli/cli_installation.html),
`jq` for the demo below, and an OIDC vendor IdP (any issuer with OIDC
discovery works — a Cognito user pool is the quickest to stand up).

Build first (Smithy build, compile, tests and synth), then deploy with the
two required context inputs. The optional `demoApplicationIds` publishes, in
the stack's own account, the demo shared parameter
`/application-plane/applications/<applicationId>/shared/base-domain` that the
sample cell script reads, once per listed application id (a real application
plane publishes its own, ADR-010):

```bash
npm ci
npx projen build
npx cdk deploy \
  --context vendorIdpIssuerUrl=https://YOUR_ISSUER \
  --context vendorIdpAudience=YOUR_AUDIENCE \
  --context demoApplicationIds='["demo"]'
```

The stack is named `control-plane-dev`; `--context stackName=<name>` names
it otherwise. One account and Region holds one control plane: each stack
creates the fixed `/control-plane/tenant-api-url` parameter, so a second
stack fails to deploy there whatever its name and `fleetName`.

The stack carries no application: register one after the deploy with
`PutApplication`. The definition is validated by the API (400 on a missing
script path, `maxTenants` below one, or an id outside `[a-z0-9-]{1,32}`) and
stamped onto every cell of the application created afterwards; replacing it
never affects existing cells.

```bash
API_URL=$(aws ssm get-parameter --name /control-plane/tenant-api-url --query Parameter.Value --output text)
TOKEN="<a JWT from your vendor IdP>"
curl -s -X PUT "${API_URL}applications/demo" \
  -H "Authorization: Bearer ${TOKEN}" -H "Content-Type: application/json" \
  -d '{
    "source": { "type": "GITHUB", "location": "https://github.com/YOUR_ORG/YOUR_REPO.git" },
    "cellScripts": {
      "create": "samples/control-plane/scripts/sample-cell/create.sh",
      "update": "samples/control-plane/scripts/sample-cell/update.sh",
      "delete": "samples/control-plane/scripts/sample-cell/delete.sh"
    },
    "tenantScripts": {
      "create": "samples/control-plane/scripts/sample-tenant/create.sh",
      "update": "samples/control-plane/scripts/sample-tenant/update.sh",
      "delete": "samples/control-plane/scripts/sample-tenant/delete.sh"
    },
    "maxTenants": 10,
    "placementStrategy": "FILL"
  }'
```

The call answers 202 with the application `CREATING`. Repeat this until
`status` is `ACTIVE`, seconds when no hook matches the event:

```bash
curl -s -H "Authorization: Bearer ${TOKEN}" "${API_URL}applications/demo" | jq -r .application.status
```

The stack also installs the role pair in its own account, so the next step
is to register that account (the stack's `ControlPlaneAccountId` output is
its id). Without `applicationIds` the account is shared and admits every
application:

```bash
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
curl -s -X PUT "${API_URL}accounts/${ACCOUNT_ID}" \
  -H "Authorization: Bearer ${TOKEN}" -H "Content-Type: application/json" \
  -d '{ "owner": "VENDOR", "maxCells": 10 }'
curl -s -H "Authorization: Bearer ${TOKEN}" "${API_URL}accounts/${ACCOUNT_ID}" | jq -r .account.status
```

Poll the account the same way until it is `ACTIVE`. Without a registered
vendor-owned account that is `ACTIVE` and admits the application, the first
`CreateDeployment` is a 409 `InsufficientCapacityError` that says so.

### Teardown

Teardown runs the lifecycle backwards through the API, then removes the
stacks. The control plane refuses shortcuts: a tenant with deployments, a
cell with deployments, an account with cells, an application with cells, and
an in-flight record are all 409s, so nothing is orphaned in an account the
control plane can no longer reach.

1. `DeleteDeployment` every deployment (poll `GetDeployment` until 404), then
   `DeleteCell` every cell (poll `GetCell` until 404): the delete scripts run
   in each cell's account and the account's and application's cell slots are
   released.
2. `DeleteTenant` every tenant, `DeleteAccount` every account
   (`ListAccounts` shows them all at `0/n`) and `DeleteApplication` every
   application (`ListApplications` shows `cellCount` 0); each answers 202
   and is done when its `Get` answers 404. Then `DeleteHook` every global
   hook (`ListHooks`).
3. `npx cdk destroy` the control plane stack with the same context inputs
   you deployed with.
4. In every other account, its owner runs `npx cdk destroy` on the pair
   stack. `DeleteAccount` only deregistered the account on the vendor's side;
   the pair, and the trust it grants, stay until the owner removes them
   (T32).

The sample's DynamoDB table is destroyed with the stack (the hardening
checklist asks for `RETAIN` in a real deployment). The API access log group
may survive the destroy (Known issues); delete it by hand.

### Adding an account

To host cells in another account — a second fleet account, or a customer's —
its owner deploys the **account role pair** there, then an operator registers
it. The role pair stack takes the control plane's account id (the
`ControlPlaneAccountId` stack output), the same `fleetName` (default
`control-plane`), and an external id that the trust policies will then
require. A customer's account must have one: `PutAccount` refuses
`"owner": "TENANT"` without it (ADR-029); a second vendor account may omit it.
It is the standard confused-deputy guard for a role handed to a third party
(ADR-025). Each half's trust holds the id twice, once per AssumeRole
statement, so an id longer than about 420 characters (about 400 in
`aws-us-gov`, less with a longer fleet name) pushes the tenant half's
trust past IAM's default trust policy size quota (2,048 characters,
adjustable to 4,096); `cdk synth` warns when it does:

```bash
npx cdk deploy control-plane-cell-account \
  --context cellAccount='{ "controlPlaneAccountId": "<CONTROL_PLANE_ACCOUNT_ID>", "externalId": "<a value the customer chooses>" }'
```

Run that with credentials for the account that will host the cells. That
account needs the same prerequisites as the control plane's (Node.js 22+,
`npm ci`, a CDK bootstrap in the target Region) plus two values from the
vendor: the control plane account id and the fleet name. With
`--context cellAccount` the app synthesizes only this stack (named
`<fleetName>-cell-account`) and needs none of the control plane inputs. The
stack installs `control-plane-cell-provisioning` and
`control-plane-tenant-provisioning` with the SSM namespace grants and nothing
else; the sample cell script also reads a demo
`/application-plane/applications/<applicationId>/shared/base-domain`
parameter, which `"demoApplicationIds": ["demo"]` inside the `cellAccount`
value adds for each listed application (a real application plane publishes
its own, ADR-010). A customer is running the vendor's CDK app with
administrative rights in their account (T33): review the template with
`npx cdk synth --context cellAccount='{...}'` first, or deploy that
synthesized template directly. Then register the account with the same
external id; `PutAccount` fails with a 400 if a tenant-owned account has no
external id, with a 404 if `applicationIds` names an unregistered
application, and with a 400 naming the role if the pair is missing, the
external id does not match, or the pair was installed without one and so
does not require it:

```bash
curl -s -X PUT "${API_URL}accounts/<ACCOUNT_B_ID>" \
  -H "Authorization: Bearer ${TOKEN}" -H "Content-Type: application/json" \
  -d '{ "owner": "TENANT", "maxCells": 1, "externalId": "<the same value>", "applicationIds": ["demo"] }'
```

A vendor-owned account (`"owner": "VENDOR"`) joins the fleet and fills
automatically for the applications it admits; a tenant-owned one receives
only deployments whose `CreateDeployment` carries
`"accountId": "<ACCOUNT_B_ID>"` and names an application it admits. Leave
`applicationIds` out to admit every application; re-run `PutAccount` to
change the list (existing cells stay). `fleetName` is the one deployment
input both stacks must agree on. It matches `[a-z0-9][a-z0-9-]{0,31}`
(checked at synth) and names the seven roles (`<fleet>-api`,
`<fleet>-cell-build`, `<fleet>-tenant-build`, `<fleet>-global-hook`,
`<fleet>-app-hook` in the control plane account, and the pair), the four
CodeBuild projects (`<fleet>-cell-build`, `<fleet>-tenant-build`,
`<fleet>-global-hook`, `<fleet>-app-hook`) and the workflow
(`<fleet>-workflow`). Role names are account-wide and project and workflow
names per Region, so two control planes in one account need different fleet
names, in every Region.

One optional context input, `tenantBuildManagedPolicyArns`, attaches
deployer-supplied customer-managed IAM policies to the tenant provisioning
role of the stack's own account in addition to its SSM grants, so a tenant
script can call an application-plane API with a policy that plane publishes
(ADR-022, ADR-025). Each entry must be a managed-policy ARN in the stack's
own partition and account, or synth fails; the check needs the target account
and Region, which `cdk deploy` supplies through `CDK_DEFAULT_ACCOUNT` /
`CDK_DEFAULT_REGION`, so a non-empty list on an environment-agnostic synth
(for example `cdk synth` with no credentials) also fails rather than
deferring the account check to deploy time. The `cellAccount` context accepts
the same key for another account's tenant provisioning role — the owner of
that account attaches policies there, never the control plane. The same
deploy command with the optional input added:

```bash
npx cdk deploy \
  --context vendorIdpIssuerUrl=https://YOUR_ISSUER \
  --context vendorIdpAudience=YOUR_AUDIENCE \
  --context demoApplicationIds='["demo"]' \
  --context tenantBuildManagedPolicyArns='["arn:aws:iam::123456789012:policy/PlatformInvokePolicy"]'
```

`cellBuildManagedPolicyArns` does for the cell provisioning role what
`tenantBuildManagedPolicyArns` does for the tenant role (ADR-0047), with the
same check, on the control plane stack and in the
`cellAccount` context. Use it when a cell script deploys with a tool the
account owner allows, such as a CDK bootstrap kept for cells. The cell role
also trusts the control plane's API role, for the `PutAccount` handshake
(ADR-0028), so the API role can use every policy attached here too. The
platform stress test attaches one policy, which lets the cell build assume
the deploy role and the two asset-publishing roles of a cell-only CDK
bootstrap with the qualifier `cell`, with `sts:TagSession` for the
inherited `CellId` key only beside it, because the build's session carries
that transitive tag (ADR-0051). It leaves out the bootstrap's lookup
role, which holds `ReadOnlyAccess`: with it, the cell build and the API
role could read every cell's data in the account. A cell app that needs
context lookups commits them to `cdk.context.json` instead. Replace
`<PARTITION>` (`aws` in most Regions), `<ACCOUNT_ID>` and `<REGION>`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "sts:AssumeRole",
      "Resource": [
        "arn:<PARTITION>:iam::<ACCOUNT_ID>:role/cdk-cell-deploy-role-<ACCOUNT_ID>-<REGION>",
        "arn:<PARTITION>:iam::<ACCOUNT_ID>:role/cdk-cell-file-publishing-role-<ACCOUNT_ID>-<REGION>",
        "arn:<PARTITION>:iam::<ACCOUNT_ID>:role/cdk-cell-image-publishing-role-<ACCOUNT_ID>-<REGION>"
      ]
    },
    {
      "Effect": "Allow",
      "Action": "sts:TagSession",
      "Resource": [
        "arn:<PARTITION>:iam::<ACCOUNT_ID>:role/cdk-cell-deploy-role-<ACCOUNT_ID>-<REGION>",
        "arn:<PARTITION>:iam::<ACCOUNT_ID>:role/cdk-cell-file-publishing-role-<ACCOUNT_ID>-<REGION>",
        "arn:<PARTITION>:iam::<ACCOUNT_ID>:role/cdk-cell-image-publishing-role-<ACCOUNT_ID>-<REGION>"
      ],
      "Condition": { "ForAllValues:StringEquals": { "aws:TagKeys": ["CellId"] } }
    }
  ]
}
```

That policy is safe only in an account that holds nothing but cells, with a
cell bootstrap whose execution role and every cell role carry a permissions
boundary, and every cell role sits on a `/cell/` role path (ADR-0047). The
control plane's own account never qualifies, because it holds the control
plane: on the control plane stack, attach only policies scoped to the cell's
own resources. There the cell role also carries the control plane's explicit
deny (spec R-41, below), which overrides any attached policy that grants a
denied action. A policy that reaches an administrator role, the default CDK
bootstrap (`cdk-hnb659fds-*`), or any role other than the three `cdk-cell-*`
roles above and the cell lookup role makes the cell build and the API role
administrators of the account; one that reaches the cell lookup role lets
both read the whole account. Without the lookup role, `cdk deploy` prints a
warning that it could not assume it and goes on with the deploy role.

`concurrentBuildLimit` (default 5, ADR-0046) caps concurrent builds on every
CodeBuild project the control plane creates. It bounds what a leaked
operator token or a runaway client can spend (T16, M17). A tenant build takes
one to two minutes, so at 5 the control plane onboards about three tenants a
minute. CodeBuild refuses a build over the limit; the workflow retries the
start for about 10 minutes (at most 20) and then fails the operation with a
reason that names the refusal (ADR-0049). That holds a burst of a few times
the limit, not an unbounded queue: keep larger waves near the limit, or
raise it for a large onboarding wave. The value must be an integer
from 1 to 100, or synth fails; above 20 the synth warns. Raise the account's
CodeBuild quota for concurrent `BUILD_GENERAL1_SMALL` builds first, to at
least the value times the number of CodeBuild projects the stack creates
(four: the cell and tenant projects and the two hook projects); the service
default is 1. The synth warning prints the figure. The
execution surge alarm (more than 20 executions in five minutes, no actions)
fires during any large onboarding:

```bash
npx cdk deploy \
  --context vendorIdpIssuerUrl=https://YOUR_ISSUER \
  --context vendorIdpAudience=YOUR_AUDIENCE \
  --context concurrentBuildLimit=50
```

Two more optional inputs give the hook roles what their hooks need:
`globalHookManagedPolicyArns` attaches customer-managed policies to
`<fleet>-global-hook`, the role every global hook runs under, and
`appHookManagedPolicyArns` to `<fleet>-app-hook`, the role every application
hook runs under (spec R-41, ADR-044). Both are validated as
`tenantBuildManagedPolicyArns` is (the stack's own partition and account),
and an ARN in both lists fails synth, so no policy reaches both scopes.
Without them a hook role can write its logs and nothing else. The stack
grants no read on a hook source: when a hook's source needs one (an S3
location, a private repository), grant it yourself, as for the provisioning
projects (spec N-6), for example in a policy of one of these two lists.
Every hook of a scope shares its role, so a policy attached for one hook is
held by all of them. An explicit deny on both hook roles, both build roles
and the home account's pair (spec R-41) keeps any attached policy from
changing or starting the control plane's own workflow, projects, table, API,
functions or roles; on the home pair that includes the policies of
`tenantBuildManagedPolicyArns` and `cellBuildManagedPolicyArns`. It does not
stop reads: table reads and `states:DescribeExecution` or
`codebuild:BatchGetBuilds` on the control plane's executions and builds stay
open to an attached policy, and those carry an account's `externalId` (spec
N-10):

```bash
npx cdk deploy \
  --context vendorIdpIssuerUrl=https://YOUR_ISSUER \
  --context vendorIdpAudience=YOUR_AUDIENCE \
  --context globalHookManagedPolicyArns='["arn:aws:iam::123456789012:policy/RouteRegistrarWrite"]' \
  --context appHookManagedPolicyArns='["arn:aws:iam::123456789012:policy/AppHookMetering"]'
```

Two optional context inputs choose which `role` claim values the authorizer
admits and what each may do (spec R-36, ADR-042). `allowedRoles` (default
`["operator"]`) gets every operation. `readerRoles` (default none) gets the
twelve `GET` operations and nothing else, for a system that only looks
placement up, such as a route registrar or a dashboard. Use a namespaced
reader value, not a word a broader issuer may already mint. A value in both
lists, or outside `[A-Za-z0-9:._-]{1,64}`, fails synth:

```bash
npx cdk deploy \
  --context vendorIdpIssuerUrl=https://YOUR_ISSUER \
  --context vendorIdpAudience=YOUR_AUDIENCE \
  --context readerRoles='["control-plane:reader"]'
```

A machine client, such as a route registrar on the client credentials
flow, gets a Cognito access token with no `aud`. List its client id in
`vendorIdpClientIds` (default none, spec R-38, ADR-043). A token without
`aud` passes only when its `client_id` is listed and equals its `sub`; a
token with `aud` is checked against the audience. Set
`vendorIdpRequiredScope` to this API's resource-server scope as well, so
the client's tokens for another API on the issuer are refused here. The
path expects the RFC 9068 claims (`client_id`, and `sub` equal to it),
which Cognito mints. The issuer must still add `role` to that token: on
Cognito, a pre token generation trigger on the V3 event, which needs the
Essentials or Plus feature plan:

```bash
npx cdk deploy \
  --context vendorIdpIssuerUrl=https://YOUR_ISSUER \
  --context vendorIdpAudience=YOUR_AUDIENCE \
  --context readerRoles='["control-plane:reader"]' \
  --context vendorIdpClientIds='["YOUR_MACHINE_CLIENT_ID"]' \
  --context vendorIdpRequiredScope=YOUR_RESOURCE_SERVER/read
```

### Upgrading a deployment whose projects and workflow have generated names

The four CodeBuild projects and the workflow have physical names built from
the fleet name, so the trust and deny policies can name them by ARN before
they exist (ADR-044). A control plane deployed from a version whose two
provisioning projects and workflow had CDK-generated names replaces them on
this upgrade. CloudFormation deletes the old state machine, which terminates
each of its running executions at the next state transition and strands that
execution's cell or deployment in `CREATING`, `UPDATING` or `DELETING`. Drain
the control plane first, in three deploys (spec R-41):

1. **Close.** Redeploy the version you run, unchanged except for
   `--context allowedRoles='["control-plane:closed"]'`, a role your issuer
   never mints and that is not in `readerRoles`. Once the authorizer's cached
   results expire, every call from a token whose role is not in
   `readerRoles` is refused with 403, reads included; watch the drain with a
   reader token.
2. **Upgrade.** Wait at least 90 seconds after the Close deploy completes
   (the 60-second authorizer cache plus the 29-second integration timeout;
   the API function's own timeout stays at or below it). Then check that
   `aws stepfunctions list-executions --state-machine-arn <old workflow ARN>
   --status-filter RUNNING` is empty, and deploy this version with
   `allowedRoles` still `["control-plane:closed"]`. Restoring the roles in
   this deploy would let an operation accepted mid-update start on the old
   workflow.
3. **Open.** Redeploy this version with `allowedRoles` restored. A refusal
   cached during the drain can last up to 60 seconds after this.

The gate refuses machine clients with an operator role as it refuses people,
so automation that uses one, status polling included, holds off or retries
after Open. The fleet name must start with a letter or digit, as a
CodeBuild project name does, so a fleet whose name starts with a hyphen
fails synth and needs a new name. Renaming a fleet replaces every fleet
role, so the role pair is reinstalled under the new name in every
registered account.

### Upgrading to asynchronous application, tenant and account operations

`PutApplication`, `DeleteApplication`, `CreateTenant`, `UpdateTenant`,
`DeleteTenant`, `PutAccount` and `DeleteAccount` answer 202 from this
version on, where they answered 200 before (ADR-045). This is a breaking
change for every API client. The response carries the record and its
`status`, and the record is usable only once it is live: `ACTIVE`, or
`UPDATING` or `UPDATE_FAILED` after a replace, whose stored values stay in
force. A client that uses a record straight after creating it, such as a
sign-up flow that calls `CreateTenant` and then `CreateDeployment`, polls
the record's `Get` operation until `ACTIVE` first, or retries the 409 the
deployment gets meanwhile. A client that needs the new values of an update
polls until the record leaves `UPDATING`, and a client that deletes polls
until the `Get` answers 404. Change the clients with the upgrade.

Records stored before the upgrade have no `status` and read as `ACTIVE`,
so the upgrade writes nothing to the table and needs no data migration. It
needs no drain of its own. The drain in the previous section still applies
when the version you run has generated project and workflow names.

### Upgrading to session-tagged builds

Builds tag their session with the cell, tenant and application they act for,
and the role pair's trust requires those tags (ADR-0051). This is a breaking
change for every account owner. A pair from an earlier version refuses the
tagged AssumeRole, and a pair from this version refuses the untagged one an
earlier control plane makes, so every build in that account fails into
`*_FAILED` until both sides match. Upgrade with no build in between:

1. Stop starting builds: hold off `CreateDeployment`, `UpdateDeployment`,
   `DeleteDeployment`, `UpdateCell` and `DeleteCell`, and wait until no
   execution of `<fleet>-workflow` is running.
2. Redeploy `CellAccountStack` from this version in every other registered
   account (each account's owner does this).
3. Deploy the control plane stack from this version. It updates the build
   roles, the buildspec and the home account's pair in one deploy.
4. Start builds again.

The `PutAccount` handshake does not show whether a pair accepts tags,
because the API role passes none. An account whose owner skipped step 2
fails its first build with the AssumeRole refusal as `statusReason`; the
owner redeploys the pair, and the operator re-runs the operation
(`UpdateCell`, `UpdateDeployment`, or delete and create again after
`CREATE_FAILED`).

To roll back, keep the same order with the earlier version: hold builds,
redeploy the earlier `CellAccountStack` in every other account, deploy the
earlier control plane stack, then start builds again. Between the two
deploys every build fails closed at AssumeRole, as on the way up.

A cell script that assumes a further role in its account (a CDK bootstrap
role, for example) keeps the tags on that session, because they are
transitive, and no later session can replace them. That chained AssumeRole
needs `sts:TagSession` on both sides: in the next role's trust, which the
current default CDK bootstrap template allows (check an older bootstrap
with `aws iam get-role` on the deploy role and re-bootstrap before step 2
if its trust lacks `sts:TagSession`), and in the policy that lets
the pair role assume it. A policy in `cellBuildManagedPolicyArns` or
`tenantBuildManagedPolicyArns` that allows only `sts:AssumeRole` on such a
role is refused once the builds are tagged; add `sts:TagSession` on the
same roles, as the `cellBuildManagedPolicyArns` example under Adding an
account does, in step 2 for each other account, and before step 3 for the
control plane's own account.

### Example: mounting tenant-identity

The [`tenant-identity`](../tenant-identity/) sample is the worked consumer of
`TENANT_NAME` and `tenantBuildManagedPolicyArns`: its control-plane mount
runs as the tenant scripts, reads `TENANT_NAME` to name the tenant it
onboards, and is granted the platform API through a `PlatformInvokePolicy` it
publishes and that the deployer passes here as
`tenantBuildManagedPolicyArns`. Deploy steps are in its README,
[Mounting under the control plane](../tenant-identity/README.md#mounting-under-the-control-plane).
The joint integration test
([`scripts/integ-control-plane.sh`](../tenant-identity/scripts/integ-control-plane.sh),
specified in [`design/control-plane-mounting.spec.md`](../tenant-identity/design/control-plane-mounting.spec.md))
deploys this control plane with that wiring and is the reference implementation
for it — read it rather than copying the wiring from prose.

## Deployment integration test

```bash
export AWS_REGION=eu-central-1
export CP_INTEG_ACCOUNT_B=<ACCOUNT_B_ID>
npx projen integ
```

A run takes about two hours (an estimate from its build count)
across two non-production accounts and three applications, with global and
application hooks, and costs under a dollar in throwaway resources; each run
takes its own fleet name, but only one control plane stack fits in an
account and Region at a time (the fixed `/control-plane/tenant-api-url`
parameter above), so runs in one account and Region go one after another.
See [integration-test.md](./integration-test.md) for the second account's
bootstrap, what the run stands up in each account, its steps and its knobs.

A second, smaller test checks the session tags of ADR-0051 with real IAM in
the same two accounts, on a fleet of its own, in about 10 minutes
(integration-test.md, "Session tags"):

```bash
npx projen integ:session-tags
```

## Platform stress slice

The sample is a slice of the repository's platform stress test
([`docs/stress-test.spec.md`](../../docs/stress-test.spec.md),
[`stress/`](../../stress/README.md)). The slice deploys a control plane of its
own in the platform account, `<STRESS_PREFIX>-control-plane` with the fleet
name `<STRESS_PREFIX>` in lower case and `concurrentBuildLimit` from
`STRESS_BUILD_LIMIT` (default 50, [ADR-0046](./adr/0046-make-the-concurrent-build-limit-a-prop.md)),
beside `<STRESS_PREFIX>-cp-setup`, a throwaway vendor IdP and the script
source. It registers the stress application
([`stress/application/`](../../stress/application/README.md)), whose cell
scripts deploy one `agentic-runtime-isolation` cell into a standalone cell
account through the account's role pair and cell bootstrap, and whose tenant
scripts subscribe one tenant on its cell. Before every run it checks each cell
account (spec §3.7) and refuses one that holds anything but the cell
bootstrap, the role pair, the owner's listed account-base stacks and cells.

Each cell account's owner first deploys the owner stacks, the cell bootstrap
and the role pair there (`stress/application/README.md`, steps 1, 2 and 4).
The run then needs a cell accounts file outside the repository:

```json
{ "accounts": [{ "label": "cell-account-1", "accountId": "<id>", "profile": "<a CLI profile with read access>",
  "accountBaseStackArns": ["<CellPolicies stack ARN>", "<CellAccountBase stack ARN>"] }] }
```

```bash
export AWS_REGION=eu-central-1 STRESS_PREFIX=StressCp STRESS_CELL_ACCOUNTS=<the file>
cd ../../stress
./run.sh run --tier small --slices control-plane --remove-fixtures
```

`STRESS_REGIONS` (comma-separated, default `AWS_REGION`) names the Regions the
account check lists stacks in: every Region the run uses (spec §3.7).
`STRESS_UNPACED=1` sends every wave of creates and deletes at once instead of
at the build limit (below). A record's `quotas` holds the peak of operations
the driver's paced waves kept in flight (onboarding and every removal, capped
at the build limit when unpaced), which bounds its draw on the platform
account's concurrent Linux/Small builds. The unpaced bursts, the placement
race's racers and the read-rate churn, are not counted, so those two records
show the peak of their paced removals only. Lambda concurrency and STS are
budgeted (`slice.sh budget`) but not measured. The API Gateway control-plane
draw of spec §4.4, each `set-build-limit` redeploy of the control plane, has no
Service Quotas code, so the slice does not budget it. The platform account's
CodeBuild quota for concurrent `BUILD_GENERAL1_SMALL` builds must hold the
build limit times two in slice mode (the cell and tenant projects) and times
three in a platform run (plus the global hook project); the service default is 1.
Scenarios: `PS-1` (the seeded tenants onboarded at the build limit; the first
deployment creates the cell, whose build time answers spec Q-1),
`placement-race` (twice as many `CreateDeployment` calls as free slots, at
once, on a nearly full fleet), `read-rate` (`ListDeployments`, `GetDeployment`
and `ListCells` at the tier's steady rate while deployments are placed and
tenants updated) and `build-limit-scaling` (the seeded tenants onboarded again
at build limits 5, 20 and 50). Each asserts that a deployment names its tenant
and a cell of the application in a cell account, that no cell goes over
`maxTenants`, that a refused tenant has no deployment, and that the tenant
build's record in the cell account names the tenant and the cell. In a platform run
(`STRESS_MODE=platform`, with the front-door slice) it also runs `PS-5`: for the tier's
churn count of the churn tenants `seed` made, each one's deployment is created, its
route suspended and resumed, and the deployment deleted. Each change is timed from the
call to the first edge answer that shows it (`routable`, `suspended`, `resumed` and
`removed` in the record), and a suspended and a removed tenant are read again after the
edge has settled. The edge's and the registrar's answers are counted under
`edge:<status>[:<reason>[:expected]]` and `registrar:<status>...` in the record's
`requests`, so `collect` weighs only the control plane's own 5xx against its access log.
PS-5 reads the edge and registrar addresses from the front door's manifest
(`stress/README.md`, "Platform mode: manifests") and stops with a message when they are
missing. A platform run also calls the slice's steps `hooks` (registers the
front door's global route hooks, which run `route-hook.sh` at `STRESS_HOOK_COMMIT`),
`register` (the application and the cell accounts), `warm-up` (one tenant that builds the
cell) and, at teardown, `unhook`; PS-1 then gives each onboarded tenant an identity tenant
and users (stress ADR-0017). The driver is
[`test/stress/`](./test/stress/), the scripts
[`scripts/stress/`](./scripts/stress/slice.sh); the manifest and the source zip
stay outside the repository and hold no token or password. `--remove-fixtures`
also deregisters the accounts and the application and destroys both stacks. A
seeded tenant left `CREATE_FAILED` stops every later seed with that status: run
`slice.sh teardown --fixtures`, which deletes it, then seed again.

When the runner has the run dashboard on (`STRESS_METRICS=1`, stress ADR-0022), the driver also
publishes its figures to the `StressRun` metrics through the runner's own `run.sh emit`
([`test/stress/metrics.ts`](./test/stress/metrics.ts)): each tenant's PS-1 ready time, PS-5's times to
routable, suspended and removed, and the builds in flight against the platform's build limit. Nothing
is published otherwise, a failed publish never fails a scenario, and the result record stays the record.

The driver keeps every wave of creates and deletes at the build limit, unless
`STRESS_UNPACED=1`: the workflow then holds the excess in its build-slot wait
(ADR-0049). Concurrent placements and deletes on one cell also meet each other
in DynamoDB. The control plane sends a placement transaction cancelled only by
such races again, and answers a 409 with the retry hint when every attempt
raced
([ADR-0050](./adr/0050-retry-a-transaction-cancelled-only-by-races.md)). The
workflow retries a cancelled terminal write five times (ADR-0049) before it
leaves `CREATE_FAILED` or `DELETE_FAILED`. The driver retries what is left, a
placement with its client token, and the records show them as `409:conflict`
requests with `conflict` refusals and as `CREATE_FAILED:retried` and
`DELETE_FAILED:retried` counts
([stress ADR-0013](../../stress/adr/0013-pace-waves-at-the-build-limit-and-retry-conflicts.md)).

To check that race handling without the whole slice, run
[`scripts/conflict-probe.sh`](./scripts/conflict-probe.sh) after a change to
the placement or hook transactions. It deploys a small control plane from
this checkout (`deploy`), builds one cell (`setup`), then sends one
CreateDeployment per tenant at once onto that cell (`burst`). The burst
fails if any first answer is other than 202 or 409, a 409 lacks the retry
hint, a refused call left a deployment, or an accepted deployment did not
settle to `ACTIVE` or `CREATE_FAILED`. `reset` clears the burst for another
round and `clean` removes the records; the script lists its two stacks for
you to remove by hand. Its header names the environment it reads.

## End-to-end demo

The sample scripts provision a deliberately tiny cell: the cell scripts in
[`scripts/sample-cell/`](./scripts/sample-cell/) read their application's
shared parameter, then publish and clean up the cell's SSM namespace, and the
tenant scripts in [`scripts/sample-tenant/`](./scripts/sample-tenant/) read it
and write one parameter per deployment.
[`scripts/sample-noop/`](./scripts/sample-noop/) is an explicit no-op set for
sides of the model that provision nothing, and
[`scripts/sample-hook/`](./scripts/sample-hook/) holds two global hooks. Host
the scripts in a repo or S3
bucket CodeBuild can reach and deploy with `demoApplicationIds` naming the
application id used below (`demo`), as in Deploy.

Set the API URL, an operator token and the home account id:

```bash
API_URL=$(aws ssm get-parameter --name /control-plane/tenant-api-url --query Parameter.Value --output text)
TOKEN="<a JWT from your vendor IdP>"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
```

Register two global hooks first, so every later step runs them. `audit`
is a `POST` hook on all fifteen events and logs one JSON line per event to
its build log; `name-gate` is a `PRE` hook on tenant creates and updates
and refuses names outside a house rule. Both answer 200 at once. They need
no permission beyond their logs when the source is a GitHub repository
CodeBuild can already read; for an S3 or private source, grant
`<fleet>-global-hook` read on it through `globalHookManagedPolicyArns`
(Deploy). With `audit` on every event, each later step also runs a hook
build, so each takes a minute or two longer:

```bash
curl -s -X PUT "${API_URL}hooks/audit" \
  -H "Authorization: Bearer ${TOKEN}" -H "Content-Type: application/json" \
  -d '{
    "events": ["APPLICATION_CREATE", "APPLICATION_UPDATE", "APPLICATION_DELETE",
               "TENANT_CREATE", "TENANT_UPDATE", "TENANT_DELETE",
               "ACCOUNT_CREATE", "ACCOUNT_UPDATE", "ACCOUNT_DELETE",
               "CELL_CREATE", "CELL_UPDATE", "CELL_DELETE",
               "DEPLOYMENT_CREATE", "DEPLOYMENT_UPDATE", "DEPLOYMENT_DELETE"],
    "phase": "POST",
    "source": { "type": "GITHUB", "location": "https://github.com/YOUR_ORG/YOUR_REPO.git" },
    "script": "samples/control-plane/scripts/sample-hook/audit.sh"
  }'
curl -s -X PUT "${API_URL}hooks/name-gate" \
  -H "Authorization: Bearer ${TOKEN}" -H "Content-Type: application/json" \
  -d '{
    "events": ["TENANT_CREATE", "TENANT_UPDATE"],
    "phase": "PRE",
    "source": { "type": "GITHUB", "location": "https://github.com/YOUR_ORG/YOUR_REPO.git" },
    "script": "samples/control-plane/scripts/sample-hook/name-gate.sh"
  }'
curl -s -H "Authorization: Bearer ${TOKEN}" "${API_URL}hooks"
```

Register the application. Its definition is the only place the source and
scripts are named; `maxTenants: 2` lets two tenants share one cell:

```bash
curl -s -X PUT "${API_URL}applications/demo" \
  -H "Authorization: Bearer ${TOKEN}" -H "Content-Type: application/json" \
  -d '{
    "source": { "type": "GITHUB", "location": "https://github.com/YOUR_ORG/YOUR_REPO.git" },
    "cellScripts": {
      "create": "samples/control-plane/scripts/sample-cell/create.sh",
      "update": "samples/control-plane/scripts/sample-cell/update.sh",
      "delete": "samples/control-plane/scripts/sample-cell/delete.sh"
    },
    "tenantScripts": {
      "create": "samples/control-plane/scripts/sample-tenant/create.sh",
      "update": "samples/control-plane/scripts/sample-tenant/update.sh",
      "delete": "samples/control-plane/scripts/sample-tenant/delete.sh"
    },
    "maxTenants": 2
  }'
```

The 202 leaves the application `CREATING`; repeat the `GetApplication` call
until `status` is `ACTIVE`:

```bash
curl -s -H "Authorization: Bearer ${TOKEN}" "${API_URL}applications/demo"
```

Register this account as vendor-owned, shared fleet capacity. The call
verifies the role pair the stack installed here and answers 400 if the
handshake fails; otherwise it answers 202, and you repeat the `GetAccount`
call until `status` is `ACTIVE`:

```bash
curl -s -X PUT "${API_URL}accounts/${ACCOUNT_ID}" \
  -H "Authorization: Bearer ${TOKEN}" -H "Content-Type: application/json" \
  -d '{ "owner": "VENDOR", "maxCells": 2 }'
curl -s -H "Authorization: Bearer ${TOKEN}" "${API_URL}accounts/${ACCOUNT_ID}"
curl -s -H "Authorization: Bearer ${TOKEN}" "${API_URL}accounts"
```

Create the tenant. The 202 records the customer `CREATING` and provisions
nothing; repeat the `GetTenant` call until `status` is `ACTIVE` before
creating a deployment, which is a 409 until then:

```bash
TENANT_ID=$(curl -s -X POST "${API_URL}tenants" \
  -H "Authorization: Bearer ${TOKEN}" -H "Content-Type: application/json" \
  -d '{ "name": "acme", "description": "demo tenant" }' | jq -r .tenant.tenantId)
echo "${TENANT_ID}"
curl -s -H "Authorization: Bearer ${TOKEN}" "${API_URL}tenants/${TENANT_ID}"
```

Once it is `ACTIVE`, `lastGlobalHooks` on the tenant lists the hooks that
ran for its create, in run order: `name-gate` (`PRE`) and `audit` (`POST`),
each with its revision and the commit it ran. Now try a name the gate
refuses. The create answers 202 as before, and the tenant stays `CREATING`
while the `name-gate` build runs. The `PRE` hook fails, so the tenant ends
`CREATE_FAILED` and its `statusReason` names `name-gate`; it never becomes
`ACTIVE`, and nothing can be placed against it. Repeat the `GetTenant` call
until `status` is `CREATE_FAILED`:

```bash
BAD_ID=$(curl -s -X POST "${API_URL}tenants" \
  -H "Authorization: Bearer ${TOKEN}" -H "Content-Type: application/json" \
  -d '{ "name": "acme; drop" }' | jq -r .tenant.tenantId)
curl -s -H "Authorization: Bearer ${TOKEN}" "${API_URL}tenants/${BAD_ID}" | jq '.tenant | {status, statusReason}'
```

Then delete the failed record. The delete answers 202 and runs `audit` on
`TENANT_DELETE`; repeat the `GetTenant` call until it answers 404:

```bash
curl -s -X DELETE -H "Authorization: Bearer ${TOKEN}" "${API_URL}tenants/${BAD_ID}"
curl -s -H "Authorization: Bearer ${TOKEN}" "${API_URL}tenants/${BAD_ID}"
```

Create the tenant's deployment of `demo`. The 202 response carries no
resource definition; placement picks or creates a cell of `demo` in a
vendor-owned account that admits it and returns its `cellId`. Adding
`"accountId": "<ACCOUNT_B_ID>"` places it into a customer's account instead
(registered as tenant-owned after the customer deployed the role pair there;
see "Adding an account"), and a `"clientToken"` makes a retry return the same
deployment:

```bash
CELL_ID=$(curl -s -X POST "${API_URL}tenants/${TENANT_ID}/deployments" \
  -H "Authorization: Bearer ${TOKEN}" -H "Content-Type: application/json" \
  -d '{
    "applicationId": "demo",
    "adminEmail": "success+acme-admin@simulator.amazonses.com",
    "clientToken": "acme-demo-1"
  }' | jq -r .deployment.cellId)
echo "${CELL_ID}"
```

Poll the deployment until `status` is `ACTIVE`, or `CREATE_FAILED`, in which
case `statusReason` and `lastBuildId` say why. A new cell runs four builds,
one after another (the cell script, `audit`, the tenant script, `audit`), so
expect several minutes:

```bash
curl -s -H "Authorization: Bearer ${TOKEN}" "${API_URL}tenants/${TENANT_ID}/deployments/demo"
```

Inspect the result: the tenant's deployment count, its deployments, the
implicitly created cell with its application, account and stamped
definition, the fleet, and the counters on the account and the application.
On the cell and the deployment, `lastGlobalHooks` shows that `audit` ran
after the cell script and after the tenant script:

```bash
curl -s -H "Authorization: Bearer ${TOKEN}" "${API_URL}tenants/${TENANT_ID}"
curl -s -H "Authorization: Bearer ${TOKEN}" "${API_URL}deployments?tenantId=${TENANT_ID}"
curl -s -H "Authorization: Bearer ${TOKEN}" "${API_URL}cells/${CELL_ID}"
curl -s -H "Authorization: Bearer ${TOKEN}" "${API_URL}cells?applicationId=demo"
curl -s -H "Authorization: Bearer ${TOKEN}" "${API_URL}accounts/${ACCOUNT_ID}"
curl -s -H "Authorization: Bearer ${TOKEN}" "${API_URL}applications/demo"
```

The provisioned deployments are SSM parameters in the cell's account:

```bash
aws ssm get-parameters-by-path --path "/application-plane/cells/${CELL_ID}"
aws ssm get-parameter --name "/application-plane/tenants/${TENANT_ID}/demo"
```

Re-apply the deployment. The 202 runs the tenant update script; repeat the
`GetDeployment` call until the status is back at `ACTIVE`:

```bash
curl -s -X PUT -H "Authorization: Bearer ${TOKEN}" "${API_URL}tenants/${TENANT_ID}/deployments/demo"
curl -s -H "Authorization: Bearer ${TOKEN}" "${API_URL}tenants/${TENANT_ID}/deployments/demo"
```

Re-apply the shared cell deployment. The 202 runs the cell update script;
repeat the `GetCell` call until the status is back at `ACTIVE`:

```bash
curl -s -X PUT -H "Authorization: Bearer ${TOKEN}" "${API_URL}cells/${CELL_ID}"
curl -s -H "Authorization: Bearer ${TOKEN}" "${API_URL}cells/${CELL_ID}"
```

Delete in reverse order. First the deployment: the 202 runs the tenant
delete script and frees the cell slot and the tenant's count; poll until
`GetDeployment` answers 404:

```bash
curl -s -X DELETE -H "Authorization: Bearer ${TOKEN}" "${API_URL}tenants/${TENANT_ID}/deployments/demo"
curl -s -H "Authorization: Bearer ${TOKEN}" "${API_URL}tenants/${TENANT_ID}/deployments/demo"
```

Then the now-empty cell, which persists until it is deleted (409 while
occupied). The 202 runs the cell delete script and frees the account's cell
slot and the application's count; poll until `GetCell` answers 404:

```bash
curl -s -X DELETE -H "Authorization: Bearer ${TOKEN}" "${API_URL}cells/${CELL_ID}"
curl -s -H "Authorization: Bearer ${TOKEN}" "${API_URL}cells/${CELL_ID}"
```

Finally the tenant, the account and the application. Each delete is a 202
that is a 409 while the record still has deployments or cells; poll each
until its `Get` answers 404:

```bash
curl -s -X DELETE -H "Authorization: Bearer ${TOKEN}" "${API_URL}tenants/${TENANT_ID}"
curl -s -X DELETE -H "Authorization: Bearer ${TOKEN}" "${API_URL}accounts/${ACCOUNT_ID}"
curl -s -X DELETE -H "Authorization: Bearer ${TOKEN}" "${API_URL}applications/demo"
curl -s -H "Authorization: Bearer ${TOKEN}" "${API_URL}tenants/${TENANT_ID}"
curl -s -H "Authorization: Bearer ${TOKEN}" "${API_URL}accounts/${ACCOUNT_ID}"
curl -s -H "Authorization: Bearer ${TOKEN}" "${API_URL}applications/demo"
```

Last, remove the two global hooks. Each delete answers 200 at once and
changes only operations accepted after it:

```bash
curl -s -X DELETE -H "Authorization: Bearer ${TOKEN}" "${API_URL}hooks/name-gate"
curl -s -X DELETE -H "Authorization: Bearer ${TOKEN}" "${API_URL}hooks/audit"
curl -s -H "Authorization: Bearer ${TOKEN}" "${API_URL}hooks"
```

## API

| Operation | HTTP | Returns |
|---|---|---|
| PutApplication | `PUT /applications/{applicationId}` | 202 — register or replace the definition (`source`, `cellScripts`, `tenantScripts`, `maxTenants`, `hooks`), `placementStrategy` and the declarations `parameters` and `cellParameters`; an absent list keeps the current one, `[]` clears it; a create (or a put of a `CREATE_FAILED` application) answers `CREATING`, a replace `UPDATING` with the new values in `pending`, live once the `APPLICATION_*` pre hooks pass; 400 on an invalid definition, hook or declaration, an application hook on a tenant or account event, or a source or script path outside its charset; 409 while it is in flight, `DELETING` or `DELETE_FAILED`, or when a kept declaration list changed during the call (retry); existing cells keep their stamp |
| GetApplication | `GET /applications/{applicationId}` | 200 — the polling endpoint: the definition (`hooks` included), `placementStrategy`, `parameters`, `cellParameters`, `cellCount`, `status`, `statusReason`, `lastGlobalHooks`, `operationId`, and `pending` while a replace is staged |
| ListApplications | `GET /applications` | 200 — paginated: `maxTenants`, `placementStrategy`, `cellCount` and `status` per application |
| DeleteApplication | `DELETE /applications/{applicationId}` | 202 — empty applications only (409 while it has cells or is in flight); `DELETING` until the workflow has run the `APPLICATION_DELETE` hooks and deleted the record, then 404 |
| PutHook | `PUT /hooks/{hookId}` | 200 — register or replace a global hook (`events`, `phase`, `source`, `script`, `timeoutMinutes`); a replace increments `revision`; 400 on an invalid definition; 409 for a sixth hook (delete one first), a race with a create or delete of the same hook (retry), or a create transaction that met concurrent writes on every attempt (retry, [ADR-0050](./adr/0050-retry-a-transaction-cancelled-only-by-races.md)); applies to operations accepted afterwards |
| GetHook | `GET /hooks/{hookId}` | 200 — the definition, `revision`, timestamps |
| ListHooks | `GET /hooks` | 200 — paginated, in `hookId` order, the order global hooks run in |
| DeleteHook | `DELETE /hooks/{hookId}` | 200 — deletes the hook and frees its slot; 409 (retry) when the transaction met concurrent writes on every attempt; executions already accepted keep the hooks they started with |
| CreateTenant | `POST /tenants` | 202 — a customer record (`name`, `description`), `CREATING` until the `TENANT_CREATE` hooks pass; nothing provisioned |
| GetTenant | `GET /tenants/{tenantId}` | 200 — the polling endpoint: `name`, `description`, `deploymentCount`, `status`, `statusReason`, `lastGlobalHooks`, `operationId`, and `pending` while an update is staged |
| UpdateTenant | `PUT /tenants/{tenantId}` | 202 — metadata only, no build: `name` and `description` staged in `pending` (`UPDATING`), live once the `TENANT_UPDATE` pre hooks pass; 409 while it is in flight, `CREATE_FAILED`, `DELETING` or `DELETE_FAILED` |
| DeleteTenant | `DELETE /tenants/{tenantId}` | 202 — empty tenants only (409 while it has deployments or is in flight); `DELETING` until the `TENANT_DELETE` hooks have run and the record is deleted, then 404 |
| ListTenants | `GET /tenants` | 200 — paginated, with each tenant's `status` |
| CreateDeployment | `POST /tenants/{tenantId}/deployments` | 202 — placement into a cell of `applicationId` + tenant create build (cell create build first if a new cell is needed); optional `parameters` (400 on an undeclared name, a bad value or a missing required one, before placement); optional `accountId` pins the account (400 if it does not admit the application); optional `clientToken`; 409 when the tenant already has a deployment of the application, or (retry) when the placement transaction met concurrent writes on every attempt; 409 `InsufficientCapacityError` when no eligible account has room |
| GetDeployment | `GET /tenants/{tenantId}/deployments/{applicationId}` | 200 — the polling endpoint: status, `cellId`, the account, the effective definition (from the cell, its hooks included), `lastGlobalHooks` and the stored `parameters` (no defaults) |
| UpdateDeployment | `PUT /tenants/{tenantId}/deployments/{applicationId}` | 202 — optional body `{parameters?, removeParameters?}` merged into the stored values, then runs the tenant update script; 400 on a validation failure, nothing written; 409 when the deployment or its cell is not in a state to re-apply, or the stored values changed during the call (retry) |
| DeleteDeployment | `DELETE /tenants/{tenantId}/deployments/{applicationId}` | 202 — runs the tenant delete script with the stored values (never validated), frees the slot and the tenant's count |
| ListDeployments | `GET /deployments[?tenantId=\|?cellId=\|?applicationId=]` | 200 — paginated, at most one filter (400 for two) |
| ListCells | `GET /cells[?accountId=\|?applicationId=]` | 200 — fleet topology: `applicationId`, `accountId`, status, `tenantCount`/`maxTenants`; at most one filter (400 for two) |
| GetCell | `GET /cells/{cellId}` | 200 — full record including the application, the account, the stamped definition (its hooks included), `lastGlobalHooks` and the stored cell `parameters` (no defaults; empty for a new cell) |
| UpdateCell | `PUT /cells/{cellId}` | 202 — optional body `{parameters?, removeParameters?}` merged into the cell's stored values (removing one returns the cell to the default), then runs the cell update script; 400 on a validation failure, nothing written |
| DeleteCell | `DELETE /cells/{cellId}` | 202 — empty cells only (409 while occupied); frees the account's cell slot and the application's count |
| PutAccount | `PUT /accounts/{accountId}` | 202 — register or replace `maxCells`, `applicationIds` (absent: shared; at most 100), `externalId` (required for `TENANT`); `owner` is set on first write and immutable (409 on change); 404 for an unregistered application id; verifies the role pair first (400 if not assumable); a create (or a put of a `CREATE_FAILED` account) answers `CREATING`; a replace writes `externalId` at once and stages `maxCells` and `applicationIds` in `pending` (`UPDATING`) until the `ACCOUNT_UPDATE` pre hooks pass; on an `UPDATING` account a put with the values in flight writes only the new `externalId` and runs no hook (409 with other values); 409 while `CREATING`, `DELETING` or `DELETE_FAILED` |
| GetAccount | `GET /accounts/{accountId}` | 200 — the polling endpoint: `owner`, `applicationIds`, `cellCount`/`maxCells`, whether an external id is set, `status`, `statusReason`, `lastGlobalHooks`, `operationId`, and `pending` while a replace is staged |
| ListAccounts | `GET /accounts` | 200 — the capacity view above `ListCells`, with each account's `status` |
| DeleteAccount | `DELETE /accounts/{accountId}` | 202 — empty accounts only (409 while it holds cells or is in flight); `DELETING` until the `ACCOUNT_DELETE` hooks have run and the record is deleted, then 404 |

Twenty-six operations, twelve of them `GET` reads and twelve answering 202
with a record to poll; there is deliberately no
`POST /cells` — cells are created implicitly by placement — no implicit
account registration, and no operation that runs a hook on demand. A
list filter with an unknown id returns an empty page, not a 404.
`CreateDeployment` accepts an optional `clientToken` for retry safety:
resending the same token returns the originally created deployment instead of
a 409 (reuse with different parameters, another application or other
parameter values included, is rejected with a 409). A 409 whose message
says "retry the request" can succeed on a retry; any other 409 needs an
operator act first, such as a delete or more capacity. The API contract is the Smithy model in
[`model/`](./model/) — the OpenAPI spec and TypeScript server SDK are
generated from it (`smithy build`).

## Security notes

- The **account role pair** in each account is the provisioning blast radius
  — it bounds what lifecycle scripts may do there, and its asymmetry is the
  boundary: the cell role writes its own cell's
  `/application-plane/cells/<cellId>/*`; the tenant role reads that
  namespace but can only write its own deployment's
  `/application-plane/tenants/<tenantId>/<applicationId>/*`. Both paths are
  named by the session's tags (ADR-0051), so one pair in an account holding
  several cells still keeps each cell's and each deployment's parameters
  apart, for defects and scripts that stay in their session (a script that
  reaches the build role's credentials can assume the pair in any
  registered account with any cell's or tenant's tags, T29, M35). The
  sample scopes both to the demo SSM namespaces; the account owner widens
  them deliberately for real provisioning (this is THE hardening point).
  The CodeBuild roles themselves hold nothing but `sts:AssumeRole` and
  `sts:TagSession` (with the build's tag keys only) on those two role
  names, so the owner's trust policy — not a vendor-side list — decides
  which accounts the fleet can reach (ADR-025). One pair serves
  every application an account admits, so the scripts of one application can
  read another's shared namespaces in that account; they are trusted vendor
  code.
- The pair's trust policy names the control plane's build roles and API role
  by ARN; that pin is what keeps every other AWS account out. On top of it a
  tenant-owned account must carry an **external id** on every `AssumeRole`
  (`PutAccount` refuses one without it, ADR-029, and refuses a pair that
  admits the call without it, ADR-030): the standard guard for a
  role handed to a third party, so registering a customer's account needs a
  value only that customer handed out (T22, M19). The external id gates
  registration only; it is never returned by the API or logged by the
  sample, but it is readable by anyone who can read the build's environment
  overrides (T28). Rotate it by redeploying the pair and re-running
  `PutAccount`.
- Every `AssumeRole` into an account uses the operator's id as the session
  name, so the account owner's CloudTrail attributes each provisioning call
  to the operator who caused it (M23). Role chaining caps a script's
  credentials at one hour, which is also the build task budget.
- **Hooks run on the vendor's side of the boundary.** Hook builds run in
  the control plane account under `<fleet>-global-hook` or
  `<fleet>-app-hook`. No pair trusts either role, neither may assume one,
  and a hook build never receives the external id or the pair's role ARNs,
  so a downstream system that admits only a hook role admits only the
  vendor. Each hook role trusts CodeBuild only on its own project, as each
  build role does; only the workflow role may start a hook build, with no
  `iam:PassRole` on either hook role; only the API role may start the
  workflow. One standalone deny on both build roles, both hook roles and the
  home pair refuses passing the stack's roles, writing their policies,
  starting or changing the projects or the workflow, changing or invoking
  the API function, writing the REST API and writing the table (T41, M30).
  It does not cover an attached `sts:AssumeRole` on another role in the
  account, CloudFormation writes, IAM role creation (`iam:CreateRole` with
  a policy write and `iam:PassRole` on the new role, which mints a role the
  deny does not name), admin writes on the vendor IdP or writes to a script
  or hook source; grant none of those to a hook role.
- Private source repos need a CodeConnections/credentials setup on the
  CodeBuild projects, hook projects included; the sample assumes a public
  repo or an S3 source.
- The Lambda Authorizer result is cached for an explicit 60 seconds (not the
  implicit 300s default): the cached policy covers the whole stage per token,
  so the TTL bounds how long a revoked or expired token keeps access — a
  deliberate trade of cache hit rate for a tighter revocation window.
- The API stage is throttled (20 rps rate / 40 burst): operations that start
  CodeBuild builds make a leaked token a cost-amplification vector, so the
  sample caps request rates explicitly.
- The table is `RemovalPolicy.DESTROY` for easy cleanup — a real control
  plane retains its tenant registry.

## Production hardening checklist

The sample authenticates every operation and has two grants: an operator
is full admin, and an optional reader can call the `GET` operations only
(see the identity model in [`architecture.md`](./architecture.md), ADR-015
in [`adr/0015-authentication-only-gating.md`](./adr/0015-authentication-only-gating.md)
and ADR-042 in
[`adr/0042-a-read-only-role-beside-the-operator.md`](./adr/0042-a-read-only-role-beside-the-operator.md)).
That makes the issuer
configuration and the API edge the two controls a deployer must get right.
These items are operational — IdP-side, repository-side, and edge — and map
to threats T1 (stolen
operator token), T2 (issuer misconfiguration), T5 (poisoned provisioning
source), T20 (over-broad issuer population), T34 (operator-registered
code), and the cross-account items
T22, T23, T26, T27, and mitigations M9, M10, M11, M19, M20 in
[`threat-model.md`](./threat-model.md).

- **Watch `PutApplication` and `PutHook` (T34).** An application's
  definition names the code every one of its cells will run, in every
  account that admits it; a global hook names code that runs on every
  matching event of every application. Alert on both operations (API
  Gateway access logs carry the operator principal and the path), treat a
  definition or hook change as a release with the same review as a
  deployment, and require a full commit SHA in each `sourceVersion` so a
  changed branch cannot change what builds.
- **Put gates and registrars in global hooks (T43).** A stamped
  application hook that always fails can only be removed by deleting the
  cell's deployments and then the cell; a global hook is replaced with
  `PutHook`. A failing global pre hook stops every create and update, so
  alert on a rise in `*_FAILED`. One on `TENANT_CREATE` or `ACCOUNT_CREATE`
  stops every sign-up or account registration the same way (T45).
- **Treat hooks on tenant and account events as holding customer data
  (T46).** They receive every tenant's id and name and every account's id,
  owner and admitted applications, never an external id.

### Identity (M9)

- [ ] Use a **dedicated control-plane issuer**. It must issue tokens
      exclusively to vendor operators and, when `readerRoles` is set, to the
      reader systems you name — verify that no other application reuses its
      clients, its audience value, or a client listed in
      `vendorIdpClientIds` (T37). If a listed client also calls another
      API on the issuer, set `vendorIdpRequiredScope`.
- [ ] Give readers a **namespaced role value** (`control-plane:reader`) and
      their own app client. A stolen reader token changes nothing but reads
      the whole fleet: tenant names, account ids, application sources and
      parameter values (T36).
- [ ] Verify at deployment time that `vendorIdpIssuerUrl` and
      `vendorIdpAudience` point at that dedicated issuer, not a general
      workforce or customer issuer. This is the T2 failure mode: pointing
      the authorizer at a broader issuer grants every member of that
      population full admin over the tenant fleet.
- [ ] Configure **short-lived access tokens** on the issuer. Token lifetime
      plus the 60-second authorizer cache bounds how long a stolen token
      keeps access.
- [ ] Require **MFA for all operators** on the issuer.
- [ ] Keep each **machine client secret** in a secrets store, rotate it,
      and give the client the reader role unless it must operate. A
      secret mints tokens until it is rotated or the client deleted, with
      no second factor (T38).
- [ ] **Periodically review the issuer's client registrations** — every
      registered client is an operator-grade credential; remove clients
      that are no longer needed, and remove their ids from
      `vendorIdpClientIds`.

### Supply-chain hardening (M10)

Each application's definition names a git source that CodeBuild fetches
fresh on every lifecycle build of that application and executes under the
fleet roles — a poisoned commit is arbitrary code execution across the
application's cells (threat T5, the highest-consequence open item).

- [ ] **Pin every application's source to a full 40-character commit SHA**
      via `source.sourceVersion` in `PutApplication`. `PutApplication` logs
      a warning when the ref is absent or mutable (branch or tag); a commit
      SHA is the only immutable git ref.
- [ ] Enable **branch protection with mandatory review** on the provisioning
      repository — no direct pushes to the ref the fleet builds from.
- [ ] Require **commit/tag signing** on the provisioning repository and
      verify signatures in your release process before updating the pinned
      SHA.
- [ ] Use **read-only, narrowly scoped deploy credentials** for CodeBuild's
      source access (CodeConnections / deploy key limited to the one
      repository) — the build must never hold credentials that can push.
- [ ] Treat a `PutApplication` that replaces a definition (including the
      pinned SHA) as a **deployment**: review, roll out, and be ready to roll
      back like any other release artifact.

### Edge protection (M11)

- [ ] Attach an **AWS WAF web ACL** to the REST API stage, with rate-based
      rules and the IP reputation managed rule group.
- [ ] Add **per-method throttling via usage plans**, sized to real operator
      traffic. The sample's stage-wide 20 rps / 40 burst limit is a
      starting point; operator traffic on a control plane is low-volume,
      so tighter per-method limits on the build-starting operations
      (`POST /tenants/{tenantId}/deployments`, the `PUT`/`DELETE` operations
      on deployments and cells) further cap the cost amplification a leaked
      token can cause.
- [ ] **Review every policy in `tenantBuildManagedPolicyArns`.** The tenant
      provisioning role runs every tenant script in its account, so an
      attached policy widens all of them. Attach only a least-privilege
      policy the producing plane publishes, never a hand-written wildcard
      (T21, M18, ADR-022).
- [ ] **Review every policy in `cellBuildManagedPolicyArns`.** The cell
      provisioning role runs every cell script in its account, and the
      control plane's API role can assume it too. Never attach a policy that
      reaches an administrator role, the default CDK bootstrap or a CDK
      lookup role (`ReadOnlyAccess`). On the
      control plane stack, attach only policies scoped to the cell's own
      resources; a policy that assumes CDK bootstrap roles belongs only in
      an account that holds nothing but cells (T21, M18, ADR-0047).
- [ ] **Size `concurrentBuildLimit` to the onboarding you expect**, not to
      the largest you can imagine. It is the cost cap of T16; keep it at 5
      or close to it outside an onboarding wave (M17, ADR-0046).
- [ ] **Review every policy in `globalHookManagedPolicyArns` and
      `appHookManagedPolicyArns` the same way (T41, M30).** Every hook of a
      scope holds what any hook of that scope needs, in the vendor's most
      sensitive account. Grant no hook role `sts:AssumeRole` on another
      role, CloudFormation writes, IAM role creation, admin writes on the
      vendor IdP or write access to any script or hook source.
- [ ] **Give the skipped-hook alarm an action (T42, M31).** A delete hook
      skipped after its retries can leave a route, a meter or an inventory
      entry behind for a record that is gone; the sample's alarm has no
      action.
- [ ] Optionally, add an **API Gateway resource policy** restricting source
      IPs to vendor operator networks, so a stolen token alone is not
      sufficient to reach the API.

### Accounts (M19, M20, M35)

- [ ] **Hand each tenant-owned account's external id to the operator out of
      band** (the pair and `PutAccount` both require it, T22), and treat the
      Step Functions history and CodeBuild build details as holding it (T28).
- [ ] For a fleet that never leaves the vendor's organisation, add an
      **`aws:ResourceOrgID` condition** to the build roles' and API role's
      `sts:AssumeRole` statements so the role-name wildcard cannot reach an
      account outside the organisation (T23).
- [ ] **Any operator may target any registered account** (T27): the sample
      has one fully privileged operator population, and a tenant-owned
      account is not bound to the tenant it belongs to. `applicationIds`
      narrows which applications may land in an account, not which tenants.
      Before a broader population connects, add finer operator roles with
      account scoping (spec §11) so a deployment of customer A's tenant
      cannot be placed into customer B's account.
- [ ] **Scope your own pair policies by the session tags** when an account
      holds more than one cell (T21, ADR-0051). A script's session carries
      `CellId` (and on a tenant build `TenantId` and `ApplicationId`), and
      every role it chains into inherits them. Name the cell's resources from
      the tag, as the sample's own SSM grants do
      (`arn:<PARTITION>:ssm:<REGION>:<ACCOUNT_ID>:parameter/application-plane/cells/${aws:PrincipalTag/CellId}/*`),
      or, where the service supports it, allow an action only when
      `aws:ResourceTag/CellId` equals `${aws:PrincipalTag/CellId}` and require
      `aws:RequestTag/CellId` to equal it on create. Check the
      [Service Authorization Reference](https://docs.aws.amazon.com/service-authorization/latest/reference/reference_policies_actions-resources-contextkeys.html)
      for which condition keys each action supports; an action that supports
      neither a tag key nor a name you control cannot be scoped per cell.
      A policy that lets the pair role chain with `sts:TagSession` may also
      require a tagged caller (`"Null": { "aws:PrincipalTag/CellId":
      "false" }`), so an untagged API role session cannot pass a `CellId`
      of its choosing. The shipped examples (above and the stress
      `cell-build-policy`) omit it: the API role's probe session carries a
      deny-all session policy, and T30 already treats code running as the
      API role as full reach.
- [ ] **Know what the tags do not cover.** A `cdk deploy` (or any
      CloudFormation stack) creates resources as the stack's execution role,
      which acts without the build's tags, so a per-cell policy on the cell
      role does not reach them. Where stack-created resources must be kept
      apart per cell, give each cell its own execution role or register the
      account with `maxCells: 1` (ADR-0051, Options 2 and 3). The tags
      also hold only for defects and scripts that stay in their session. A
      script that reaches the build role's credentials can assume the pair
      in any registered account with any cell's or tenant's tags, and
      `maxCells: 1` does not change that; the sample accepts it as the
      CodeBuild trust boundary (T29, M35).
- [ ] If an owner removes the pair while cells exist there, builds in that
      account fail into `*_FAILED` and the records cannot be cleaned up
      through the API until the pair is restored (T26, accepted by design).
      Agree the revocation procedure with the customer: restore the pair for
      cleanup, or accept manual record repair.
- [ ] **Choose a fleet name the vendor owns** (`fleetName`, not the default
      `control-plane`) for any fleet that registers accounts outside the
      vendor's own: the role names and the pair stack's name are
      physical, and a name already taken in a customer's account fails the
      install or, worse, names someone else's pair (T31; the handshake
      refuses a pair that trusts another control plane).
- [ ] **Tell customers that removing the pair is their act.** `DeleteAccount`
      deregisters the account on the vendor's side only; the trust the pair
      grants stays until the owner destroys the pair stack, including after
      the control plane itself is gone (T32).
- [ ] **Offer customers the synthesized template**, not only the CDK app:
      installing the pair runs vendor code with administrative rights in the
      customer's account (T33). `npx cdk synth --context cellAccount='{...}'`
      produces a two-role template a customer can review and deploy directly.

## Known issues

- **The API access log group can reappear after teardown.** API Gateway
  writes the stage's access logs asynchronously, so a write can land just
  after CloudFormation has deleted the log group during `cdk destroy`, and
  that late write recreates the group — left behind with no retention. The
  `tenant-identity` sample hit the same race and solved it with a log drain
  whose writers are what invoke the functions (its ADR-0024); this sample
  does not drain its log groups. After a teardown, look for a log group named
  `control-plane-dev-ApiAccessLogs...` (the CDK-generated name of
  `ApiAccessLogs` in `src/tenant/tenant.cdk.ts`) and delete it.
- **The integration test's harness leaves default Lambda log groups.** The
  sample's own functions write to explicit log groups the stack owns, so a
  teardown removes them. The test-only functions do not: the setup stack's
  CDK custom resources (bucket deployment, auto-delete), its operator-minting
  and SSM-probe functions, and integ-runner's assertion provider let Lambda
  create default `/aws/lambda/...` groups on first invoke, which
  `cdk destroy` does not know about. Their names carry the run's fleet name
  (`cp-integ-<run id>`); [integration-test.md](./integration-test.md),
  After an interruption, lists them. Delete them after a run; they hold test
  output only.
- **The stress slice leaves log groups and API Gateway CloudWatch roles.**
  `<STRESS_PREFIX>-cp-setup` gives its operator-minting function and its
  bucket deployment log groups the stack owns, but the CDK's auto-delete
  provider for the source bucket creates `/aws/lambda/<STRESS_PREFIX>-cp-setup-CustomS3AutoDeleteObjects...`
  on first invoke, and a late write can recreate an owned group after the
  destroy. `slice.sh teardown --fixtures` lists every log group named after
  the two stacks and does not count them; delete them after the run, they
  hold test output only. The API access log group above can reappear the
  same way. Each `<STRESS_PREFIX>-control-plane` also leaves its REST API's
  CloudWatch role (`<STRESS_PREFIX>-control-plane-ApiCloudWatchRole...`,
  shortened by CloudFormation for a long prefix), which the CDK retains on
  destroy because the account's API Gateway setting may still point at it.
  `teardown --fixtures` reads its name from the stack before the destroy,
  keeps it in `$STRESS_HOME/<STRESS_PREFIX>/cloudwatch-roles` across runs,
  then lists it and does not count it. Delete one only when the account
  setting names another role.
- **A workflow's terminal write cancelled by a transaction conflict on
  every try fails the record.** A terminal `TransactWriteItems` cancelled
  with `TransactionConflict` and no failed condition is retried five times
  (ADR-0049). When every try is cancelled, it leaves the record
  `CREATE_FAILED` or `DELETE_FAILED` although its build succeeded. A new
  create after a delete, or another delete, clears it (stress ADR-0013).
  The API's own transactions send a race-only cancellation again and then
  answer a retryable 409
  ([ADR-0050](./adr/0050-retry-a-transaction-cancelled-only-by-races.md)).
- **A compensation that races on every attempt leaves a new cell stuck in
  `CREATING`.** When CreateDeployment creates a cell and the workflow then
  fails to start, the API marks the new cell and its deployment
  `CREATE_FAILED` in one transaction. That transaction is sent again when it
  is cancelled only by races, at most four times (ADR-0050). If all four
  race, the API still answers the start failure, but the cell and the
  deployment stay `CREATING` with no execution to move them, and
  `DeleteDeployment` and `DeleteCell` refuse an in-flight record with a 409.
  Recovering them takes a manual edit of the two items in the table (set
  `status` to `CREATE_FAILED`). The API logs `cancelled only by races ...
  attempts spent` for it.
- **A sustained burst onto one cell can still answer 409.** A placement
  keeps its candidate cell across its four attempts and answers a 409 with
  the retry hint once every attempt raced, rather than moving to another
  cell. A client that sends many creates for one application at once must
  retry those 409s with the same `clientToken`, as the stress driver does.
  Each raced attempt logs one `cancelled only by races` line, which shows
  how close a workload comes to that point.
- **The functions run on Node.js 24, not the newest Lambda runtime.**
  aws-cdk-lib 2.280 knows `nodejs26.x`, so cdk-nag's AwsSolutions-L1 flags
  the `nodejs24.x` functions; each of the two functions acknowledges it.
  Node.js 24 is the tested baseline, supported to 2028-04-30. The move to
  `nodejs26.x` is its own change, with an integration run.
