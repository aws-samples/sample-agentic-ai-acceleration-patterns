#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# Live end-to-end run, phase down: timed destroy of LteE2E, then the managed
# login domain and the two tenants, then a snapshot diff of the pool and the
# leftover check. Lists every leftover by name; exits 1 when there is one.
# Throwaway-account harness: run it only in a non-production test account.
# lib.sh prints the account and Region and honours E2E_EXPECTED_ACCOUNT.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
cd "$SAMPLE"
export CDK_DEFAULT_REGION="$AWS_REGION"
export CDK_DEFAULT_ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"

start="$(date +%s)"
npx cdk destroy --force --app 'npx ts-node -P tsconfig.json --prefer-ts-exts test/e2e/app.ts' \
  -c userPoolId="$(jq -r .userPoolId "$E2E/a/context.json")" -c signInClientId="$(jq -r .appClientId "$E2E/a/context.json")" \
  -c loginDomain="$(cat "$E2E/domain")" \
  -c tenantA="$(jq -r .tenantId "$E2E/a/context.json")" -c tenantB="$(jq -r .tenantId "$E2E/b/context.json")" "$STACK"
rc=$?
echo "DESTROY_SECONDS=$(( $(date +%s) - start )) EXIT=$rc" | tee -a "$E2E/times.txt"

CHECK_DIR="$E2E" "$SAMPLE/scripts/check/domain.sh" down
for t in a b; do CHECK_DIR="$E2E/$t" "$SAMPLE/scripts/check/producer.sh" down; done
CHECK_DIR="$E2E" "$SAMPLE/scripts/check/pool-snapshot.sh" "$E2E/pool-after.json"
if diff "$E2E/pool-before.json" "$E2E/pool-after.json" >"$E2E/pool.diff"; then echo "pool snapshot: identical"; else echo "pool snapshot DIFFERS"; cat "$E2E/pool.diff"; fi

LEFT="$E2E/leftovers.txt"
: >"$LEFT"
add() { [[ -n "$2" && "$2" != None ]] && printf '%s\t%s\n' "$1" "$2" | tee -a "$LEFT"; }
add stack "$(aws cloudformation list-stacks --query "StackSummaries[?starts_with(StackName,'LteE2E') && StackStatus!='DELETE_COMPLETE'].[StackName,StackStatus]" --output text)"
add gateway "$(aws bedrock-agentcore-control list-gateways --query "items[?contains(name,'ltee2e') || contains(name,'LteE2E')].name" --output text)"
add runtime "$(aws bedrock-agentcore-control list-agent-runtimes --query "agentRuntimes[?contains(agentRuntimeName,'LteE2E')].[agentRuntimeName,status]" --output text)"
add oauth2-provider "$(aws bedrock-agentcore-control list-oauth2-credential-providers --query "credentialProviders[?contains(name,'LteE2E') || contains(name,'ltee2e')].name" --output text)"
add secret "$(aws secretsmanager list-secrets --query "SecretList[?contains(Name,'LteE2E')].Name" --output text)"
add log-group "$(aws logs describe-log-groups --query "logGroups[?contains(logGroupName,'LteE2E')].logGroupName" --output text)"
add lambda "$(aws lambda list-functions --query "Functions[?starts_with(FunctionName,'LteE2E')].FunctionName" --output text)"
add role "$(aws iam list-roles --query "Roles[?starts_with(RoleName,'LteE2E')].RoleName" --output text)"
add http-api "$(aws apigatewayv2 get-apis --query "Items[?contains(Name,'LteE2E')].Name" --output text)"
add domain "$(aws cognito-idp describe-user-pool-domain --domain "$(cat "$E2E/domain-prefix")" --query DomainDescription.Domain --output text)"
if [[ -s "$LEFT" ]]; then echo "LEFTOVERS: $(wc -l <"$LEFT") (see $LEFT)"; exit 1; fi
echo "no leftovers"
