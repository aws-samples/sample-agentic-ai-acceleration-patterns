#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# U-2 sub-step 2, Q-12: policy-level check of the eight data-plane actions of
# R-15 on the Runtime and on its endpoint. Reads the deployed resource policy
# of each resource and evaluates every action with the IAM policy simulator,
# for a caller with a broad bedrock-agentcore identity policy and for the
# gateway role. The simulator tests the policy text, not the service: the live
# calls of data-plane.sh are the service-level evidence.
#
#   scripts/smoke/simulate.sh
set -euo pipefail
: "${AWS_REGION:?Set AWS_REGION}"
out() { aws cloudformation describe-stacks --stack-name "$1" --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text; }
RT="$(out LteSmokeShell RuntimeArn)"
EP="${RT}/runtime-endpoint/DEFAULT"
GW="$(out LteSmokeShell GatewayRoleArn)"
PROBE="$(out LteSmokeProbe ProbeRoleArn)"
BROAD='{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"bedrock-agentcore:*","Resource":"*"}]}'
ACTIONS=(InvokeAgentRuntime InvokeAgentRuntimeForUser InvokeAgentRuntimeCommand InvokeAgentRuntimeWithWebSocketStream
  InvokeAgentRuntimeCommandShell InvokeAgentRuntimeWithWebSocketStreamForUser StopRuntimeSession GetAgentCard
  GetAgentRuntime GetAgentRuntimeEndpoint UpdateAgentRuntime DeleteAgentRuntime CreateAgentRuntimeEndpoint)
NAMES=()
for a in "${ACTIONS[@]}"; do NAMES+=("bedrock-agentcore:${a}"); done

doc="$(mktemp)"
trap 'rm -f "$doc"' EXIT
for resource in "$RT" "$EP"; do
  aws bedrock-agentcore-control get-resource-policy --resource-arn "$resource" --query policy --output text >"$doc"
  for caller in "$PROBE" "$GW"; do
    echo "== resource ${resource##*/runtime/}  caller ${caller##*/}"
    aws iam simulate-custom-policy --policy-input-list "$BROAD" --resource-policy "file://${doc}" \
      --caller-arn "$caller" --resource-arns "$resource" --action-names "${NAMES[@]}" \
      --query 'EvaluationResults[].[EvalActionName,EvalDecision]' --output text
  done
done
