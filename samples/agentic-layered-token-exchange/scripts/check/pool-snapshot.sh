#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# Writes what the deployed check must leave as found: the producer pool, its
# app clients, its resource servers, its domain and its user count, with every
# timestamp removed, to $1 (a file). Compare two snapshots with diff.
#
#   scripts/check/pool-snapshot.sh /tmp/lte-check/pool-before.json
#
# AWS_REGION and the credentials come from the environment.

set -euo pipefail
OUT="${1:?usage: pool-snapshot.sh FILE}"
: "${AWS_REGION:?Set AWS_REGION}"
POOL_ID="$(aws ssm get-parameter --name /application-plane/shared/identity/userPoolId --query Parameter.Value --output text)"

strip='walk(if type == "object" then del(.CreationDate, .LastModifiedDate, .CreationDateTime) else . end)'

pool="$(aws cognito-idp describe-user-pool --user-pool-id "$POOL_ID" --output json | jq -S "$strip")"
domain_name="$(jq -r '.UserPool.Domain // empty' <<<"$pool")"
if [[ -n "$domain_name" ]]; then
  domain="$(aws cognito-idp describe-user-pool-domain --domain "$domain_name" --output json | jq -S "$strip")"
else
  domain='null'
fi
servers="$(aws cognito-idp list-resource-servers --user-pool-id "$POOL_ID" --max-results 50 --output json | jq -S "$strip")"
clients='[]'
for id in $(aws cognito-idp list-user-pool-clients --user-pool-id "$POOL_ID" --max-results 60 --query 'UserPoolClients[].ClientId' --output text); do
  one="$(aws cognito-idp describe-user-pool-client --user-pool-id "$POOL_ID" --client-id "$id" --output json | jq -S "$strip | del(.UserPoolClient.ClientSecret)")"
  clients="$(jq -c --argjson one "$one" '. + [$one]' <<<"$clients")"
done
users="$(aws cognito-idp list-users --user-pool-id "$POOL_ID" --query 'length(Users)' --output text)"

jq -S -n --argjson pool "$pool" --argjson domain "$domain" --argjson servers "$servers" \
  --argjson clients "$clients" --argjson users "$users" \
  '{pool: $pool, domain: $domain, resourceServers: $servers, clients: ($clients | sort_by(.UserPoolClient.ClientId)), userCount: $users}' >"$OUT"
echo "snapshot written: ${OUT} ($(jq -c '{clients: (.clients | length), resourceServers: (.resourceServers.ResourceServers | length), domain: (.pool.UserPool.Domain // null), userCount}' "$OUT"))"
