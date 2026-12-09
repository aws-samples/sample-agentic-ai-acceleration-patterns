#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# Shared helpers of the live end-to-end run (scripts/e2e). Sourced.
# Never prints a token or a secret.
#
# Throwaway-account harness: every script in scripts/e2e deploys or destroys
# real stacks. Run it only in a non-production test account. It prints the
# account and Region it runs in, and stops when E2E_EXPECTED_ACCOUNT is set and
# differs from the caller's account.

E2E="${E2E:-/tmp/lte-e2e}"
: "${AWS_REGION:?Set AWS_REGION}"
STACK=LteE2E
# Throwaway-account harness: it deploys and destroys real stacks and lowers a
# Lambda's reserved concurrency. Account check: the caller's account and Region
# are printed, and when E2E_EXPECTED_ACCOUNT is set the run stops unless the
# caller's account equals it.
CALLER_ACCOUNT="$(aws sts get-caller-identity --query Account --output text)" || { echo "no AWS credentials" >&2; exit 1; }
echo "account ${CALLER_ACCOUNT}, Region ${AWS_REGION}" >&2
if [[ -n "${E2E_EXPECTED_ACCOUNT:-}" && "$E2E_EXPECTED_ACCOUNT" != "$CALLER_ACCOUNT" ]]; then
  echo "refusing: the caller's account is not E2E_EXPECTED_ACCOUNT" >&2
  exit 1
fi
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SAMPLE="$(cd "$HERE/../.." && pwd)"
RESULTS="$E2E/results.tsv"
umask 077
mkdir -p "$E2E/a" "$E2E/b"
[[ -O "$E2E" && ! -L "$E2E" ]] || { echo "refusing $E2E: not a directory owned by the caller" >&2; exit 1; }
chmod 700 "$E2E"
BODY_FILE="$E2E/body.tmp"
REQ_FILE="$E2E/req.tmp"

record() { # PASS|FAIL name detail
  printf '%s\t%s\t%s\t%s\n' "$(date +%H:%M:%S)" "$1" "$2" "${3:-}" | tee -a "$RESULTS"
}
expect_eq() { # name expected actual detail
  if [[ "$2" == "$3" ]]; then record PASS "$1" "${4:-$3}"; else record FAIL "$1" "expected $2, got $3 ${4:-}"; fi
}
expect_has() { # name needle haystack
  if grep -q -- "$2" <<<"$3"; then record PASS "$1" "has $2"; else record FAIL "$1" "missing $2 in: ${3:0:200}"; fi
}
expect_lacks() { # name needle haystack
  if grep -q -- "$2" <<<"$3"; then record FAIL "$1" "found $2 in: ${3:0:200}"; else record PASS "$1" "no $2"; fi
}

out() { aws cloudformation describe-stacks --stack-name "$STACK" \
  --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
secret_arn() {
  aws cloudformation list-stack-resources --stack-name "$STACK" \
    --query "StackResourceSummaries[?ResourceType=='AWS::SecretsManager::Secret' && contains(LogicalResourceId, '$1')].PhysicalResourceId | [0]" --output text
}
credentials() { aws secretsmanager get-secret-value --secret-id "$1" --query SecretString --output text | jq -r '.client_id, .client_secret'; }
token_endpoint() { printf 'https://%s/oauth2/token' "$(cat "$E2E/domain")"; }

form_token() { # SECRET_LOGICAL_ID (form body in REQ_FILE) -> access token or empty
  local arn id secret
  arn="$(secret_arn "$1")"
  { read -r id; read -r secret; } < <(credentials "$arn")
  curl -s -X POST --data-binary "@$REQ_FILE" -H 'Content-Type: application/x-www-form-urlencoded' \
    --config - "$(token_endpoint)" <<<"user = \"${id}:${secret}\"" | jq -r '.access_token // empty'
}
agent_token() {
  printf 'grant_type=client_credentials&scope=agent%%2Finvoke' >"$REQ_FILE"
  form_token AgentAnalystSecret
}
user_token() { # a|b
  CHECK_DIR="$E2E/$1" "$SAMPLE/scripts/check/producer.sh" token >/dev/null
  cat "$E2E/$1/token"
}
hop1_token() { # a|b : the user's token swapped by the agent-ingress client, as the interceptor does
  local actor subject
  actor="$(agent_token)"
  subject="$(user_token "$1")"
  jq -rn --arg s "$subject" --arg a "$actor" '[
    "grant_type=urn:ietf:params:oauth:grant-type:token-exchange",
    "subject_token=" + $s, "subject_token_type=urn:ietf:params:oauth:token-type:access_token",
    "actor_token=" + $a, "actor_token_type=urn:ietf:params:oauth:token-type:access_token",
    "audience=tools", "scope=tools%2Freports-read"] | join("&")' >"$REQ_FILE"
  form_token AgentIngressSecret
}

# call URL BODY CONFIG : POST with the curl config lines in CONFIG; sets STATUS, RESP (head of body)
call() {
  printf '%s' "$2" >"$REQ_FILE"
  STATUS="$(curl -s -o "$BODY_FILE" -w '%{http_code}' --max-time 120 -X POST --config - \
    -H 'Content-Type: application/json' --data-binary "@$REQ_FILE" "$1" <<<"$3" || true)"
  RESP="$(head -c 600 "$BODY_FILE" | tr '\t\n' '  ')"
}
bearer() { printf 'header = "Authorization: Bearer %s"' "$1"; }
