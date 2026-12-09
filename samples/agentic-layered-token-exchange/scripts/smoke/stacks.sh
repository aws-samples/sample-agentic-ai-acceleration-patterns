#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# Timed deploy or teardown of the smoke stacks (test/smoke/shell.app.ts).
#
#   scripts/smoke/stacks.sh deploy  LteSmokeShell [LteSmokeThrow LteSmokeSleep]
#   scripts/smoke/stacks.sh destroy LteSmokeShell [LteSmokeThrow LteSmokeSleep]
#
# Needs producer-token.sh up first (it writes $SMOKE_DIR/context.json) and
# AWS_REGION. Prints the seconds the command took. Outputs of a deploy go to
# $SMOKE_DIR/outputs-<stack>.json.

set -uo pipefail

MODE="${1:?usage: stacks.sh deploy|destroy STACK...}"
shift
SMOKE_DIR="${SMOKE_DIR:-/tmp/lte-smoke}"
: "${AWS_REGION:?Set AWS_REGION}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$HERE"

APP='npx ts-node -P tsconfig.json --prefer-ts-exts test/smoke/shell.app.ts'
DISCOVERY="$(jq -r .discoveryUrl "$SMOKE_DIR/context.json")"
CLIENT="$(jq -r .appClientId "$SMOKE_DIR/context.json")"
export CDK_DEFAULT_REGION="$AWS_REGION"
CDK_DEFAULT_ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
export CDK_DEFAULT_ACCOUNT

start="$(date +%s)"
case "$MODE" in
  deploy)
    npx cdk deploy --app "$APP" -c "discoveryUrl=${DISCOVERY}" -c "signInClientId=${CLIENT}" \
      -c "skipPolicies=${SKIP_POLICIES:-false}" ${RUNTIME_DESCRIPTION:+-c "runtimeDescription=${RUNTIME_DESCRIPTION}"} \
      --require-approval never --concurrency 3 \
      --outputs-file "$SMOKE_DIR/outputs.json" "$@"
    ;;
  destroy)
    npx cdk destroy --app "$APP" -c "discoveryUrl=${DISCOVERY}" -c "signInClientId=${CLIENT}" \
      -c "skipPolicies=${SKIP_POLICIES:-false}" \
      --force "$@"
    ;;
  *)
    echo "usage: stacks.sh deploy|destroy STACK..." >&2
    exit 2
    ;;
esac
rc=$?
echo "MODE=${MODE} EXIT=${rc} SECONDS=$(($(date +%s) - start))"
exit "$rc"
