// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * cdk-nag `AwsSolutionsChecks`: the construct, with the demo tool functions and
 * one and two agents, raises no unacknowledged error, and every acknowledgment
 * carries a reason that cites a threat-model entry or an ADR.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { App, Stack, Validations } from 'aws-cdk-lib';
import { UserPool } from 'aws-cdk-lib/aws-cognito';
import { AwsSolutionsChecks } from 'cdk-nag';
import { DemoToolFunction, LayeredTokenExchange } from '../src';

function build(): App {
  const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
  Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true, writeSuppressionsToCloudFormation: true }));
  const stack = new Stack(app, 'Nag');
  new LayeredTokenExchange(stack, 'Tx', {
    userPool: {
      pool: UserPool.fromUserPoolId(stack, 'Pool', 'eu-central-1_example'),
      managedLoginDomain: 'example-prefix.auth.eu-central-1.amazoncognito.com',
    },
    signInClientIds: ['signinclient1'],
    tools: [
      { name: 'reports_read', scope: 'reports.read', target: new DemoToolFunction(stack, 'Reports', { name: 'reports_read' }) },
      { name: 'billing_read', scope: 'billing.read', target: new DemoToolFunction(stack, 'Billing', { name: 'billing_read' }) },
    ],
    agents: [
      { name: 'analyst', tools: ['reports_read', 'billing_read'] },
      { name: 'reader', tools: ['reports_read'] },
    ],
  });
  return app;
}

describe('cdk-nag', () => {
  it('passes for the construct with two agents', () => {
    expect(() => build().synth()).not.toThrow();
  });

  it('acknowledges each wildcard with a reason that cites a threat or an ADR', () => {
    const app = build();
    const template = app.synth().getStackByName('Nag').template as unknown;
    const reasons: string[] = [];
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) {node.forEach(walk);} else if (node !== null && typeof node === 'object') {
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          if (k === 'reason' && typeof v === 'string') reasons.push(v);
          else walk(v);
        }
      }
    };
    walk(template);
    const wildcard = reasons.filter((r) => /still allows/.test(r));
    expect(wildcard.length).toBeGreaterThanOrEqual(4);
    for (const reason of wildcard) expect(reason).toMatch(/threat-model T-\d+|adr\/\d+/);

    // Every T- or M- id a reason cites must exist in threat-model.md.
    const model = readFileSync(join(__dirname, '..', 'threat-model.md'), 'utf8');
    const cited = new Set(reasons.flatMap((r) => r.match(/\b[TM]-\d+\b/g) ?? []));
    expect(cited.size).toBeGreaterThan(0);
    for (const id of cited) {
      const row = id.startsWith('T-') ? new RegExp(`^\\| ${id} \\|`, 'm') : new RegExp(`\\b${id}:`);
      expect({ id, found: row.test(model) }).toEqual({ id, found: true });
    }
  });
});
