#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# U-2 sub-step 2, Q-10: which agent names the gateway accepts as a target
# name. Creates one target per candidate name on the shell's gateway, prints
# the service's answer, and removes each target it created.
#
#   scripts/smoke/target-names.sh NAME...
set -uo pipefail
: "${AWS_REGION:?Set AWS_REGION}"
out() { aws cloudformation describe-stacks --stack-name "$1" --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text; }
GID="$(out LteSmokeShell GatewayId)"
RT="$(out LteSmokeShell RuntimeArn)"
CFG="$(jq -nc --arg a "$RT" '{http:{agentcoreRuntime:{arn:$a,qualifier:"DEFAULT"}}}')"
for name in "$@"; do
  res="$(aws bedrock-agentcore-control create-gateway-target --gateway-identifier "$GID" --name "$name" \
    --target-configuration "$CFG" --credential-provider-configurations '[{"credentialProviderType":"GATEWAY_IAM_ROLE"}]' 2>&1)"
  tid="$(jq -r '.targetId // empty' <<<"$res" 2>/dev/null)"
  if [[ -n "$tid" ]]; then
    printf '%s\tACCEPTED\n' "$name"
    aws bedrock-agentcore-control delete-gateway-target --gateway-identifier "$GID" --target-id "$tid" >/dev/null 2>&1 || echo "  (delete of ${tid} failed)"
  else
    printf '%s\tREFUSED\t%s\n' "$name" "$(tr '\n' ' ' <<<"$res" | sed 's/^.*An error occurred//' | cut -c1-220)"
  fi
done
