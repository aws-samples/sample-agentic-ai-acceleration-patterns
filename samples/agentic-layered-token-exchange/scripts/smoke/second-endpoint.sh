#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# U-2 sub-step 2, review finding: is an endpoint created after the deploy
# covered by the Runtime's resource policy? Invokes the endpoint named `second`
# (created by hand with create-agent-runtime-endpoint) as the caller's role and
# as the throwaway role (stack LteSmokeProbe). The Runtime ARN is the same, only
# the qualifier differs.
set -uo pipefail
: "${AWS_REGION:?Set AWS_REGION}"
out() { aws cloudformation describe-stacks --stack-name "$1" --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text; }
RT_ARN="$(out LteSmokeShell RuntimeArn)"
PROBE_ARN="$(out LteSmokeProbe ProbeRoleArn)"
BODY="$(mktemp)"
trap 'rm -f "$BODY"' EXIT
SESSION="second-endpoint-session-000000000000000000"

invoke() {
  local raw rc
  raw="$(aws bedrock-agentcore invoke-agent-runtime --agent-runtime-arn "$RT_ARN" --qualifier second \
    --runtime-session-id "$SESSION" --payload '{}' --content-type application/json "$BODY" 2>&1)"
  rc=$?
  printf '%s\texit %s\t%s\n' "$1" "$rc" "$(printf '%s' "$raw" | sed 's/^.*is not authorized to perform: /DENIED /' | tr '\n' ' ' | cut -c1-260)"
}

aws bedrock-agentcore-control get-agent-runtime-endpoint \
  --agent-runtime-id "${RT_ARN##*/}" --endpoint-name second --query status --output text
invoke caller
CREDS="$(aws sts assume-role --role-arn "$PROBE_ARN" --role-session-name lte-probe2 --query Credentials --output json)"
(
  export AWS_ACCESS_KEY_ID="$(jq -r .AccessKeyId <<<"$CREDS")"
  export AWS_SECRET_ACCESS_KEY="$(jq -r .SecretAccessKey <<<"$CREDS")"
  export AWS_SESSION_TOKEN="$(jq -r .SessionToken <<<"$CREDS")"
  unset AWS_PROFILE
  invoke probe
)
