<!--
Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
SPDX-License-Identifier: MIT-0
-->
# Script Conventions

Conventions for the scripts of this sample: `demo.sh` (one walk through the
primary flow), `integ.sh` (the driver of the integration test) and the
TypeScript run it starts (`test/integ/run.ts`). The threat model cites this file
for entry M-8 (a client secret never leaks into a log, an environment value or
the terminal) and the plan cites it for the first script. What these scripts
print lands in the operator's terminal and in any job log that captures it. A
script on this path handles user access tokens, hop-1 and hop-2 tokens, agent
tokens, client secrets and SigV4 credentials, so the rule that governs all the
others is that **none of those values ever reaches output, a file that is not
mode 0600, a command line or a log group**.

## What the scripts promise

- **No token or secret on a command line.** A command line is visible to every
  process of the host. The TypeScript run calls the AWS CLI and `curl` with
  argument arrays (no shell), and hands credentials, tokens and request bodies
  to `curl` on standard input through its config (`--config -`). The shell
  scripts do the same (`--config -` and a here-string).
- **No token or secret in output.** Print the HTTP status, the step, the tenant
  id, a claim name, a count and a short, token-free excerpt of an error. Good,
  the status and the claim names:

  ```bash
  echo "step 5: HTTP ${status}, claims ${names}"
  ```

  Bad, the token is now in the terminal and in any captured log:

  ```bash
  echo "token: ${ACCESS_TOKEN}"
  ```

  The TypeScript run keeps the same rule in code: evidence strings go through
  `brief`, which replaces anything shaped like a JWT, and a test holds it.
- **No `set -x`.** Trace mode prints every expanded command line, including
  bearer tokens. Use `set -euo pipefail` (or `set -uo pipefail` where a failed
  command must not stop the cleanup) only.
- **AWS CLI output counts as output.** Filter it with `--query` and
  `--output text` into a variable, or send it to `/dev/null` when only the exit
  status matters. `aws sts assume-role`, `aws secretsmanager get-secret-value`
  and `aws configure export-credentials` print secrets: their output goes to a
  variable, never to the terminal.
- **Secrets live in Secrets Manager and in memory.** A client secret is read
  from its secret when a step needs it and kept in the process for the run. It
  is never written to a file, an environment variable of a child process, a
  CloudFormation output or a log group. The run keeps every token and secret it
  held in memory and, in step 18, searches every log group of the stacks for
  each of them; any hit fails the run.
- **No PII.** Users have `@simulator.amazonses.com` addresses and invented
  tenant names. Tenant ids are fixed, valid ULIDs of the demo (`DEMO_TENANT_IDS`
  in `src/demo-stack.ts`); no real name, address or id appears anywhere.
- **No account id in a file.** The account is read from the caller's identity
  when the script starts. `integ.sh` takes the account it may deploy to from
  `INTEG_EXPECTED_ACCOUNT`, compares it with the caller's account, and stops on
  a difference. It prints "account check passed", not the number.

## Temp files

- Create temp files with `mktemp`, never a fixed name in `/tmp`, and remove each
  one from the `EXIT` trap, also on the failure path.
- The run's own directory is `.integ/<run id>`, created mode 0700 and ignored by
  git. It holds the stack outputs (no secret: ADR-0009 allows one parameter and
  the outputs hold ids and URLs), the handles, the demo users' passwords
  (`users.json`, mode 0600), the step table and the logs of the run. The
  passwords are random, belong to the two demo tenants and stop working when the
  tenants are deleted at the end of the run.

## Failure behaviour and cleanup

- Each script starts with a `: "${VAR:?...}"` guard for every input it needs
  (`AWS_REGION`, the account, and the tools it calls), so a missing input fails
  at once with a message that names it.
- **Cleanup runs on every exit.** `demo.sh` and `integ.sh` register an `EXIT`
  trap that destroys the stacks they deployed, deletes the tenants and scopes
  they created, and removes their temp files, whichever step failed.
  `integ.sh` then lists every leftover by name and exits non-zero when there is
  one. `integ.sh cleanup [run id]` runs the same teardown after an interruption.
- **Log groups go with their stacks.** Every log group the run writes to is
  owned by a stack, so the destroy removes it; the scripts delete no log group
  themselves. The one exception is the log group the Runtime platform creates
  for each Runtime outside any stack: the leftover check names each one as a
  known item, and an operator removes it until the construct owns that group.
- **Only what a run created is removed.** The stacks are named `LteInteg*` and
  tagged `owner=layered-token-exchange` and `run-id`; the demo tenants have the
  fixed ids above; the producer is destroyed only when the run deployed it and
  tagged it. An untagged `tenant-identity` deployment is consumed as it is and
  never changed beyond what the demo stack adds (the managed login domain) and
  removes. The script checks that the pool is as it was found.
- **A deny check needs a control.** Every check that expects a refusal first
  makes the same call honestly, and counts the refusal only when that control
  passed in the same step (`Recorder.deny`). A refusal with no passing control is
  a failed check, because it may only show that the set-up was broken.
- **Assertions do not exit.** Each records PASS, FAIL or SKIP for its step and
  the run goes on; the step table (step, verdict, check, evidence) is printed at
  the end, also after a failure. A SKIP names why the check was not run. The
  exit status is non-zero when any check failed. Only set-up that later steps
  cannot do without stops the run.
- **Deploys and destroys go through the driver.** Every deploy or destroy of
  the integration test passes the account and Region guard of `integ.sh`. A
  `cdk deploy` or `cdk destroy` with an explicit stack list passes
  `--exclusively`, so a stack outside the list is never touched.
- **The test publishes nothing.** The integration stacks write no Parameter
  Store parameter (ADR-0009); the demo stack writes exactly one,
  `/application-plane/shared/token-exchange/layered`, and the leftover check
  looks for it after the run.

## Published parameters and who owns them

| Parameter | Owner | Scripts |
|---|---|---|
| `/application-plane/shared/token-exchange/layered`: one JSON document (`version`, `agentGatewayUrl`, `toolGatewayUrl`, `audience`, `toolScopes`, `agentIngressClientId`, `toolIngressClientId`, `auditLogGroupNames`) | the demo stack | `demo.sh` reads it with `jq`; `integ.sh` checks that none is left |
| `/application-plane/shared/identity/*` (`userPoolId`, `appClientId`, `apiUrl`, `topology`) | the `tenant-identity` deployment | read only |

The scripts call the producer's `/platform/*` API with SigV4: `PutScope`,
`CreateTenant` with a fixed tenant id and its scopes, `CreateUser`, `UpdateUser`
(the user's scopes), `IssueToken` (the producer's test aid, which a deployment
replaces with its own sign-in) and the matching deletes.

## Scope

These conventions apply to every script in this directory and to the files under
`test/integ/`. They are the local-script counterpart of `docs/sample-standard.md`
§4.4 (no secrets, tokens or caller payloads in logs).
