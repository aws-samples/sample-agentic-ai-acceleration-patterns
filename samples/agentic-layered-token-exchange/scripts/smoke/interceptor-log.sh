#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# Counts the invocations of a smoke stack's interceptor in the last MINUTES
# minutes (START lines of its Lambda log group) and prints the input shape the
# placeholder interceptor logged (property names only) once.
#
#   scripts/smoke/interceptor-log.sh STACK [MINUTES]
set -euo pipefail
STACK="${1:?STACK}"
MINUTES="${2:-60}"
: "${AWS_REGION:?Set AWS_REGION}"
FN="$(aws lambda list-functions --query "Functions[?starts_with(FunctionName,'${STACK}-Interceptor')].FunctionName | [0]" --output text)"
GROUP="/aws/lambda/${FN}"
START_MS="$(( ($(date +%s) - MINUTES * 60) * 1000 ))"
aws logs filter-log-events --log-group-name "$GROUP" --start-time "$START_MS" --filter-pattern '"START RequestId"' \
  --query 'events[].timestamp' --output json | jq -r '. | length | "invocations: \(.)"'
aws logs filter-log-events --log-group-name "$GROUP" --start-time "$START_MS" --filter-pattern '"shape"' --max-items 1 \
  --query 'events[0].message' --output text | head -c 1500 || true
echo
