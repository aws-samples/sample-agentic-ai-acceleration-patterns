// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { Construct } from 'constructs';
import { AgentIngress } from './agent-ingress/agent-ingress';
import { ExchangeIdentity } from './identity/exchange-identity';
import { LayeredTokenExchangeProps, resolveConfig } from './props';
import { ToolApi } from './tool-gateway/tool-api';
import { ToolGateway } from './tool-gateway/tool-gateway';
import { ToolInterceptor } from './tool-gateway/interceptor';
import { validateProps } from './validation';

/**
 * The pattern as one construct (spec §3, §6.4): drop it onto a user pool you
 * own and get an agent ingress, a tool gateway and the identity resources that
 * swap the user's token at each boundary.
 *
 * Wiring order, which is also the dependency order:
 * identity, then the tools' API, the interceptor and the gateway (folder
 * `src/tool-gateway/`), then the agent ingress (folder `src/agent-ingress/`),
 * which needs the gateway's URL. Each sub-construct receives plain outputs of
 * the earlier ones, never the construct itself.
 */
export class LayeredTokenExchange extends Construct {
  /** Base URL of the agent ingress. */
  public readonly agentIngressUrl: string;
  /** MCP endpoint of the tool gateway. */
  public readonly toolGatewayUrl: string;
  /** Client id of the agent-ingress exchanging client. */
  public readonly agentIngressClientId: string;
  /** Client id of the tool-ingress exchanging client: the `client_id` of every tool token. */
  public readonly toolIngressClientId: string;
  /** Names of the log groups the components write audit lines to. */
  public readonly auditLogGroupNames: readonly string[];

  public constructor(scope: Construct, id: string, props: LayeredTokenExchangeProps) {
    super(scope, id);
    validateProps(props);
    const config = resolveConfig(props);

    const identity = new ExchangeIdentity(this, 'Identity', { userPool: props.userPool, config });

    const toolApi = new ToolApi(this, 'ToolApi', { identity, config });
    const interceptor = new ToolInterceptor(this, 'Interceptor', { identity, config });
    const gateway = new ToolGateway(this, 'ToolGateway', { identity, config, toolApi, interceptor });
    const ingress = new AgentIngress(this, 'AgentIngress', { identity, config, toolGateway: gateway });

    this.agentIngressUrl = ingress.url;
    this.toolGatewayUrl = gateway.url;
    this.agentIngressClientId = identity.agentIngressClient.clientId;
    this.toolIngressClientId = identity.toolIngressClient.clientId;
    this.auditLogGroupNames = [
      ...ingress.auditLogGroupNames,
      ...interceptor.auditLogGroupNames,
      ...gateway.auditLogGroupNames,
      ...toolApi.auditLogGroupNames,
    ];
  }
}
