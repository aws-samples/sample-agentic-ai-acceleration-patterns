#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# Lists the targets of the shell's gateway and deletes every one that is not
# the stack's own target ('echo'). Used after target-names.sh.
set -uo pipefail
: "${AWS_REGION:?Set AWS_REGION}"
GID="$(aws cloudformation describe-stacks --stack-name LteSmokeShell --query "Stacks[0].Outputs[?OutputKey=='GatewayId'].OutputValue" --output text)"
[[ -n "$GID" && "$GID" != None ]] || { echo "stack LteSmokeShell not found" >&2; exit 1; }
TARGETS="$(aws bedrock-agentcore-control list-gateway-targets --gateway-identifier "$GID" --query 'items[].[targetId,name,status]' --output text)" || exit 1
printf '%s\n' "$TARGETS" |
  while read -r tid name status; do
    [[ -n "$tid" ]] || continue
    if [[ "$name" == echo ]]; then
      echo "keep ${name} ${status}"
    else
      echo "delete ${name} ${status}: $(aws bedrock-agentcore-control delete-gateway-target --gateway-identifier "$GID" --target-id "$tid" --query status --output text 2>&1 | cut -c1-100)"
    fi
  done
