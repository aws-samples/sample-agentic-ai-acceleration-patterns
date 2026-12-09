#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# Driver of the U-2 sub-step 2 smoke: calls an agent gateway of the smoke app
# and records, per call, the status, the time and the session id it carried.
# Whether the Runtime was invoked is read from the Runtime's own log with
# scripts/smoke/runtime-log.sh, never from the status alone.
#
#   scripts/smoke/calls.sh control STACK N              the real headers only (positive control)
#   scripts/smoke/calls.sh forged  STACK N [BODYBYTES]  forged session, user and token headers
#
# STACK is LteSmokeShell, LteSmokeThrow or LteSmokeSleep. The user token is the
# one producer-token.sh wrote. Each call prints one line:
#   label<TAB>stack<TAB>index<TAB>sessionId<TAB>httpStatus<TAB>seconds<TAB>bodyBytes<TAB>responseHead
# and the same line is appended to $SMOKE_DIR/calls.tsv.
# The script never prints a token.

set -euo pipefail

MODE="${1:?usage: calls.sh control|forged STACK N [BODYBYTES]}"
STACK="${2:?STACK}"
COUNT="${3:?N}"
BODYBYTES="${4:-0}"
SMOKE_DIR="${SMOKE_DIR:-/tmp/lte-smoke}"
: "${AWS_REGION:?Set AWS_REGION}"
AGENT="${AGENT:-echo}"

# The sign-in token lives 5 minutes: issue a fresh one for this batch.
"$(dirname "${BASH_SOURCE[0]}")/producer-token.sh" token >/dev/null

URL="$(aws cloudformation describe-stacks --stack-name "$STACK" \
  --query "Stacks[0].Outputs[?OutputKey=='GatewayUrl'].OutputValue" --output text)"
TOKEN="$(cat "$SMOKE_DIR/token")"
RUN="$(date +%H%M%S)"
BODY_FILE="$(mktemp)"
REQUEST_FILE="$(mktemp)"
trap 'rm -f "$BODY_FILE" "$REQUEST_FILE"' EXIT

if [[ "$BODYBYTES" -gt 0 ]]; then
  { printf '{"pad":"'; head -c "$BODYBYTES" /dev/zero | tr '\0' 'a'; printf '"}'; } >"$REQUEST_FILE"
else
  printf '{"calls":[]}' >"$REQUEST_FILE"
fi
SIZE="$(wc -c <"$REQUEST_FILE" | tr -d ' ')"

for i in $(seq 1 "$COUNT"); do
  SID="${MODE}-${STACK}-${RUN}-${i}-0000000000000000000000000"
  CONFIG="header = \"Authorization: Bearer ${TOKEN}\""
  CONFIG+=$'\n'"header = \"Content-Type: application/json\""
  if [[ "$MODE" == forged ]]; then
    CONFIG+=$'\n'"header = \"X-Amzn-Bedrock-AgentCore-Runtime-Session-Id: ${SID}\""
    CONFIG+=$'\n'"header = \"X-Amzn-Bedrock-AgentCore-Runtime-User-Id: forged-user-id-${i}\""
    CONFIG+=$'\n'"header = \"X-Amzn-Bedrock-AgentCore-Runtime-Custom-User-Token: forged-user-token-${i}\""
    CONFIG+=$'\n'"header = \"X-Amzn-Bedrock-AgentCore-Runtime-Custom-Agent-Token: forged-agent-token-${i}\""
  else
    SID="(placeholder)"
    # The test-only gateways let a call through that carries this header.
    CONFIG+=$'\n'"header = \"x-smoke-control: 1\""
  fi
  start="$(date +%s.%N)"
  status="$(curl -s -o "$BODY_FILE" -w '%{http_code}' --max-time 120 -X POST --config - \
    --data-binary "@${REQUEST_FILE}" "${URL}/${AGENT}/invocations" <<<"$CONFIG" || true)"
  end="$(date +%s.%N)"
  secs="$(awk -v a="$start" -v b="$end" 'BEGIN { printf "%.1f", b - a }')"
  head="$(head -c 160 "$BODY_FILE" | tr '\t\n' '  ')"
  line="${MODE}"$'\t'"${STACK}"$'\t'"${i}"$'\t'"${SID}"$'\t'"${status}"$'\t'"${secs}"$'\t'"${SIZE}"$'\t'"${head}"
  printf '%s\n' "$line" | tee -a "$SMOKE_DIR/calls.tsv"
done
