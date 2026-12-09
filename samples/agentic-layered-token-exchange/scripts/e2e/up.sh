#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# Live end-to-end run, phase up: two tenants with one user each, the managed
# login domain, then one timed deploy of the full construct (stack LteE2E).
# Throwaway-account harness: run it only in a non-production test account.
# lib.sh prints the account and Region and honours E2E_EXPECTED_ACCOUNT.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
cd "$SAMPLE"
export CDK_DEFAULT_REGION="$AWS_REGION"
export CDK_DEFAULT_ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"

CHECK_DIR="$E2E" "$SAMPLE/scripts/check/pool-snapshot.sh" "$E2E/pool-before.json"
for t in a b; do CHECK_DIR="$E2E/$t" "$SAMPLE/scripts/check/producer.sh" up; done
CHECK_DIR="$E2E" "$SAMPLE/scripts/check/domain.sh" up

TENANT_A="$(jq -r .tenantId "$E2E/a/context.json")"
TENANT_B="$(jq -r .tenantId "$E2E/b/context.json")"
POOL="$(jq -r .userPoolId "$E2E/a/context.json")"
CLIENT="$(jq -r .appClientId "$E2E/a/context.json")"

start="$(date +%s)"
npx cdk deploy --require-approval never --outputs-file "$E2E/outputs.json" \
  --app 'npx ts-node -P tsconfig.json --prefer-ts-exts test/e2e/app.ts' \
  -c userPoolId="$POOL" -c signInClientId="$CLIENT" -c loginDomain="$(cat "$E2E/domain")" \
  -c tenantA="$TENANT_A" -c tenantB="$TENANT_B" "$STACK"
echo "DEPLOY_SECONDS=$(( $(date +%s) - start ))" | tee -a "$E2E/times.txt"
