// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { CfnRuntimeProps } from 'aws-cdk-lib/aws-bedrockagentcore';
import { AGENT_TOKEN_HEADER, USER_TOKEN_HEADER } from '../shared/types';

/**
 * The one place that decides how an agent Runtime is configured (spec R-8).
 * The sample's own Runtimes and the integration test's test-only Runtimes are
 * both built from it, so a test-only Runtime cannot differ from the sample's
 * in a way that matters to the gateway or the resource policy.
 */

/** The platform version of the Runtime, as reported in spike S-6. */
export const RUNTIME_PLATFORM_VERSION = 'V2';

/**
 * The request header allowlist: exactly the two custom token headers. The
 * session id header is not on the list and still arrives (S-6); the allowlist
 * takes at most 20 entries.
 */
export const RUNTIME_HEADER_ALLOWLIST: readonly string[] = [USER_TOKEN_HEADER, AGENT_TOKEN_HEADER];

/** The service's pattern for a Runtime name. */
const RUNTIME_NAME = /^[a-zA-Z][a-zA-Z0-9_]{0,47}$/;

export interface RuntimePropsInput {
  /** The Runtime's name: a letter, then letters, digits and underscores, at most 48 characters. */
  readonly name: string;
  /** The container image URI. The image must be linux/arm64. */
  readonly containerUri: string;
  /** The Runtime's execution role ARN. */
  readonly roleArn: string;
  readonly description?: string;
  /** Environment variables of the container. Never put a secret or a token here. */
  readonly environment?: Readonly<Record<string, string>>;
}

/**
 * The CloudFormation properties of an agent Runtime: a container image, HTTP
 * protocol, public network mode, platform version V2, the two-header
 * allowlist, and IAM inbound auth (no `authorizerConfiguration`, so a bearer
 * token is refused and the resource policy of R-15 decides who may invoke).
 */
export function runtimeProps(input: RuntimePropsInput): CfnRuntimeProps {
  if (!RUNTIME_NAME.test(input.name)) {
    throw new Error(`Runtime name '${input.name}' does not match ${RUNTIME_NAME.source}`);
  }
  return {
    agentRuntimeName: input.name,
    description: input.description,
    agentRuntimeArtifact: { containerConfiguration: { containerUri: input.containerUri } },
    roleArn: input.roleArn,
    protocolConfiguration: 'HTTP',
    networkConfiguration: { networkMode: 'PUBLIC' },
    platformVersion: RUNTIME_PLATFORM_VERSION,
    requestHeaderConfiguration: { requestHeaderAllowlist: [...RUNTIME_HEADER_ALLOWLIST] },
    environmentVariables: input.environment === undefined ? undefined : { ...input.environment },
  };
}
