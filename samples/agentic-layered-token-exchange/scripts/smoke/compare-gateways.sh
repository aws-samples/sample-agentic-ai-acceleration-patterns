#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# Compares the deployed configuration of a test-only smoke gateway with the
# shell's own (spec 5.1): everything but the name, the interceptor and the
# target must be equal. Prints a diff of the normalised JSON (empty = equal).
#
#   scripts/smoke/compare-gateways.sh LteSmokeThrow     (compared with LteSmokeShell)
set -euo pipefail
OTHER="${1:?STACK}"
: "${AWS_REGION:?Set AWS_REGION}"

out() { aws cloudformation describe-stacks --stack-name "$1" --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text; }

normalise() {
  local stack="$1" gid role
  gid="$(out "$stack" GatewayId)"
  role="$(out "$stack" GatewayRoleArn)"
  {
    aws bedrock-agentcore-control get-gateway --gateway-identifier "$gid" \
      | jq -S 'del(.gatewayArn, .gatewayId, .gatewayUrl, .name, .createdAt, .updatedAt, .workloadIdentityDetails, .roleArn, .interceptorConfigurations[].interceptor, .ResponseMetadata)'
    aws iam get-role --role-name "${role##*/}" | jq -S '.Role.AssumeRolePolicyDocument | del(.Statement[].Condition.ArnLike)'
    aws iam list-role-policies --role-name "${role##*/}" --query 'PolicyNames' --output json | jq -S 'length'
    for t in $(aws bedrock-agentcore-control list-gateway-targets --gateway-identifier "$gid" --query 'items[].targetId' --output text); do
      aws bedrock-agentcore-control get-gateway-target --gateway-identifier "$gid" --target-id "$t" \
        | jq -S 'del(.gatewayArn, .targetId, .createdAt, .updatedAt, .lastSynchronizedAt, .ResponseMetadata, .targetConfiguration.http.agentcoreRuntime.arn)'
    done
  }
}

diff <(normalise LteSmokeShell) <(normalise "$OTHER") && echo "equal except name, interceptor, target runtime"
