#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
#
# Prints the claim names and the non-credential claim values of the smoke
# token (decoded, not verified). Never prints the token.
set -euo pipefail
SMOKE_DIR="${SMOKE_DIR:-/tmp/lte-smoke}"
payload="$(cut -d. -f2 <"$SMOKE_DIR/token" | tr '_-' '/+')"
while (( ${#payload} % 4 )); do payload+='='; done
base64 -d <<<"$payload" | jq -c 'del(.jti, .sub, .username)'
