#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# Prints a log of the deployed check's stack LteCheckU2: the demo agent's own
# Runtime log (the invocation lines, evidence that the Runtime was invoked) or
# the interceptor's log (the audit lines).
#
#   scripts/check/logs.sh runtime [MINUTES]
#   scripts/check/logs.sh interceptor [MINUTES]
#
# The demo agent logs header names and shapes and the session id, never a token.

set -euo pipefail
WHICH="${1:?usage: logs.sh runtime|interceptor [MINUTES]}"
MINUTES="${2:-30}"
: "${AWS_REGION:?Set AWS_REGION}"
STACK=LteCheckU2
START_MS="$(( ($(date +%s) - MINUTES * 60) * 1000 ))"

case "$WHICH" in
  runtime)
    ID="$(aws cloudformation list-stack-resources --stack-name "$STACK" \
      --query "StackResourceSummaries[?ResourceType=='AWS::BedrockAgentCore::Runtime'].PhysicalResourceId | [0]" --output text)"
    GROUP="/aws/bedrock-agentcore/runtimes/${ID##*/}-DEFAULT"
    PATTERN='"invocation"'
    ;;
  interceptor)
    GROUP="$(aws cloudformation list-stack-resources --stack-name "$STACK" \
      --query "StackResourceSummaries[?ResourceType=='AWS::Logs::LogGroup' && contains(LogicalResourceId, 'AgentIngressInterceptorLogs')].PhysicalResourceId | [0]" --output text)"
    PATTERN='{ $.hop = "agent-ingress" }'
    ;;
  *) echo "usage: logs.sh runtime|interceptor" >&2; exit 2 ;;
esac
echo "log group: ${GROUP}"
aws logs filter-log-events --log-group-name "$GROUP" --start-time "$START_MS" \
  --filter-pattern "$PATTERN" --query 'events[].[timestamp,message]' --output json \
  | jq -r '.[] | [(.[0] / 1000 | strftime("%H:%M:%S")), .[1]] | @tsv'
