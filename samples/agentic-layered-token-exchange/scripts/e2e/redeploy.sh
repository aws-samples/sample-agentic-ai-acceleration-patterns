#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# Live end-to-end run: timed update deploy of LteE2E after a code change.
# Throwaway-account harness: run it only in a non-production test account.
# lib.sh prints the account and Region and honours E2E_EXPECTED_ACCOUNT.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
cd "$SAMPLE"
export CDK_DEFAULT_REGION="$AWS_REGION"
export CDK_DEFAULT_ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
start="$(date +%s)"
npx cdk deploy --require-approval never --outputs-file "$E2E/outputs.json" \
  --app 'npx ts-node -P tsconfig.json --prefer-ts-exts test/e2e/app.ts' \
  -c userPoolId="$(jq -r .userPoolId "$E2E/a/context.json")" -c signInClientId="$(jq -r .appClientId "$E2E/a/context.json")" \
  -c loginDomain="$(cat "$E2E/domain")" \
  -c tenantA="$(jq -r .tenantId "$E2E/a/context.json")" -c tenantB="$(jq -r .tenantId "$E2E/b/context.json")" "$STACK"
echo "UPDATE_DEPLOY_SECONDS=$(( $(date +%s) - start ))" >>"$E2E/times.txt"
