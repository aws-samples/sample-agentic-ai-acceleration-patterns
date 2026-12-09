#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# Prints the invocation lines of a smoke Runtime's own log: the evidence that
# the Runtime was invoked. The placeholder image logs one JSON line per call
# (header names and the session id; no value of any other header).
#
#   scripts/smoke/runtime-log.sh STACK [SESSION_PREFIX] [MINUTES]
#
# Lists the lines whose session id starts with SESSION_PREFIX (default: all)
# from the last MINUTES minutes (default 30), as: time<TAB>session<TAB>header names.

set -euo pipefail
STACK="${1:?STACK}"
PREFIX="${2:-}"
MINUTES="${3:-30}"
: "${AWS_REGION:?Set AWS_REGION}"

RUNTIME_ID="$(aws cloudformation describe-stacks --stack-name "$STACK" \
  --query "Stacks[0].Outputs[?OutputKey=='RuntimeId'].OutputValue" --output text)"
GROUP="/aws/bedrock-agentcore/runtimes/${RUNTIME_ID}-DEFAULT"
START_MS="$(( ($(date +%s) - MINUTES * 60) * 1000 ))"

aws logs filter-log-events --log-group-name "$GROUP" --start-time "$START_MS" \
  --filter-pattern '"invocation"' --query 'events[].[timestamp,message]' --output json \
  | jq -r --arg p "$PREFIX" '.[] | [(.[0] / 1000 | strftime("%H:%M:%S")), .[1]]
      | . as [$t, $m] | ($m | fromjson? // empty)
      | select(.event == "invocation" and ((.session // "") | startswith($p)))
      | [$t, (.session // "-"), (.headers | join(","))] | @tsv'
