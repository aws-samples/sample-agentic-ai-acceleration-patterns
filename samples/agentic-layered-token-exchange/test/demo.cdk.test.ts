// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * The demo stack (specification §6.4, ADR-0009): the managed login domain
 * version 2, the construct, and exactly one published parameter.
 */

import { App, Validations } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks } from 'cdk-nag';
import {
  DEMO_TENANT_IDS,
  IDENTITY_PARAMETER_PREFIX,
  LAYERED_PARAMETER_NAME,
  LayeredTokenExchangeDemoStack,
} from '../src/demo-stack';

function synth(props: Record<string, unknown> = {}): { template: Template; stack: LayeredTokenExchangeDemoStack } {
  const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const stack = new LayeredTokenExchangeDemoStack(app, 'Demo', {
    env: { account: '111122223333', region: 'us-west-2' },
    ...props,
  });
  return { template: Template.fromStack(stack), stack };
}

describe('demo stack', () => {
  it('publishes exactly one parameter, the documented one', () => {
    const { template } = synth();
    template.resourceCountIs('AWS::SSM::Parameter', 1);
    template.hasResourceProperties('AWS::SSM::Parameter', { Name: LAYERED_PARAMETER_NAME, Type: 'String' });
  });

  it('holds the interface document of specification 6.4', () => {
    const { template } = synth();
    const params = template.findResources('AWS::SSM::Parameter');
    const value = JSON.stringify(Object.values(params)[0].Properties.Value).replace(/\\/g, '');
    for (const key of ['version', 'agentGatewayUrl', 'toolGatewayUrl', 'audience', 'toolScopes', 'agentIngressClientId', 'toolIngressClientId', 'auditLogGroupNames']) {
      expect(value).toContain(`"${key}"`);
    }
  });

  it('creates the managed login domain, version 2, on the producer pool', () => {
    const { template, stack } = synth();
    template.resourceCountIs('AWS::Cognito::UserPoolDomain', 1);
    template.hasResourceProperties('AWS::Cognito::UserPoolDomain', {
      ManagedLoginVersion: 2,
      Domain: Match.stringLikeRegexp('^lte[0-9a-f]{16}$'),
    });
    expect(stack.loginDomainHost).toMatch(/^lte[0-9a-f]{16}\.auth\.us-west-2\.amazoncognito\.com$/);
  });

  it('reads the pool and the sign-in client from the producer parameters at deploy time', () => {
    const { template } = synth();
    const parameters = template.toJSON().Parameters as Record<string, { Default: string }>;
    const defaults = Object.values(parameters).map((p) => p.Default);
    expect(defaults).toContain(`${IDENTITY_PARAMETER_PREFIX}/userPoolId`);
    expect(defaults).toContain(`${IDENTITY_PARAMETER_PREFIX}/appClientId`);
  });

  it('keeps the demo records under the two tenant ids, which are valid ULIDs', () => {
    expect(DEMO_TENANT_IDS.A).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(DEMO_TENANT_IDS.B).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    const { template } = synth();
    const fns = template.findResources('AWS::Lambda::Function');
    const withIds = Object.values(fns).filter((f) => JSON.stringify(f.Properties.Environment ?? {}).includes('DEMO_TENANT_IDS'));
    expect(withIds).toHaveLength(2);
  });

  it('passes the same domain prefix for the same environment and another for another account', () => {
    expect(synth().stack.loginDomainHost).toBe(synth().stack.loginDomainHost);
    const other = synth({ env: { account: '444455556666', region: 'us-west-2' } });
    expect(other.stack.loginDomainHost).not.toBe(synth().stack.loginDomainHost);
  });

  it('passes cdk-nag', () => {
    const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
    Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true, writeSuppressionsToCloudFormation: true }));
    new LayeredTokenExchangeDemoStack(app, 'Demo', { env: { account: '111122223333', region: 'us-west-2' } });
    expect(() => app.synth()).not.toThrow();
  });
});
