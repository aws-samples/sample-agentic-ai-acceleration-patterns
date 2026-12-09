#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# Calls of the U-2 sub-step 3 deployed check, against the agent gateway of the
# stack LteCheckU2. Each call prints one line, status and the head of the body,
# and appends it to $CHECK_DIR/calls.tsv. Whether the Runtime was invoked is
# read from its own log with runtime-log.sh, never from the status.
#
#   scripts/check/calls.sh valid          a user token, forged token/session/user headers, no tool calls
#   scripts/check/calls.sh forged         a made-up bearer token
#   scripts/check/calls.sh agent-token    an agent's own token as bearer (the wrong kind)
#   scripts/check/calls.sh swapped        a hop-1 token as bearer (already exchanged)
#   scripts/check/calls.sh path           a valid token, an undeclared agent in the path
#   scripts/check/calls.sh conversation   a valid token, an invalid conversation id
#   scripts/check/calls.sh tool           a valid token, one tool call (the tool gateway is a stub)
#
# Never prints a token or a secret.

set -euo pipefail
MODE="${1:?usage: calls.sh MODE}"
CHECK_DIR="${CHECK_DIR:-/tmp/lte-check}"
: "${AWS_REGION:?Set AWS_REGION}"
STACK=LteCheckU2
HERE="$(dirname "${BASH_SOURCE[0]}")"
RUN="$(date +%H%M%S)"

URL="$(aws cloudformation describe-stacks --stack-name "$STACK" \
  --query "Stacks[0].Outputs[?OutputKey=='AgentGatewayUrl'].OutputValue" --output text)"
BODY_FILE="$(mktemp)"
REQUEST_FILE="$(mktemp)"
trap 'rm -f "$BODY_FILE" "$REQUEST_FILE"' EXIT

# The physical id of the secret whose logical id contains $1.
secret_arn() {
  aws cloudformation list-stack-resources --stack-name "$STACK" \
    --query "StackResourceSummaries[?ResourceType=='AWS::SecretsManager::Secret' && contains(LogicalResourceId, '$1')].PhysicalResourceId | [0]" --output text
}
# client_id, client_secret of a secret, as two lines.
credentials() {
  aws secretsmanager get-secret-value --secret-id "$1" --query SecretString --output text | jq -r '.client_id, .client_secret'
}
token_endpoint="https://$(cat "$CHECK_DIR/domain")/oauth2/token"
# post_token ARGS... : form body from stdin file REQUEST_FILE, basic auth from stdin config.
agent_token() {
  local arn id secret
  arn="$(secret_arn AgentAnalystSecret)"
  { read -r id; read -r secret; } < <(credentials "$arn")
  printf 'grant_type=client_credentials&scope=agent%%2Finvoke' >"$REQUEST_FILE"
  curl -s -X POST --data-binary "@$REQUEST_FILE" -H 'Content-Type: application/x-www-form-urlencoded' \
    --config - "$token_endpoint" <<<"user = \"${id}:${secret}\"" | jq -r .access_token
}
hop1_token() {
  local arn id secret actor subject
  actor="$(agent_token)"
  subject="$(cat "$CHECK_DIR/token")"
  arn="$(secret_arn AgentIngressSecret)"
  { read -r id; read -r secret; } < <(credentials "$arn")
  jq -rn --arg s "$subject" --arg a "$actor" '[
    "grant_type=urn:ietf:params:oauth:grant-type:token-exchange",
    "subject_token=" + $s, "subject_token_type=urn:ietf:params:oauth:token-type:access_token",
    "actor_token=" + $a, "actor_token_type=urn:ietf:params:oauth:token-type:access_token",
    "audience=tools", "scope=tools%2Freports-read"] | join("&")' >"$REQUEST_FILE"
  curl -s -X POST --data-binary "@$REQUEST_FILE" -H 'Content-Type: application/x-www-form-urlencoded' \
    --config - "$token_endpoint" <<<"user = \"${id}:${secret}\"" | jq -r '.access_token // empty'
}

AGENT_PATH=analyst
BODY='{"calls":[]}'
CONFIG=""
case "$MODE" in
  valid|path|conversation|tool)
    "$HERE/producer.sh" token >/dev/null
    CONFIG="header = \"Authorization: Bearer $(cat "$CHECK_DIR/token")\""
    ;;
esac
case "$MODE" in
  valid)
    CONFIG+=$'\n'"header = \"x-amzn-bedrock-agentcore-runtime-session-id: forged-session-${RUN}-0000000000000000000000000\""
    CONFIG+=$'\n'"header = \"x-amzn-bedrock-agentcore-runtime-user-id: forged-user-id-${RUN}\""
    CONFIG+=$'\n'"header = \"x-amzn-bedrock-agentcore-runtime-custom-user-token: forged-user-token-${RUN}\""
    CONFIG+=$'\n'"header = \"x-amzn-bedrock-agentcore-runtime-custom-agent-token: forged-agent-token-${RUN}\""
    CONFIG+=$'\n'"header = \"X-Amzn-Bedrock-AgentCore-Runtime-Custom-User-Token: forged-mixed-case-${RUN}\""
    ;;
  forged) CONFIG="header = \"Authorization: Bearer forged.token.${RUN}\"" ;;
  agent-token) CONFIG="header = \"Authorization: Bearer $(agent_token)\"" ;;
  swapped)
    hop="$(hop1_token)"
    [[ -n "$hop" ]] || { echo "the exchange did not issue a token" >&2; exit 1; }
    CONFIG="header = \"Authorization: Bearer ${hop}\""
    ;;
  path) AGENT_PATH=other ;;
  conversation) CONFIG+=$'\n'"header = \"X-Conversation-Id: not valid ${RUN}\"" ;;
  tool) BODY='{"calls":[{"tool":"reports_read","arguments":{}}]}' ;;
  *) echo "unknown mode ${MODE}" >&2; exit 2 ;;
esac
CONFIG+=$'\n'"header = \"Content-Type: application/json\""
printf '%s' "$BODY" >"$REQUEST_FILE"

start="$(date +%s.%N)"
status="$(curl -s -o "$BODY_FILE" -w '%{http_code}' --max-time 120 -X POST --config - \
  --data-binary "@${REQUEST_FILE}" "${URL}/${AGENT_PATH}/invocations" <<<"$CONFIG" || true)"
end="$(date +%s.%N)"
secs="$(awk -v a="$start" -v b="$end" 'BEGIN { printf "%.1f", b - a }')"
head="$(head -c 300 "$BODY_FILE" | tr '\t\n' '  ')"
line="${MODE}"$'\t'"${RUN}"$'\t'"${status}"$'\t'"${secs}"$'\t'"${head}"
printf '%s\n' "$line" | tee -a "$CHECK_DIR/calls.tsv"
