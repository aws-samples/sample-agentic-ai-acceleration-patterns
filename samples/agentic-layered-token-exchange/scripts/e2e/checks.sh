#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# Live end-to-end run, phase checks: `checks.sh fail` (every failure case, no
# request may reach the Runtime or the tool), `checks.sh happy` (the honest calls).
# Throwaway-account harness: the fail phase sets a Lambda's reserved concurrency
# to 0 (and restores it on exit), so run it only in a non-production test
# account. lib.sh prints the account and Region and honours E2E_EXPECTED_ACCOUNT.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
PHASE="${1:?usage: checks.sh fail|happy}"

AGENT_URL="$(out AgentGatewayUrl)"
TOOL_URL="$(out ToolGatewayUrl)"
AUDIT_GROUPS="$(out AuditLogGroups)"
RT_ID="$(aws cloudformation list-stack-resources --stack-name "$STACK" \
  --query "StackResourceSummaries[?ResourceType=='AWS::BedrockAgentCore::Runtime'].PhysicalResourceId | [0]" --output text)"
RT_GROUP="/aws/bedrock-agentcore/runtimes/${RT_ID##*/}-DEFAULT"
fn() { aws cloudformation list-stack-resources --stack-name "$STACK" \
  --query "StackResourceSummaries[?ResourceType=='AWS::Lambda::Function' && contains(LogicalResourceId, '$1')].PhysicalResourceId | [0]" --output text; }

now_ms() { echo $(( $(date +%s) * 1000 )); }
# Run in the main shell, never in a $(...) or a pipe, so a failure stops the run.
die() { record FAIL "$1" "${2:-}"; exit 1; }
# runtime_lines SINCE_MS : the demo agent's invocation lines since a time. A failed
# query stops the run: an empty answer must mean "no lines", not "could not look".
runtime_lines() {
  local json
  json="$(aws logs filter-log-events --log-group-name "$RT_GROUP" --start-time "$1" --filter-pattern '"invocation"' \
    --query 'events[].message' --output json)" || die log-query "runtime log group $RT_GROUP could not be queried"
  jq -r '.[]' <<<"$json" || die log-query "runtime log answer was not JSON"
}
# audit_lines SINCE_MS PATTERN : audit lines of every audit group, same rule
audit_lines() {
  local g json
  for g in ${AUDIT_GROUPS//,/ }; do
    json="$(aws logs filter-log-events --log-group-name "$g" --start-time "$1" --filter-pattern "$2" \
      --query 'events[].message' --output json)" || die log-query "audit log group $g could not be queried"
    jq -r '.[]' <<<"$json" || die log-query "audit log answer was not JSON"
  done
}
agent_call() { # NAME PATH BODY CONFIG ; sets STATUS RESP
  call "${AGENT_URL}/$2" "$3" "$4"
}
mcp() { # NAME BEARER_CONFIG TOOL
  printf '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"%s","arguments":{}}}' "$1"
}

case "$PHASE" in
fail)
  T0="$(now_ms)"
  CALLS='{"calls":[{"tool":"reports_read","arguments":{}}]}'
  A_TOKEN="$(user_token a)"
  AGENT_T="$(agent_token)"
  HOP1="$(hop1_token a)"
  [[ -n "$A_TOKEN" && -n "$AGENT_T" && -n "$HOP1" ]] || { record FAIL setup "a token was not issued"; exit 1; }

  # Agent gateway: every refusal must stop before the Runtime.
  agent_call F1 analyst/invocations "$CALLS" ''
  expect_eq F1-no-authorization 401 "$STATUS" "$RESP"
  agent_call F2 analyst/invocations "$CALLS" 'header = "Authorization: Bearer forged.token.value"'
  expect_eq F2-forged-bearer 401 "$STATUS" "$RESP"
  agent_call F3 analyst/invocations "$CALLS" "$(bearer "$AGENT_T")"
  expect_eq F3-agent-token-as-bearer 403 "$STATUS" "$RESP"
  agent_call F4 analyst/invocations "$CALLS" "$(bearer "$HOP1")"
  expect_eq F4-already-exchanged-token 403 "$STATUS" "$RESP"
  agent_call F5 other/invocations "$CALLS" "$(bearer "$A_TOKEN")"
  expect_eq F5-undeclared-agent 403 "$STATUS" "$RESP"
  agent_call F6 analyst/invocations "$CALLS" "$(bearer "$A_TOKEN")"$'\n''header = "X-Conversation-Id: not valid"'
  expect_eq F6-invalid-conversation-id 400 "$STATUS" "$RESP"
  agent_call F7 analyst/invocations "$CALLS" "$(bearer "$A_TOKEN")"$'\n''header = "X-Conversation-Id: '"$(head -c 65 /dev/zero | tr '\0' 'a')"'"'
  expect_eq F7-conversation-id-65-chars 400 "$STATUS" "$RESP"

  # Tool gateway reached directly: the two tokens must be checked there too.
  listed() { printf '%s___%s' "${1//_/-}" "$1"; } # the name the gateway lists: <target>___<tool>
  tool_call() { # NAME TOOL CONFIG
    call "$TOOL_URL" "$(mcp "$(listed "$2")")" "$3"$'\n''header = "Accept: application/json, text/event-stream"'
    expect_lacks "$1-no-data" 'rpt-' "$RESP"
    record PASS "$1-observed" "status $STATUS ${RESP:0:200}"
  }
  tool_call T1-no-authorization reports_read ''
  tool_call T2-forged-bearer reports_read 'header = "Authorization: Bearer forged.token.value"'
  tool_call T3-sign-in-token reports_read "$(bearer "$A_TOKEN")"$'\n'"header = \"x-agent-token: $AGENT_T\""
  tool_call T4-agent-token-as-bearer reports_read "$(bearer "$AGENT_T")"$'\n'"header = \"x-agent-token: $AGENT_T\""
  tool_call T5-no-agent-token reports_read "$(bearer "$HOP1")"
  tool_call T6-forged-agent-token reports_read "$(bearer "$HOP1")"$'\n''header = "x-agent-token: forged.agent.token"'
  tool_call T7-hop1-as-agent-token reports_read "$(bearer "$HOP1")"$'\n'"header = \"x-agent-token: $HOP1\""
  tool_call T8-unknown-tool nope_tool "$(bearer "$HOP1")"$'\n'"header = \"x-agent-token: $AGENT_T\""
  tool_call T9-tool-the-agent-may-not-use billing_read "$(bearer "$HOP1")"$'\n'"header = \"x-agent-token: $AGENT_T\""

  # An interceptor that cannot run: the gateway must refuse and not pass the request on.
  AI="$(fn AgentIngressInterceptor)"; TI="$(fn ExchangeInterceptorFunction)"
  [[ -n "$TI" && "$TI" != None && -n "$AI" && "$AI" != None ]] || die setup "an interceptor function was not found in $STACK"
  # Whatever happens next, no reservation of 0 is left on either function.
  restore_concurrency() {
    aws lambda delete-function-concurrency --function-name "$AI" >/dev/null 2>&1
    aws lambda delete-function-concurrency --function-name "$TI" >/dev/null 2>&1
  }
  trap restore_concurrency EXIT
  aws lambda put-function-concurrency --function-name "$AI" --reserved-concurrent-executions 0 >/dev/null
  sleep 10
  agent_call I1 analyst/invocations "$CALLS" "$(bearer "$A_TOKEN")"
  record PASS I1-agent-interceptor-disabled "status $STATUS ${RESP:0:200}"
  expect_lacks I1-no-data 'rpt-' "$RESP"
  [[ "$STATUS" != 200 ]] && record PASS I1-not-200 "$STATUS" || record FAIL I1-not-200 "$STATUS"
  aws lambda delete-function-concurrency --function-name "$AI"
  RT_BEFORE_TOOL="$(now_ms)"
  aws lambda put-function-concurrency --function-name "$TI" --reserved-concurrent-executions 0 >/dev/null
  sleep 10
  tool_call I2-tool-interceptor-disabled reports_read "$(bearer "$HOP1")"$'\n'"header = \"x-agent-token: $AGENT_T\""
  aws lambda delete-function-concurrency --function-name "$TI"

  echo "waiting 60 s for log delivery"
  sleep 60
  # Positive control first: the zero counts below mean something only when the
  # same query sees the refusal lines this phase must have produced (F3 to F7 are
  # refused by the agent interceptor, T3 to T9 by the tool interceptor).
  audit_lines "$T0" '{ $.decision = "refused" }' >"$E2E/refused.jsonl"
  n="$(grep -c . "$E2E/refused.jsonl" | tr -d ' ')"
  [[ "${n:-0}" -gt 0 ]] || die FAIL-PHASE-control-refusal-lines "no refusal audit line since $T0: the log query or the delivery wait is not working, so the zero counts below would prove nothing"
  for hop in agent-ingress tool-ingress; do
    h="$(jq -r --arg h "$hop" 'select(.hop == $h) | .hop' "$E2E/refused.jsonl" | wc -l | tr -d ' ')"
    [[ "$h" -gt 0 ]] && record PASS "FAIL-PHASE-control-refusal-lines-$hop" "$h lines" || record FAIL "FAIL-PHASE-control-refusal-lines-$hop" "none since $T0"
  done
  runtime_lines "$T0" >"$E2E/fail-runtime.jsonl"
  n="$(grep -c . "$E2E/fail-runtime.jsonl" | tr -d ' ')"
  expect_eq FAIL-PHASE-runtime-invocations 0 "${n:-0}" "demo agent invocation lines since $T0"
  audit_lines "$T0" '{ $.decision = "allowed" || $.decision = "exchanged" }' >"$E2E/fail-allowed.jsonl"
  n="$(grep -c . "$E2E/fail-allowed.jsonl" | tr -d ' ')"
  expect_eq FAIL-PHASE-allowed-or-exchanged-audit-lines 0 "${n:-0}" "audit lines of an allowed call since $T0"
  jq -r '[.hop,.reason] | @tsv' "$E2E/refused.jsonl" | sort | uniq -c | tee "$E2E/refusal-reasons.txt"
  # Control, after the counts above so it is not among them: the same call with a valid token pair gets data.
  call "$TOOL_URL" "$(mcp "$(listed reports_read)")" "$(bearer "$HOP1")"$'\n'"header = \"x-agent-token: $AGENT_T\""$'\n''header = "Accept: application/json, text/event-stream"'
  expect_has T0-control-valid-token-pair-gets-data 'rpt-' "$RESP"
  ;;
happy)
  T0="$(now_ms)"; RUNID="$(date +%H%M%S)"; CONVH="header = \"X-Conversation-Id: h-${RUNID}\""
  CALLS='{"calls":[{"tool":"reports_read","arguments":{}}]}'
  A_TOKEN="$(user_token a)"; B_TOKEN="$(user_token b)"
  # H1: the control. Forged headers are sent and must not arrive.
  agent_call H1 analyst/invocations "$CALLS" "$(bearer "$A_TOKEN")"$'\n'"$CONVH"$'\n''header = "x-amzn-bedrock-agentcore-runtime-session-id: forged-session-xxxxxxxxxxxxxxxxxxxxxxxxx"'$'\n''header = "x-amzn-bedrock-agentcore-runtime-custom-user-token: forged-user-token"'$'\n''header = "x-amzn-bedrock-agentcore-runtime-custom-agent-token: forged-agent-token"'
  expect_eq H1-status 200 "$STATUS" "${RESP:0:300}"
  expect_has H1-tenant-a-data 'rpt-a-001' "$RESP"
  expect_lacks H1-no-tenant-b-data 'rpt-b-001' "$RESP"
  agent_call H2 analyst/invocations "$CALLS" "$(bearer "$B_TOKEN")"$'\n'"$CONVH"
  expect_eq H2-status 200 "$STATUS" "${RESP:0:300}"
  expect_has H2-tenant-b-data 'rpt-b-001' "$RESP"
  expect_lacks H2-no-tenant-a-data 'rpt-a-001' "$RESP"
  # H3: the agent asks for tenant B's report with tenant A's token.
  agent_call H3 analyst/invocations '{"calls":[{"tool":"reports_read","arguments":{"tenant":"'"$(jq -r .tenantId "$E2E/b/context.json")"'"}}]}' "$(bearer "$A_TOKEN")"$'\n'"$CONVH"
  expect_lacks H3-no-tenant-b-data 'rpt-b-001' "$RESP"
  record PASS H3-observed "status $STATUS ${RESP:0:250}"
  # H4: a tool the agent does not declare, and an unlisted tool.
  agent_call H4 analyst/invocations '{"calls":[{"tool":"billing_read","arguments":{}}]}' "$(bearer "$A_TOKEN")"$'\n'"$CONVH"
  expect_eq H4-undeclared-tool-refused-by-agent 424 "$STATUS" "${RESP:0:200}"
  # H5: same conversation twice gives the same session id; another conversation another one.
  agent_call H5a analyst/invocations '{"calls":[]}' "$(bearer "$A_TOKEN")"$'\n'"header = \"X-Conversation-Id: conv-${RUNID}-1\""
  agent_call H5b analyst/invocations '{"calls":[]}' "$(bearer "$A_TOKEN")"$'\n'"header = \"X-Conversation-Id: conv-${RUNID}-1\""
  agent_call H5c analyst/invocations '{"calls":[]}' "$(bearer "$A_TOKEN")"$'\n'"header = \"X-Conversation-Id: conv-${RUNID}-2\""
  agent_call H5d analyst/invocations '{"calls":[]}' "$(bearer "$B_TOKEN")"$'\n'"header = \"X-Conversation-Id: conv-${RUNID}-1\""
  echo "waiting 60 s for log delivery"
  sleep 60
  runtime_lines "$T0" >"$E2E/happy-runtime.jsonl"
  [[ -s "$E2E/happy-runtime.jsonl" ]] || die H-runtime-lines "no runtime line since $T0"
  jq -r '[.session[0:12], (.userToken.count|tostring), (.userToken.jwtShape|tostring), (.agentToken.count|tostring), (.agentToken.jwtShape|tostring)] | @tsv' "$E2E/happy-runtime.jsonl" | tee "$E2E/happy-runtime.tsv"
  expect_eq H-runtime-lines 8 "$(grep -c . "$E2E/happy-runtime.jsonl" | tr -d ' ')" "calls that reached the Runtime: H1 H2 H3 H4 H5a-d"
  expect_eq H-tokens-once-jwt-shaped 0 "$(jq -r 'select(.userToken.count != 1 or .userToken.jwtShape != true or .agentToken.count != 1 or .agentToken.jwtShape != true)' "$E2E/happy-runtime.jsonl" | wc -l | tr -d ' ')" "lines whose token headers were not one JWT each"
  s() { jq -r '.session' "$E2E/happy-runtime.jsonl" | sed -n "${1}p"; }
  expect_eq H5-same-conversation-same-session "$(s 5)" "$(s 6)"
  [[ "$(s 5)" != "$(s 7)" ]] && record PASS H5-other-conversation-other-session || record FAIL H5-other-conversation-other-session
  [[ "$(s 5)" != "$(s 8)" ]] && record PASS H5-other-user-other-session || record FAIL H5-other-user-other-session
  audit_lines "$T0" '{ $.hop = "tool" && $.decision = "allowed" }' >"$E2E/tool-allowed.jsonl"
  jq -c '{hop,decision,tenant,agent,scope,user}' "$E2E/tool-allowed.jsonl" | sort | uniq -c | tee "$E2E/tool-allowed.txt"
  audit_lines "$T0" '{ $.hop = "tool" && $.decision = "refused" }' >"$E2E/tool-refused.jsonl"
  jq -c '{hop,decision,reason,tenant}' "$E2E/tool-refused.jsonl" | sort | uniq -c | tee "$E2E/tool-refused.txt"
  ;;
*) echo "usage: checks.sh fail|happy" >&2; exit 2 ;;
esac
