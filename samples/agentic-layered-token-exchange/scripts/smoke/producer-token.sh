#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# Smoke helper (U-2 sub-step 2): one tenant and one user on the sample's own
# tenant-identity producer (topology shared-pool), and that user's sign-in
# token, the way samples/tenant-identity/scripts/demo.sh gets it.
#
#   scripts/smoke/producer-token.sh up      create the tenant, write the context
#   scripts/smoke/producer-token.sh token   issue a fresh token for that user
#   scripts/smoke/producer-token.sh down    delete the tenant
#
# Needs: aws (v2), curl >= 7.75, jq. AWS_REGION names the producer's Region;
# the ambient credentials must hold execute-api:Invoke on the producer's API
# (the same role that deploys it).
#
# Files, all under $SMOKE_DIR (default /tmp/lte-smoke), mode 0600:
#   context.json   userPoolId, appClientId, discoveryUrl, tenantId, username
#   token          the access token (never printed)
#
# The script never prints a token or a password.

set -euo pipefail

CMD="${1:?usage: producer-token.sh up|token|down}"
SMOKE_DIR="${SMOKE_DIR:-/tmp/lte-smoke}"
: "${AWS_REGION:?Set AWS_REGION to the Region the producer is deployed in}"
STACK="${STACK_PREFIX:-TenantIdentity}-shared-pool"
PARAM_PREFIX='/application-plane/shared/identity'

mkdir -p "$SMOKE_DIR"
chmod 700 "$SMOKE_DIR"
umask 077

CREDS="$(aws configure export-credentials --format process)"
AK="$(jq -r .AccessKeyId <<<"$CREDS")"
SK="$(jq -r .SecretAccessKey <<<"$CREDS")"
ST="$(jq -r '.SessionToken // empty' <<<"$CREDS")"
unset CREDS

BODY_FILE="$(mktemp)"
REQUEST_FILE="$(mktemp)"
trap 'rm -f "$BODY_FILE" "$REQUEST_FILE"' EXIT

API_URL="$(aws cloudformation describe-stacks --stack-name "$STACK" \
  --query "Stacks[0].Outputs[?OutputKey=='ApiUrl'].OutputValue" --output text)"
[[ "$API_URL" == */ ]] || API_URL="${API_URL}/"

# platform METHOD PATH [JSON] -> prints the HTTP status; body in $BODY_FILE.
platform() {
  local method="$1" path="$2" data="${3:-}" config
  local args=(-s -o "$BODY_FILE" -w '%{http_code}' -X "$method"
    --aws-sigv4 "aws:amz:${AWS_REGION}:execute-api" --config -)
  config="user = \"${AK}:${SK}\""
  [[ -n "$ST" ]] && config+=$'\n'"header = \"x-amz-security-token: ${ST}\""
  if [[ -n "$data" ]]; then
    printf '%s' "$data" >"$REQUEST_FILE"
    args+=(-H 'Content-Type: application/json' --data-binary "@$REQUEST_FILE")
  fi
  curl "${args[@]}" "${API_URL}${path}" <<<"$config"
}

expect() {
  [[ "$2" == "$1" ]] || { echo "FAILED: $3: expected HTTP $1, got $2" >&2; exit 1; }
  echo "$3 -> HTTP $2"
}

param() { aws ssm get-parameter --name "${PARAM_PREFIX}/$1" --query Parameter.Value --output text; }

issue_token() {
  local tenant username password
  tenant="$(jq -r .tenantId "$SMOKE_DIR/context.json")"
  username="$(jq -r .username "$SMOKE_DIR/context.json")"
  password="$(cat "$SMOKE_DIR/password")"
  expect 200 "$(platform POST "platform/tenants/${tenant}/users/${username}/token" \
    "$(printf '%s' "$password" | jq -Rs '{password: .}')")" IssueToken
  jq -r .accessToken "$BODY_FILE" >"$SMOKE_DIR/token"
}

case "$CMD" in
  up)
    RUN_ID="$(date +%s)"
    printf 'Aa1!%s' "$(head -c 24 /dev/urandom | base64 | tr -d '/+=')" >"$SMOKE_DIR/password"
    expect 201 "$(platform POST platform/tenants "$(jq -nc --arg n "smoke-${RUN_ID}" \
      --arg e "success+smoke-${RUN_ID}@simulator.amazonses.com" '{name: $n, adminEmail: $e}')")" CreateTenant
    TENANT_ID="$(jq -r .tenant.tenantId "$BODY_FILE")"
    USERNAME="$(jq -r .admin.user.username "$BODY_FILE")"
    POOL_ID="$(param userPoolId)"
    CLIENT_ID="$(param appClientId)"
    jq -nc --arg t "$TENANT_ID" --arg u "$USERNAME" --arg p "$POOL_ID" --arg c "$CLIENT_ID" --arg r "$AWS_REGION" \
      '{tenantId: $t, username: $u, userPoolId: $p, appClientId: $c, region: $r,
        discoveryUrl: ("https://cognito-idp." + $r + ".amazonaws.com/" + $p + "/.well-known/openid-configuration")}' \
      >"$SMOKE_DIR/context.json"
    issue_token
    echo "Tenant ${TENANT_ID}; context in ${SMOKE_DIR}/context.json"
    ;;
  token)
    issue_token
    ;;
  down)
    TENANT_ID="$(jq -r .tenantId "$SMOKE_DIR/context.json")"
    status="$(platform DELETE "platform/tenants/${TENANT_ID}")"
    echo "DeleteTenant -> HTTP ${status}"
    ;;
  *)
    echo "usage: producer-token.sh up|token|down" >&2
    exit 2
    ;;
esac
