#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# Timed deploy or teardown of the smoke stacks (test/smoke/shell.app.ts).
#
#   scripts/smoke/stacks.sh deploy  LteSmokeShell [LteSmokeThrow LteSmokeSleep LteSmokeProbe]
#   scripts/smoke/stacks.sh destroy LteSmokeShell [LteSmokeThrow LteSmokeSleep LteSmokeProbe]
#
# Needs producer-token.sh up first (it writes $SMOKE_DIR/context.json) and
# AWS_REGION. Only stacks named LteSmoke* are accepted. The probe role is opt-in:
# name LteSmokeProbe. Prints the seconds the command took. Outputs of a deploy go
# to $SMOKE_DIR/outputs.json. Optional environment: SKIP_POLICIES=true leaves the
# Runtime resource policies out; RUNTIME_DESCRIPTION sets the Runtime description.

set -uo pipefail

MODE="${1:?usage: stacks.sh deploy|destroy STACK...}"
shift
SMOKE_DIR="${SMOKE_DIR:-/tmp/lte-smoke}"
: "${AWS_REGION:?Set AWS_REGION}"
[[ $# -gt 0 ]] || { echo "name at least one stack" >&2; exit 2; }
for stack in "$@"; do
  [[ "$stack" =~ ^LteSmoke[A-Za-z]+$ ]] || { echo "refusing stack name '${stack}': only LteSmoke* stacks" >&2; exit 2; }
done
[[ -r "$SMOKE_DIR/context.json" ]] || { echo "no $SMOKE_DIR/context.json: run producer-token.sh up first" >&2; exit 2; }
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$HERE" || exit 2

APP='npx ts-node -P tsconfig.json --prefer-ts-exts test/smoke/shell.app.ts'
DISCOVERY="$(jq -r .discoveryUrl "$SMOKE_DIR/context.json")"
CLIENT="$(jq -r .appClientId "$SMOKE_DIR/context.json")"
[[ -n "$DISCOVERY" && "$DISCOVERY" != null && -n "$CLIENT" && "$CLIENT" != null ]] || { echo "context.json lacks discoveryUrl or appClientId" >&2; exit 2; }
export CDK_DEFAULT_REGION="$AWS_REGION"
CDK_DEFAULT_ACCOUNT="$(aws sts get-caller-identity --query Account --output text)" || exit 2
export CDK_DEFAULT_ACCOUNT
GROUPS_CTX="shell,throw,sleep,probe"

start="$(date +%s)"
case "$MODE" in
  deploy)
    npx cdk deploy --app "$APP" -c "discoveryUrl=${DISCOVERY}" -c "signInClientId=${CLIENT}" \
      -c "stacks=${GROUPS_CTX}" -c "skipPolicies=${SKIP_POLICIES:-false}" \
      ${RUNTIME_DESCRIPTION:+-c "runtimeDescription=${RUNTIME_DESCRIPTION}"} \
      --require-approval never --concurrency 3 \
      --outputs-file "$SMOKE_DIR/outputs.json" "$@"
    ;;
  destroy)
    npx cdk destroy --app "$APP" -c "discoveryUrl=${DISCOVERY}" -c "signInClientId=${CLIENT}" \
      -c "stacks=${GROUPS_CTX}" -c "skipPolicies=${SKIP_POLICIES:-false}" \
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
