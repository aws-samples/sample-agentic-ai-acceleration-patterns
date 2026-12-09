#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# Deployed check of U-2 sub-step 3: one tenant and one user on the sample's own
# tenant-identity producer (topology shared-pool), with the tool scope
# `tools/reports-read` registered in the producer's scope catalogue, entitled to
# the tenant and granted to the user, and that user's sign-in token.
#
#   scripts/check/producer.sh up      register the scope, create tenant and user, write the context
#   scripts/check/producer.sh token   issue a fresh token for that user
#   scripts/check/producer.sh down    delete the tenant and the scope
#
# Needs: aws (v2), curl >= 7.75, jq. AWS_REGION names the producer's Region.
# Files under $CHECK_DIR (default /tmp/lte-check), mode 0600: context.json,
# password, token. The script never prints a token or a password.

set -euo pipefail

CMD="${1:?usage: producer.sh up|token|down}"
CHECK_DIR="${CHECK_DIR:-/tmp/lte-check}"
: "${AWS_REGION:?Set AWS_REGION to the Region the producer is deployed in}"
STACK="${STACK_PREFIX:-TenantIdentity}-shared-pool"
PARAM_PREFIX='/application-plane/shared/identity'
SCOPE='tools/reports-read'

umask 077
mkdir -p "$CHECK_DIR"
[[ -O "$CHECK_DIR" && ! -L "$CHECK_DIR" ]] || { echo "refusing $CHECK_DIR: not a directory owned by the caller" >&2; exit 1; }
chmod 700 "$CHECK_DIR"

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
  [[ "$2" == "$1" ]] || { echo "FAILED: $3: expected HTTP $1, got $2" >&2; head -c 300 "$BODY_FILE" >&2; exit 1; }
  echo "$3 -> HTTP $2"
}

param() { aws ssm get-parameter --name "${PARAM_PREFIX}/$1" --query Parameter.Value --output text; }

issue_token() {
  local tenant username password
  tenant="$(jq -r .tenantId "$CHECK_DIR/context.json")"
  username="$(jq -r .username "$CHECK_DIR/context.json")"
  password="$(cat "$CHECK_DIR/password")"
  expect 200 "$(platform POST "platform/tenants/${tenant}/users/${username}/token" \
    "$(printf '%s' "$password" | jq -Rs '{password: .}')")" IssueToken
  jq -r .accessToken "$BODY_FILE" >"$CHECK_DIR/token"
}

case "$CMD" in
  up)
    RUN_ID="$(date +%s)"
    printf 'Aa1!%s' "$(head -c 24 /dev/urandom | base64 | tr -d '/+=')" >"$CHECK_DIR/password"
    expect 200 "$(platform PUT "platform/scopes/${SCOPE//\//%2F}" '{"description":"U-2 check scope"}')" PutScope
    expect 201 "$(platform POST platform/tenants "$(jq -nc --arg n "check-${RUN_ID}" --arg s "$SCOPE" \
      --arg e "success+check-${RUN_ID}@simulator.amazonses.com" '{name: $n, adminEmail: $e, scopes: [$s]}')")" CreateTenant
    TENANT_ID="$(jq -r .tenant.tenantId "$BODY_FILE")"
    USERNAME="$(jq -r .admin.user.username "$BODY_FILE")"
    # Written at once, so `down` finds the tenant even if a later step fails.
    jq -nc --arg t "$TENANT_ID" '{tenantId: $t}' >"$CHECK_DIR/context.json"
    expect 200 "$(platform PATCH "platform/tenants/${TENANT_ID}/users/${USERNAME}" \
      "$(jq -nc --arg s "$SCOPE" '{scopes: [$s]}')")" GrantScope
    POOL_ID="$(param userPoolId)"
    CLIENT_ID="$(param appClientId)"
    jq -nc --arg t "$TENANT_ID" --arg u "$USERNAME" --arg p "$POOL_ID" --arg c "$CLIENT_ID" --arg r "$AWS_REGION" \
      '{tenantId: $t, username: $u, userPoolId: $p, appClientId: $c, region: $r,
        discoveryUrl: ("https://cognito-idp." + $r + ".amazonaws.com/" + $p + "/.well-known/openid-configuration")}' \
      >"$CHECK_DIR/context.json"
    echo "Tenant ${TENANT_ID}; context in ${CHECK_DIR}/context.json"
    ;;
  token)
    issue_token
    ;;
  down)
    # 404 counts as gone; any other non-2xx fails the teardown.
    gone() { [[ "$2" =~ ^2 || "$2" == 404 ]] || { echo "FAILED: $1: HTTP $2" >&2; exit 1; }; echo "$1 -> HTTP $2"; }
    if [[ -r "$CHECK_DIR/context.json" ]]; then
      TENANT_ID="$(jq -r .tenantId "$CHECK_DIR/context.json")"
      gone DeleteTenant "$(platform DELETE "platform/tenants/${TENANT_ID}")"
    else
      echo "no ${CHECK_DIR}/context.json: no tenant was created"
    fi
    gone DeleteScope "$(platform DELETE "platform/scopes/${SCOPE//\//%2F}")"
    find "$CHECK_DIR" -maxdepth 1 -type f \( -name token -o -name password -o -name context.json \) -delete
    ;;
  *)
    echo "usage: producer.sh up|token|down" >&2
    exit 2
    ;;
esac
