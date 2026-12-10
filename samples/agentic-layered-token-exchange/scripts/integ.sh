#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# Driver of the integration test (integration-test.md, ADR-0022).
# It runs in phases, because the integ app reads the producer's pool at deploy
# and the pool holds the demo stack's domain and clients:
#
#   1 precheck       account, Region, producer, tools, no earlier run left behind
#   2 producer       deploy a tagged tenant-identity shared-pool, or consume the one that is there
#   3 setup          register the tool scopes, onboard tenants A and B with two users each
#   4 deploy         the integ app's stacks (test/integ.layered.ts), timed
#   5 scenario       the steps (test/integ/run.ts), the step table
#   6 destroy        the stacks, timed
#   7 offboard       the demo tenants and scopes; the producer when this run deployed it
#   8 leftovers      every leftover is named; the exit status says whether there is one
#
# Phases 6 to 8 run from an exit trap when an earlier phase fails, so a failed
# run leaves nothing behind that the sample created.
#
#   AWS_REGION=us-west-2 INTEG_EXPECTED_ACCOUNT=<account id> scripts/integ.sh [run]
#   AWS_REGION=us-west-2 INTEG_EXPECTED_ACCOUNT=<account id> scripts/integ.sh cleanup [RUN_ID]
#
# Environment:
#   AWS_REGION                 required; one Region
#   INTEG_EXPECTED_ACCOUNT     required; the run stops unless the caller's account equals it (never printed)
#   INTEG_USE_EXISTING_PRODUCER=1   consume an untagged TenantIdentity-shared-pool that is already there,
#                                   and never destroy it (without it the run stops: ADR-0003)
#   INTEG_ALLOW_UNLISTED_REGION=1   run in a Region that is not on the list below
#   INTEG_STACK_PREFIX         producer stack prefix, default TenantIdentity
#   INTEG_RUN_ID               resume or clean up a named run (cleanup takes it as an argument too)
#
# Needs: bash, aws (v2), curl >= 7.75, jq, node, npx, docker. Deploys real
# stacks: run it only in a non-production test account. The scripts print
# statuses and names, never a token or a secret (scripts/CONVENTIONS.md).

set -uo pipefail

MODE="${1:-run}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$HERE" || exit 2

: "${AWS_REGION:?Set AWS_REGION to the one Region the run uses}"
: "${INTEG_EXPECTED_ACCOUNT:?Set INTEG_EXPECTED_ACCOUNT to the account the run may deploy to}"
for tool in aws curl jq node npx docker; do
  command -v "$tool" >/dev/null || { echo "missing prerequisite: $tool" >&2; exit 2; }
done

SUPPORTED_REGIONS="us-west-2"
STACK_PREFIX="${INTEG_STACK_PREFIX:-TenantIdentity}"
PRODUCER_STACK="${STACK_PREFIX}-shared-pool"
STACKS=(LteIntegRoles LteIntegDemo LteIntegTestOnly LteIntegThrow LteIntegSleep LteIntegRuntime)
APP='npx ts-node -P tsconfig.json --prefer-ts-exts test/integ.layered.ts'
PARAMETER='/application-plane/shared/token-exchange/layered'

say() { printf '%s\n' "$*"; }
fail() { say "FAILED: $*" >&2; exit 1; }
now() { date +%s; }

# -- the account and Region guard ------------------------------------------------
CALLER="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)" || fail "no AWS credentials"
[[ "$CALLER" == "$INTEG_EXPECTED_ACCOUNT" ]] || fail "the caller's account is not INTEG_EXPECTED_ACCOUNT"
say "account check passed, Region ${AWS_REGION}"
export CDK_DEFAULT_ACCOUNT="$CALLER" CDK_DEFAULT_REGION="$AWS_REGION"

# -- run directory ---------------------------------------------------------------
umask 077
if [[ "$MODE" == cleanup && -n "${2:-}" ]]; then INTEG_RUN_ID="$2"; fi
if [[ -z "${INTEG_RUN_ID:-}" && "$MODE" == cleanup && -r .integ/current ]]; then INTEG_RUN_ID="$(cat .integ/current)"; fi
RUN_ID="${INTEG_RUN_ID:-$(date +%m%d%H%M%S)}"
export INTEG_DIR="$HERE/.integ/$RUN_ID"
mkdir -p "$INTEG_DIR"
chmod 700 "$HERE/.integ" "$INTEG_DIR"
STATE="$INTEG_DIR/state"
touch "$STATE"
mark() { printf '%s\n' "$1" >>"$STATE"; }
reached() { grep -qx "$1" "$STATE"; }
TIMES="$INTEG_DIR/times.txt"
say "run id ${RUN_ID}, directory .integ/${RUN_ID}"

out() { aws cloudformation describe-stacks --stack-name "$1" --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue | [0]" --output text; }
stack_status() { aws cloudformation describe-stacks --stack-name "$1" --query 'Stacks[0].StackStatus' --output text 2>/dev/null || true; }
tag_of() { aws cloudformation describe-stacks --stack-name "$1" --query "Stacks[0].Tags[?Key=='owner'].Value | [0]" --output text 2>/dev/null || true; }

# -- phase 1: precheck ---------------------------------------------------------------
phase_precheck() {
  say "== 1 precheck"
  if [[ " $SUPPORTED_REGIONS " != *" $AWS_REGION "* && "${INTEG_ALLOW_UNLISTED_REGION:-}" != 1 ]]; then
    fail "Region ${AWS_REGION} is not on the list of Regions this run was shown to work in (${SUPPORTED_REGIONS}); set INTEG_ALLOW_UNLISTED_REGION=1 to try it"
  fi
  local s
  for s in "${STACKS[@]}"; do
    [[ -z "$(stack_status "$s")" || "$(stack_status "$s")" == DELETE_COMPLETE ]] || fail "stack ${s} exists: run scripts/integ.sh cleanup first"
  done
  local status owner
  status="$(stack_status "$PRODUCER_STACK")"
  if [[ -n "$status" && "$status" != DELETE_COMPLETE ]]; then
    owner="$(tag_of "$PRODUCER_STACK")"
    if [[ "$owner" == layered-token-exchange ]]; then
      say "producer ${PRODUCER_STACK}: tagged for this sample, owned by a run"
      echo owned >"$INTEG_DIR/producer-mode"
    elif [[ "${INTEG_USE_EXISTING_PRODUCER:-}" == 1 ]]; then
      say "producer ${PRODUCER_STACK}: untagged, consumed as it is and never destroyed"
      echo consumed >"$INTEG_DIR/producer-mode"
    else
      fail "an untagged ${PRODUCER_STACK} is in ${AWS_REGION}: set INTEG_USE_EXISTING_PRODUCER=1 to consume it (the demo stack adds a managed login domain to its pool and removes it again), or pick another Region (ADR-0003)"
    fi
  else
    say "producer ${PRODUCER_STACK}: not deployed, the run deploys a tagged one"
    echo deploy >"$INTEG_DIR/producer-mode"
  fi
  if [[ "$(cat "$INTEG_DIR/producer-mode")" != deploy ]]; then
    # The resource server identifiers `tools` and `agent` are fixed per pool: another deployment on this pool would collide with the demo stack.
    local pool held
    pool="$(aws ssm get-parameter --name /application-plane/shared/identity/userPoolId --query Parameter.Value --output text)"
    held="$(aws cognito-idp list-resource-servers --user-pool-id "$pool" --max-results 20 --query "ResourceServers[?Identifier=='tools' || Identifier=='agent'].Identifier" --output text)"
    [[ -z "$held" ]] || fail "the pool already holds the resource server(s) ${held}: another deployment of the sample is on it (stack LayeredTokenExchangeDemo or an earlier run); wait for it or remove it first"
  fi
  { aws logs describe-log-groups --log-group-name-prefix /aws/lambda/LteInteg --query 'logGroups[].logGroupName' --output text
    aws logs describe-log-groups --log-group-name-prefix LteInteg --query 'logGroups[].logGroupName' --output text; } | tr '\t' '\n' | grep -v '^None$' | grep . >"$INTEG_DIR/log-groups-before.txt" || true
  [[ -s "$INTEG_DIR/log-groups-before.txt" ]] && say "log groups of an earlier run, named apart in the leftover check: $(wc -l <"$INTEG_DIR/log-groups-before.txt")"
  docker info >/dev/null 2>&1 || fail "docker is not running: the arm64 images are built on this host"
  say "gateways in the account: $(aws bedrock-agentcore-control list-gateways --query 'length(items)' --output text), Runtimes: $(aws bedrock-agentcore-control list-agent-runtimes --query 'length(agentRuntimes)' --output text)"
  mark precheck
}

# -- phase 2: producer ---------------------------------------------------------------
phase_producer() {
  say "== 2 producer"
  local mode
  mode="$(cat "$INTEG_DIR/producer-mode")"
  if [[ "$mode" == deploy ]]; then
    [[ -d ../tenant-identity/node_modules ]] || fail "../tenant-identity has no node_modules: install it there, then rerun"
    local t0
    t0="$(now)"
    # Owned before the deploy, so a failed deploy is destroyed and listed by the exit trap.
    echo owned >"$INTEG_DIR/producer-mode"
    ( cd ../tenant-identity && npx cdk deploy --exclusively "$PRODUCER_STACK" --context topology=shared-pool --require-approval never --tags owner=layered-token-exchange ) || fail "the producer deploy failed"
    echo "PRODUCER_DEPLOY_SECONDS=$(( $(now) - t0 ))" >>"$TIMES"
  fi
  mark producer
}

producer_api() { out "$PRODUCER_STACK" ApiUrl; }

# -- phase 3: setup --------------------------------------------------------------------
phase_setup() {
  say "== 3 setup"
  mark setup-started
  scripts/check/pool-snapshot.sh "$INTEG_DIR/pool-before.json" || fail "the pool snapshot failed"
  INTEG_API_URL="$(producer_api)" npx ts-node -P tsconfig.json --prefer-ts-exts test/integ/run.ts setup || fail "setup failed"
  mark setup
}

# -- phase 4: deploy ---------------------------------------------------------------------
handle() { jq -c --arg k "$2" '.[$k] | .Handles | fromjson' "$INTEG_DIR/outputs.json"; }

phase_deploy() {
  say "== 4 deploy"
  mark deploy-started
  local t0
  t0="$(now)"
  npx cdk deploy --exclusively --concurrency 2 --app "$APP" -c "runId=${RUN_ID}" --require-approval never \
    --outputs-file "$INTEG_DIR/outputs.json" "${STACKS[@]}" || fail "the deploy failed"
  echo "DEPLOY_SECONDS=$(( $(now) - t0 ))" >>"$TIMES"
  local api pool client
  api="$(producer_api)"
  pool="$(aws ssm get-parameter --name /application-plane/shared/identity/userPoolId --query Parameter.Value --output text)"
  client="$(aws ssm get-parameter --name /application-plane/shared/identity/appClientId --query Parameter.Value --output text)"
  jq -n --arg run "$RUN_ID" --arg api "$api" --arg pool "$pool" --arg client "$client" \
    --argjson roles "$(handle x LteIntegRoles)" --argjson demo "$(handle x LteIntegDemo)" --argjson testOnly "$(handle x LteIntegTestOnly)" \
    --argjson thr "$(handle x LteIntegThrow)" --argjson slp "$(handle x LteIntegSleep)" --argjson rt "$(handle x LteIntegRuntime)" \
    '{runId: $run, producer: {apiUrl: $api, userPoolId: $pool, signInClientId: $client}, roles: $roles, demo: $demo, testOnly: $testOnly,
      throwing: $thr, sleeping: $slp, runtime: $rt,
      stacks: {roles: "LteIntegRoles", demo: "LteIntegDemo", testOnly: "LteIntegTestOnly", throwing: "LteIntegThrow", sleeping: "LteIntegSleep", runtime: "LteIntegRuntime"}}' \
    >"$INTEG_DIR/handles.json"
  mark deploy
}

# -- phase 5: scenario -------------------------------------------------------------------
phase_scenario() {
  say "== 5 scenario"
  # The scope catalogue refreshes every 60 s; setup ran minutes ago, so a sign-in token holds the scopes.
  npx ts-node -P tsconfig.json --prefer-ts-exts test/integ/run.ts scenario 2>&1 | tee "$INTEG_DIR/scenario.log"
  local rc="${PIPESTATUS[0]}"
  mark scenario
  return "$rc"
}

# -- phase 6 to 8: teardown --------------------------------------------------------------
phase_destroy() {
  say "== 6 destroy"
  [[ -r "$INTEG_DIR/handles.json" ]] && npx ts-node -P tsconfig.json --prefer-ts-exts test/integ/run.ts cleanup-policies
  local t0 s any=0
  for s in "${STACKS[@]}"; do
    [[ -n "$(stack_status "$s")" && "$(stack_status "$s")" != DELETE_COMPLETE ]] && any=1
  done
  if [[ "$any" == 1 ]]; then
    t0="$(now)"
    npx cdk destroy --exclusively --force --app "$APP" -c "runId=${RUN_ID}" "${STACKS[@]}"
    echo "DESTROY_SECONDS=$(( $(now) - t0 ))" >>"$TIMES"
  fi
}

phase_offboard() {
  say "== 7 offboard"
  local api rc=0
  api="$(producer_api 2>/dev/null || true)"
  if reached setup-started && [[ -n "$api" && "$api" != None ]]; then
    INTEG_API_URL="$api" npx ts-node -P tsconfig.json --prefer-ts-exts test/integ/run.ts cleanup-tenants || rc=1
  fi
  if [[ "$(cat "$INTEG_DIR/producer-mode" 2>/dev/null)" == owned ]]; then
    local t0
    t0="$(now)"
    ( cd ../tenant-identity && npx cdk destroy --exclusively --force "$PRODUCER_STACK" --context topology=shared-pool ) || rc=1
    echo "PRODUCER_DESTROY_SECONDS=$(( $(now) - t0 ))" >>"$TIMES"
  fi
  return "$rc"
}

LEFT="$INTEG_DIR/leftovers.txt"
add() { # KIND VALUE
  [[ -n "${2:-}" && "$2" != None ]] && printf '%s\t%s\n' "$1" "$2" | tee -a "$LEFT" >/dev/null
}

phase_leftovers() {
  say "== 8 leftovers"
  : >"$LEFT"
  local s name arn id
  # A Runtime in the deleting state is polled for up to 10 minutes before it counts as left.
  for _ in $(seq 1 40); do
    [[ -z "$(aws bedrock-agentcore-control list-agent-runtimes --query "agentRuntimes[?starts_with(agentRuntimeName,'LteInteg')].agentRuntimeName" --output text)" ]] && break
    sleep 15
  done
  for s in "${STACKS[@]}"; do add stack "$(aws cloudformation list-stacks --query "StackSummaries[?StackName=='${s}' && StackStatus!='DELETE_COMPLETE'].[StackName,StackStatus]" --output text)"; done
  add runtime "$(aws bedrock-agentcore-control list-agent-runtimes --query "agentRuntimes[?starts_with(agentRuntimeName,'LteInteg')].[agentRuntimeName,status]" --output text)"
  add gateway "$(aws bedrock-agentcore-control list-gateways --query "items[?starts_with(name,'lteinteg')].[name,status]" --output text)"
  add oauth2-provider "$(aws bedrock-agentcore-control list-oauth2-credential-providers --query "credentialProviders[?starts_with(name,'lteinteg')].name" --output text)"
  add secret "$(aws secretsmanager list-secrets --filters Key=tag-key,Values=run-id Key=tag-value,Values="$RUN_ID" --query 'SecretList[].Name' --output text)"
  add lambda "$(aws lambda list-functions --query "Functions[?starts_with(FunctionName,'LteInteg')].FunctionName" --output text)"
  add role "$(aws iam list-roles --query "Roles[?starts_with(RoleName,'LteInteg')].RoleName" --output text)"
  add http-api "$(aws apigatewayv2 get-apis --query "Items[?contains(Name,'LteInteg')].Name" --output text)"
  # Log groups that were there before this run started (an earlier run's) are named apart and do not fail this run.
  local g
  for g in $(aws logs describe-log-groups --log-group-name-prefix /aws/lambda/LteInteg --query 'logGroups[].logGroupName' --output text) \
           $(aws logs describe-log-groups --log-group-name-prefix LteInteg --query 'logGroups[].logGroupName' --output text); do
    if grep -qxF "$g" "$INTEG_DIR/log-groups-before.txt" 2>/dev/null; then
      printf '%s\t%s\n' earlier-run-log-group "$g" | tee -a "$LEFT" >/dev/null
    else
      add log-group "$g"
    fi
  done
  add parameter "$(aws ssm describe-parameters --parameter-filters "Key=Name,Option=Equals,Values=${PARAMETER}" --query 'Parameters[].Name' --output text)"
  add tagged-resource "$(aws resourcegroupstaggingapi get-resources --tag-filters "Key=run-id,Values=${RUN_ID}" --query 'ResourceTagMappingList[].ResourceARN' --output text | tr '\t' '\n' | sed 's/^arn:aws:[a-z0-9-]*:[a-z0-9-]*:[0-9]*:/arn:...:/')"
  # A producer this run deployed is destroyed in phase 7, so it has no pool to compare: it must be gone instead.
  if [[ "$(cat "$INTEG_DIR/producer-mode" 2>/dev/null)" == owned ]]; then
    add stack "$(aws cloudformation list-stacks --query "StackSummaries[?StackName=='${PRODUCER_STACK}' && StackStatus!='DELETE_COMPLETE'].[StackName,StackStatus]" --output text)"
  elif reached setup-started; then
    scripts/check/pool-snapshot.sh "$INTEG_DIR/pool-after.json" >/dev/null 2>&1
    if diff "$INTEG_DIR/pool-before.json" "$INTEG_DIR/pool-after.json" >"$INTEG_DIR/pool.diff"; then say "pool snapshot: identical to before the run"; else add pool-snapshot "differs (see .integ/${RUN_ID}/pool.diff)"; fi
  fi
  # The Runtimes' own log groups are made by the platform, outside the stacks.
  # The demo stack's two agents are cleaned up by RuntimeLogCleanup (ADR-0020), so a surviving group of
  # theirs fails the run. The three test-only Runtimes have no cleanup: their groups are the known leftover,
  # named here and left for the operator (the driver deletes no log group itself).
  if [[ -r "$INTEG_DIR/handles.json" ]]; then
    for arn in $(jq -r '.demo.agents[].runtimeArn' "$INTEG_DIR/handles.json"); do
      id="${arn##*/}"
      add log-group "$(aws logs describe-log-groups --log-group-name-prefix "/aws/bedrock-agentcore/runtimes/${id}" --query 'logGroups[].logGroupName' --output text)"
    done
    for arn in $(jq -r '[.throwing.runtimeArn, .sleeping.runtimeArn, .runtime.runtimeArn] | .[]' "$INTEG_DIR/handles.json"); do
      id="${arn##*/}"
      name="$(aws logs describe-log-groups --log-group-name-prefix "/aws/bedrock-agentcore/runtimes/${id}" --query 'logGroups[].logGroupName' --output text)"
      [[ -n "$name" && "$name" != None ]] && printf '%s\t%s\n' known-runtime-log-group "$name" | tee -a "$LEFT" >/dev/null
    done
  fi
  if grep -v '^known-runtime-log-group\|^earlier-run-log-group' "$LEFT" | grep -q .; then
    say "LEFTOVERS:"
    cat "$LEFT"
    return 1
  fi
  [[ -s "$LEFT" ]] && { say "known items (the log groups of the three test-only Runtimes, and an earlier run's log groups):"; cat "$LEFT"; }
  say "no leftovers"
  return 0
}

teardown() {
  local rc=0
  phase_destroy || rc=1
  phase_offboard || rc=1
  phase_leftovers || rc=1
  return "$rc"
}

TORN_DOWN=0
on_exit() {
  local code=$?
  if [[ "$TORN_DOWN" == 0 && "$MODE" == run ]]; then
    say "the run did not finish: tearing down"
    teardown
  fi
  exit "$code"
}

case "$MODE" in
  run)
    : >"$TIMES"
    # The exit trap starts after the precheck: a run that stops there owns nothing yet, and must not destroy what another run left.
    phase_precheck
    # Only a run that passed the precheck becomes the one a bare `cleanup` acts on.
    printf '%s' "$RUN_ID" >.integ/current
    trap on_exit EXIT
    phase_producer
    phase_setup
    phase_deploy
    SCENARIO_RC=0
    phase_scenario || SCENARIO_RC=$?
    TORN_DOWN=1
    TEARDOWN_RC=0
    teardown || TEARDOWN_RC=$?
    say "times: $(tr '\n' ' ' <"$TIMES")"
    say "summary: .integ/${RUN_ID}/summary.tsv, log: .integ/${RUN_ID}/scenario.log, leftovers: .integ/${RUN_ID}/leftovers.txt"
    [[ "$SCENARIO_RC" == 0 && "$TEARDOWN_RC" == 0 ]] && { say "INTEG PASSED"; exit 0; }
    say "INTEG FAILED (scenario ${SCENARIO_RC}, teardown ${TEARDOWN_RC})"
    exit 1
    ;;
  cleanup)
    teardown
    exit $?
    ;;
  *)
    echo "usage: integ.sh [run|cleanup [RUN_ID]]" >&2
    exit 2
    ;;
esac
