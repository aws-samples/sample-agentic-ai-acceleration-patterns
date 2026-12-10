#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# The managed login domain (version 2) that the deployed check adds to the
# producer's pool, and removes after the check.
#
#   scripts/check/domain.sh up      create it and wait until it is ACTIVE; writes the host to $CHECK_DIR/domain
#   scripts/check/domain.sh down    delete it
#
# Needs $CHECK_DIR/context.json (producer.sh up) and AWS_REGION.

set -euo pipefail
CMD="${1:?usage: domain.sh up|down}"
CHECK_DIR="${CHECK_DIR:-/tmp/lte-check}"
: "${AWS_REGION:?Set AWS_REGION}"
POOL_ID="$(aws ssm get-parameter --name /application-plane/shared/identity/userPoolId --query Parameter.Value --output text)"

case "$CMD" in
  up)
    PREFIX="ltechk$(date +%s)"
    aws cognito-idp create-user-pool-domain --user-pool-id "$POOL_ID" --domain "$PREFIX" --managed-login-version 2 >/dev/null
    printf '%s' "${PREFIX}.auth.${AWS_REGION}.amazoncognito.com" >"$CHECK_DIR/domain"
    printf '%s' "$PREFIX" >"$CHECK_DIR/domain-prefix"
    for _ in $(seq 1 60); do
      status="$(aws cognito-idp describe-user-pool-domain --domain "$PREFIX" --query DomainDescription.Status --output text)"
      [[ "$status" == ACTIVE ]] && break
      sleep 5
    done
    echo "domain $(cat "$CHECK_DIR/domain") status ${status}"
    [[ "$status" == ACTIVE ]] || { echo "the domain is not ACTIVE after 5 minutes: run domain.sh down" >&2; exit 1; }
    ;;
  down)
    PREFIX="$(cat "$CHECK_DIR/domain-prefix")"
    aws cognito-idp delete-user-pool-domain --user-pool-id "$POOL_ID" --domain "$PREFIX"
    echo "domain ${PREFIX} deleted"
    ;;
  *)
    echo "usage: domain.sh up|down" >&2
    exit 2
    ;;
esac
