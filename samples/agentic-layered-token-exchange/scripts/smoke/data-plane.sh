#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# U-2 sub-step 2, Q-12: what statement B of the Runtime resource policy
# refuses. Calls the data-plane actions the AWS CLI and a signed request can
# make against the shell's Runtime, as the caller's own role and as a throwaway
# role with a broad bedrock-agentcore identity policy (stack LteSmokeProbe),
# and a control-plane read as the control.
#
#   scripts/smoke/data-plane.sh
#
# Needs AWS_REGION and the caller's credentials in the environment or profile.
# Prints: who<TAB>action<TAB>result.

set -uo pipefail
: "${AWS_REGION:?Set AWS_REGION}"

out() { aws cloudformation describe-stacks --stack-name "$1" --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text; }
RT_ARN="$(out LteSmokeShell RuntimeArn)"
PROBE_ARN="$(out LteSmokeProbe ProbeRoleArn)"
SESSION="datalane-probe-session-0000000000000000000000"
ENC_ARN="$(jq -rn --arg a "$RT_ARN" '$a | @uri')"
HOST="bedrock-agentcore.${AWS_REGION}.amazonaws.com"
BODY="$(mktemp)"
trap 'rm -f "$BODY"' EXIT

first() { tr '\n' ' ' | sed 's/^ *//' | cut -c1-"${1:-200}"; }

probe() { # probe WHO ACTION COMMAND...
  local who="$1" action="$2"
  shift 2
  local res
  local raw rc
  raw="$("$@" 2>&1)"
  rc=$?
  res="$(printf '%s' "$raw" | sed 's/^.*is not authorized to perform: /DENIED /; s/arn:aws:bedrock-agentcore:[a-z0-9-]*:[0-9]*:/arn:...:/g' | first 260)"
  if [[ -z "$res" ]]; then
    [[ $rc -eq 0 ]] && res="OK (no output)" || res="FAILED with exit ${rc} and no output"
  fi
  printf '%s\t%s\t%s\n' "$who" "$action" "$res"
}

run_all() {
  local who="$1"
  probe "$who" GetAgentRuntime aws bedrock-agentcore-control get-agent-runtime --agent-runtime-id "${RT_ARN##*/}" --query status --output text
  probe "$who" InvokeAgentRuntime aws bedrock-agentcore invoke-agent-runtime --agent-runtime-arn "$RT_ARN" --qualifier DEFAULT \
    --runtime-session-id "$SESSION" --payload '{}' --content-type application/json "$BODY"
  probe "$who" InvokeAgentRuntimeForUser aws bedrock-agentcore invoke-agent-runtime --agent-runtime-arn "$RT_ARN" --qualifier DEFAULT \
    --runtime-session-id "$SESSION" --runtime-user-id probe-user --payload '{}' --content-type application/json "$BODY"
  probe "$who" StopRuntimeSession aws bedrock-agentcore stop-runtime-session --agent-runtime-arn "$RT_ARN" --runtime-session-id "$SESSION"
  probe "$who" GetAgentCard aws bedrock-agentcore get-agent-card --agent-runtime-arn "$RT_ARN"
  local ak sk st
  ak="$(printenv AWS_ACCESS_KEY_ID || true)"
  if [[ -n "$ak" ]]; then
    sk="$(printenv AWS_SECRET_ACCESS_KEY)"
    st="$(printenv AWS_SESSION_TOKEN || true)"
  else
    local c
    c="$(aws configure export-credentials --format process)"
    ak="$(jq -r .AccessKeyId <<<"$c")"; sk="$(jq -r .SecretAccessKey <<<"$c")"; st="$(jq -r '.SessionToken // empty' <<<"$c")"
  fi
  local cfg="user = \"${ak}:${sk}\""
  [[ -n "$st" ]] && cfg+=$'\n'"header = \"x-amz-security-token: ${st}\""
  probe "$who" InvokeAgentRuntimeCommand bash -c \
    'curl -s -w " HTTP %{http_code}" -X POST --aws-sigv4 "aws:amz:$0:bedrock-agentcore" --config - -H "Content-Type: application/json" -H "X-Amzn-Bedrock-AgentCore-Runtime-Session-Id: $1" --data "{\"command\":\"echo hi\",\"timeout\":5}" "https://$2/runtimes/$3/commands?qualifier=DEFAULT"' \
    "$AWS_REGION" "$SESSION" "$HOST" "$ENC_ARN" <<<"$cfg"
}

echo "== as the caller's own role"
run_all "caller"

echo "== as the throwaway role with a broad identity policy"
CREDS="$(aws sts assume-role --role-arn "$PROBE_ARN" --role-session-name lte-probe --query Credentials --output json)"
(
  export AWS_ACCESS_KEY_ID="$(jq -r .AccessKeyId <<<"$CREDS")"
  export AWS_SECRET_ACCESS_KEY="$(jq -r .SecretAccessKey <<<"$CREDS")"
  export AWS_SESSION_TOKEN="$(jq -r .SessionToken <<<"$CREDS")"
  unset AWS_PROFILE
  aws sts get-caller-identity --query Arn --output text | sed 's/^.*assumed-role\//probe identity: /'
  run_all "probe"
)
