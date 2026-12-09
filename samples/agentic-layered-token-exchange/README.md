# Agentic layered token exchange

Work in progress. The README, written from the sample template, arrives in U-6.
Until then the design is in `design/` and `adr/`.

## Run the end-to-end test

The harness in `scripts/e2e` deploys the full construct (stack `LteE2E`) with
two tenants and one user each, and calls the live gateways and Runtime.
Run it only in a non-production test account that holds no real data.

Prerequisites: a `tenant-identity` `shared-pool` deployment in that account and
Region, `jq`, and the AWS CLI. Credentials for `<TEST_ACCOUNT_ID>` are in the
shell, and the Region is set:

```bash
cd samples/agentic-layered-token-exchange
export AWS_REGION=<REGION>
scripts/e2e/up.sh
scripts/e2e/checks.sh fail
scripts/e2e/checks.sh happy
scripts/e2e/down.sh
```

- `up.sh` creates the two tenants and the login domain, then deploys the stack.
- `checks.sh fail` sends every failure case. No request may reach the Runtime
  or the tool.
- `checks.sh happy` makes the honest calls.
- `down.sh` destroys the stack, the domain and the tenants, compares the pool
  with its snapshot, and lists every leftover by name. It exits 1 when one
  remains.
- `redeploy.sh` redeploys the stack after a code change.

Results go to `results.tsv` and timings to `times.txt` in `$E2E`
(default `/tmp/lte-e2e`, mode 700). Neither file holds a token or a secret.
