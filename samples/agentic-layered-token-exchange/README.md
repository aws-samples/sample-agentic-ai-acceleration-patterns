# Agentic layered token exchange

Work in progress. The README, written from the sample template, arrives in U-6.
Until then the design is in `design/` and `adr/`.

## Run the end-to-end test

The harness in `scripts/e2e` deploys the full construct (stack `LteE2E`) with
two tenants and one user each, and calls the live gateways and Runtime.
Run it only in a throwaway, non-production test account that holds no real
data. `up.sh` and `down.sh` run `cdk deploy` and `cdk destroy` without an
account or Region check, so confirm the active account first.

The harness is a manual end-to-end check against a live deployment. It does not
replace `npx projen integ`, the planned integ-runner test that deploys, asserts
and tears down on its own.

Prerequisites: a `tenant-identity` `shared-pool` deployment in that account and
Region, `jq`, and the AWS CLI. Credentials for a test account are in the
shell, and the Region is set. The design uses `us-west-2` for the demo, and any
Region that Amazon Bedrock AgentCore supports works:

```bash
cd samples/agentic-layered-token-exchange
export AWS_REGION=us-west-2
scripts/e2e/up.sh
scripts/e2e/checks.sh fail
scripts/e2e/checks.sh happy
scripts/e2e/down.sh
```

Run `down.sh` after `up.sh` even when a check fails, or the stack, the domain
and the tenants stay in the account.

- `up.sh` creates the two tenants and the login domain, then deploys the stack.
- `checks.sh fail` sends every failure case. No request may reach the Runtime
  or the tool. It sets reserved concurrency 0 on the agent interceptor and on
  the tool interceptor for about 10 seconds each, then removes it. If the run
  stops in between, that interceptor stays disabled and a later `happy` run
  fails. `cdk deploy` and `redeploy.sh` do not restore it. Run
  `aws lambda delete-function-concurrency --function-name <function name>` for
  each interceptor, then repeat the run.
- `checks.sh happy` makes the honest calls.
- `down.sh` destroys the stack, the domain and the tenants, compares the pool
  with its snapshot, and lists every leftover by name. It exits 1 when one
  remains.
- `redeploy.sh` redeploys the stack after a code change.

Results go to `results.tsv` and timings to `times.txt` in `$E2E`
(default `/tmp/lte-e2e`, mode 700). Neither file holds a token or a secret.
