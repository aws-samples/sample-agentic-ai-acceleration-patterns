// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { App, Validations } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { LayeredTokenExchangeDemoStack } from './demo-stack';

/**
 * The demo app (specification §6.4): one stack on the pool of a `tenant-identity`
 * `shared-pool` deployment in the same account and Region. The pool and the
 * sign-in client are read from that deployment's parameters when the stack is
 * deployed, so a synth needs no lookup. `scripts/demo.sh` deploys and removes it.
 */
const app = new App();

// Security linting (cdk-nag v3): every construct is evaluated against the AWS
// Solutions rule pack at synth time. Findings fail synthesis; each intentional
// deviation is acknowledged inside the construct that causes it, with a reason
// that says what the wildcard or managed policy still allows and cites the
// threat-model entry. writeSuppressionsToCloudFormation copies each
// acknowledgment into the synthesised templates.
Validations.of(app).addPlugins(
  new AwsSolutionsChecks(app, { verbose: true, writeSuppressionsToCloudFormation: true }),
);

new LayeredTokenExchangeDemoStack(app, 'LayeredTokenExchangeDemo', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
app.synth();
