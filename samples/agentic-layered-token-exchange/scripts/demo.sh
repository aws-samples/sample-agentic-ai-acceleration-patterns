#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# One walk through the primary flow of the sample (specification §6.4):
#
#   1 onboard   two demo tenants with one user each, and the tool scopes, on a tenant-identity shared-pool deployment
#   2 deploy    the demo stack (managed login domain, the construct, two agents, two tools)
#   3 call      tenant A and tenant B call the analyst agent: each gets its own report and never the other's
#   4 refuse    the analyst agent may not read billing: the answer holds no billing data
#   5 clean up  the stack, the tenants and the scopes, also when a step failed
#
#   AWS_REGION=us-west-2 DEMO_EXPECTED_ACCOUNT=<account id> scripts/demo.sh
#
# Needs a tenant-identity topology shared-pool deployment (TenantIdentity-shared-pool) in the
# same account and Region, bash, aws (v2), curl >= 7.75, jq, node, npx and docker.
# It deploys real stacks: run it only in a non-production test account.
#
# Hygiene (scripts/CONVENTIONS.md): the script never prints a token, a password or a
# secret. It prints HTTP status codes, tenant ids and names that are not credentials.

set -euo pipefail

: "${AWS_REGION:?Set AWS_REGION to the Region of the tenant-identity deployment}"
: "${DEMO_EXPECTED_ACCOUNT:?Set DEMO_EXPECTED_ACCOUNT to the account the demo may deploy to}"
for tool in aws curl jq node npx docker; do
  command -v "$tool" >/dev/null || { echo "Missing prerequisite: $tool" >&2; exit 2; }
done

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$HERE"
CALLER="$(aws sts get-caller-identity --query Account --output text)" || { echo "no AWS credentials" >&2; exit 1; }
[[ "$CALLER" == "$DEMO_EXPECTED_ACCOUNT" ]] || { echo "FAILED: the caller's account is not DEMO_EXPECTED_ACCOUNT" >&2; exit 1; }
echo "account check passed, Region ${AWS_REGION}"
export CDK_DEFAULT_ACCOUNT="$CALLER" CDK_DEFAULT_REGION="$AWS_REGION"

PRODUCER_STACK="${STACK_PREFIX:-TenantIdentity}-shared-pool"
STACK=LayeredTokenExchangeDemo
PARAMETER='/application-plane/shared/token-exchange/layered'
TENANT_A='0000000000000000000000000A'
TENANT_B='0000000000000000000000000B'
SCOPES=(tools/reports-read tools/billing-read)

step() { printf '\n== %s\n' "$*"; }
fail() { echo "FAILED: $*" >&2; exit 1; }

CREDS="$(aws configure export-credentials --format process)" || fail "no AWS credentials"
AK="$(jq -r .AccessKeyId <<<"$CREDS")"
SK="$(jq -r .SecretAccessKey <<<"$CREDS")"
ST="$(jq -r '.SessionToken // empty' <<<"$CREDS")"
unset CREDS

BODY_FILE="$(mktemp)"
REQUEST_FILE="$(mktemp)"
chmod 600 "$BODY_FILE" "$REQUEST_FILE"
API_URL=""
DEPLOYED=0
CREATED=0

# platform METHOD PATH [JSON]: prints the HTTP status; the body is in BODY_FILE.
platform() {
  local method="$1" path="$2" data="${3:-}" config
  local args=(-s -o "$BODY_FILE" -w '%{http_code}' -X "$method" --aws-sigv4 "aws:amz:${AWS_REGION}:execute-api" --config -)
  config="user = \"${AK}:${SK}\""
  [[ -n "$ST" ]] && config+=$'\n'"header = \"x-amz-security-token: ${ST}\""
  if [[ -n "$data" ]]; then
    printf '%s' "$data" >"$REQUEST_FILE"
    args+=(-H 'Content-Type: application/json' --data-binary "@$REQUEST_FILE")
  fi
  curl "${args[@]}" "${API_URL}${path}" <<<"$config"
}

expect() { # WANTED ACTUAL LABEL
  [[ "$2" == "$1" ]] || fail "$3: expected HTTP $1, got $2"
  echo "$3 -> HTTP $2"
}

cleanup() {
  local code=$?
  set +e
  if [[ "$DEPLOYED" == 1 ]]; then
    echo "Cleanup: destroying ${STACK}"
    npx cdk destroy --exclusively --force "$STACK"
  fi
  if [[ "$CREATED" == 1 ]]; then
    for t in "$TENANT_A" "$TENANT_B"; do platform DELETE "platform/tenants/${t}" >/dev/null; done
    for s in "${SCOPES[@]}"; do platform DELETE "platform/scopes/${s//\//%2F}" >/dev/null; done
    echo "Cleanup: deleted the demo tenants and scopes"
  fi
  rm -f "$BODY_FILE" "$REQUEST_FILE"
  exit "$code"
}
trap cleanup EXIT

API_URL="$(aws cloudformation describe-stacks --stack-name "$PRODUCER_STACK" --query "Stacks[0].Outputs[?OutputKey=='ApiUrl'].OutputValue | [0]" --output text)"
[[ -n "$API_URL" && "$API_URL" != None ]] || fail "${PRODUCER_STACK} is not deployed in ${AWS_REGION}"
[[ "$API_URL" == */ ]] || API_URL="${API_URL}/"

step "1 onboard two tenants"
# The ids and scope names are fixed. Refuse to start when one is there already, so the clean-up never deletes what another user of the pool holds.
for p in "platform/tenants/${TENANT_A}" "platform/tenants/${TENANT_B}" "${SCOPES[@]/#/platform/scopes/}"; do
  [[ "$(platform GET "${p//tools\//tools%2F}")" == 404 ]] || fail "${p} exists already: the demo ids and scopes belong to another run; remove it first"
done
CREATED=1
for s in "${SCOPES[@]}"; do
  expect 200 "$(platform PUT "platform/scopes/${s//\//%2F}" '{"description":"demo"}')" "PutScope ${s}"
done
declare -A USERNAME PASSWORD
for t in A B; do
  id="TENANT_${t}"
  expect 201 "$(platform POST platform/tenants "$(jq -nc --arg id "${!id}" --arg n "demo-${t}" --arg e "success+demo-${t}@simulator.amazonses.com" \
    '{tenantId: $id, name: $n, adminEmail: $e, scopes: ["tools/reports-read", "tools/billing-read"]}')")" "CreateTenant ${t}"
  USERNAME[$t]="$(jq -r .admin.user.username "$BODY_FILE")"
  PASSWORD[$t]="Aa1!$(head -c 18 /dev/urandom | base64 | tr -d '/+=')"
  expect 200 "$(platform PATCH "platform/tenants/${!id}/users/${USERNAME[$t]}" '{"scopes":["tools/reports-read","tools/billing-read"]}')" "GrantScopes ${t}"
done

step "2 deploy the demo stack (a few minutes: the Runtimes take about three)"
START="$(date +%s)"
existing="$(aws cloudformation describe-stacks --stack-name "$STACK" --query 'Stacks[0].StackStatus' --output text 2>/dev/null || true)"
[[ -z "$existing" || "$existing" == DELETE_COMPLETE ]] || fail "stack ${STACK} exists already: destroy it first, the demo destroys what it deploys"
DEPLOYED=1
npx cdk deploy --exclusively --require-approval never "$STACK"
echo "deploy took $(( $(date +%s) - START )) s"
echo "waiting 60 s: the producer's scope catalogue refreshes every minute"
sleep 60
GATEWAY="$(aws ssm get-parameter --name "$PARAMETER" --query Parameter.Value --output text | jq -r .agentGatewayUrl)"
[[ -n "$GATEWAY" && "$GATEWAY" != null ]] || fail "the published parameter holds no agentGatewayUrl"
echo "agent gateway: ${GATEWAY}"

user_token() { # a|b : sets TOKEN (held in the variable, never printed)
  local t="${1^^}" id
  id="TENANT_${t}"
  expect 200 "$(platform POST "platform/tenants/${!id}/users/${USERNAME[$t]}/token" "$(printf '%s' "${PASSWORD[$t]}" | jq -Rs '{password: .}')")" "IssueToken ${t}"
  TOKEN="$(jq -r .accessToken "$BODY_FILE")"
}

call() { # TOKEN TOOL : prints the status, the body is in BODY_FILE
  curl -s -o "$BODY_FILE" -w '%{http_code}' -X POST --config - -H 'Content-Type: application/json' \
    --data "$(jq -nc --arg t "$2" '{calls: [{tool: $t, arguments: {}}]}')" "${GATEWAY}/analyst/invocations" <<<"header = \"Authorization: Bearer ${1}\""
}

step "3 each tenant reads its own report through the agent"
for t in A B; do
  user_token "$t"
  status="$(call "$TOKEN" reports_read)"
  echo "tenant ${t}: HTTP ${status}, report ids: $(grep -o 'rpt-[a-z]-[0-9]*' "$BODY_FILE" | sort -u | tr '\n' ' ')"
  [[ "$status" == 200 ]] || fail "tenant ${t} got HTTP ${status}"
  lower="${t,,}"
  grep -q "rpt-${lower}-001" "$BODY_FILE" || fail "tenant ${t} did not get its own report"
  if grep -q 'rpt-' <(grep -o 'rpt-[a-z]-[0-9]*' "$BODY_FILE" | grep -v "rpt-${lower}-"); then fail "tenant ${t} got another tenant's report"; fi
done

step "4 the analyst may not read billing"
user_token A
status="$(call "$TOKEN" billing_read)"
echo "billing through the analyst: HTTP ${status}, billing data in the answer: $(grep -c 'inv-' "$BODY_FILE" || true)"
if grep -q 'inv-' "$BODY_FILE"; then fail "the analyst read billing data"; fi
[[ "$status" == 200 || "$status" == 403 ]] || fail "the billing call got HTTP ${status}: a broken deploy or sign-in is not a refusal"

echo
echo "The demo walked the flow: two tenants, one agent, each tenant saw only its own data."
