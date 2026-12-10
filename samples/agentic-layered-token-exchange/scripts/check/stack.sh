#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# Timed deploy or teardown of the deployed check's one stack, LteCheck
# (test/check/stack.app.ts).
#
#   scripts/check/stack.sh deploy
#   scripts/check/stack.sh destroy
#
# Needs producer.sh up and domain.sh up first, and AWS_REGION. Prints the
# seconds the command took. Outputs go to $CHECK_DIR/outputs.json.

set -uo pipefail
MODE="${1:?usage: stack.sh deploy|destroy}"
CHECK_DIR="${CHECK_DIR:-/tmp/lte-check}"
: "${AWS_REGION:?Set AWS_REGION}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$HERE" || exit 2

APP='npx ts-node -P tsconfig.json --prefer-ts-exts test/check/stack.app.ts'
POOL="$(jq -r .userPoolId "$CHECK_DIR/context.json")"
CLIENT="$(jq -r .appClientId "$CHECK_DIR/context.json")"
DOMAIN="$(cat "$CHECK_DIR/domain")"
export CDK_DEFAULT_REGION="$AWS_REGION"
CDK_DEFAULT_ACCOUNT="$(aws sts get-caller-identity --query Account --output text)" || exit 2
export CDK_DEFAULT_ACCOUNT

start="$(date +%s)"
case "$MODE" in
  deploy)
    npx cdk deploy --app "$APP" -c "userPoolId=${POOL}" -c "signInClientId=${CLIENT}" -c "loginDomain=${DOMAIN}" \
      --require-approval never --outputs-file "$CHECK_DIR/outputs.json" LteCheck
    ;;
  destroy)
    npx cdk destroy --app "$APP" -c "userPoolId=${POOL}" -c "signInClientId=${CLIENT}" -c "loginDomain=${DOMAIN}" \
      --force LteCheck
    ;;
  *)
    echo "usage: stack.sh deploy|destroy" >&2
    exit 2
    ;;
esac
rc=$?
echo "MODE=${MODE} EXIT=${rc} SECONDS=$(($(date +%s) - start))"
exit "$rc"
