#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# Leftover check after the smoke teardown: stacks, Runtimes, gateways, log
# groups, ECR images and the throwaway role. Read-only.
set -uo pipefail
: "${AWS_REGION:?Set AWS_REGION}"
echo "-- stacks named LteSmoke*"
aws cloudformation list-stacks --query "StackSummaries[?starts_with(StackName,'LteSmoke') && StackStatus!='DELETE_COMPLETE'].[StackName,StackStatus]" --output text
echo "-- runtimes named LteSmoke*"
aws bedrock-agentcore-control list-agent-runtimes --query "agentRuntimes[?starts_with(agentRuntimeName,'LteSmoke')].[agentRuntimeName,status]" --output text
echo "-- gateways named ltesmoke*"
aws bedrock-agentcore-control list-gateways --query "items[?starts_with(name,'ltesmoke')].[name,status]" --output text
echo "-- log groups (runtimes and interceptors)"
aws logs describe-log-groups --log-group-name-prefix /aws/bedrock-agentcore/runtimes/LteSmoke --query 'logGroups[].logGroupName' --output text
aws logs describe-log-groups --log-group-name-prefix /aws/lambda/LteSmoke --query 'logGroups[].logGroupName' --output text
echo "-- ECR repositories of the CDK asset bucket holding smoke images"
aws ecr describe-images --repository-name "cdk-hnb659fds-container-assets-$(aws sts get-caller-identity --query Account --output text)-${AWS_REGION}" \
  --query 'imageDetails[].[imageTags[0],imagePushedAt]' --output text
echo "-- throwaway role"
aws iam list-roles --query "Roles[?starts_with(RoleName,'LteSmokeProbe')].RoleName" --output text
echo "-- interceptor lambda functions"
aws lambda list-functions --query "Functions[?starts_with(FunctionName,'LteSmoke')].FunctionName" --output text
echo "-- the producer (stays)"
aws cloudformation describe-stacks --stack-name TenantIdentity-shared-pool --query 'Stacks[0].[StackName,StackStatus]' --output text
