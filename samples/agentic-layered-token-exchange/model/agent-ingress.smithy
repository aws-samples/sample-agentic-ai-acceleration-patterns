// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

$version: "2.0"

namespace layeredtokenexchange

use aws.apigateway#authorizer
use aws.apigateway#authorizers
use aws.apigateway#integration
use aws.apigateway#requestValidator
use aws.protocols#restJson1
use smithy.framework#ValidationException

/// The agent ingress (spec §5.1, R-7): the one door a tenant user calls. A
/// Lambda authorizer verifies the sign-in access token (a Cognito authorizer
/// cannot check the client of an access token); the ingress function then
/// exchanges it for a hop-1 token and invokes the agent.
@title("Agentic Layered Token Exchange - Agent Ingress")
@restJson1
@httpApiKeyAuth(name: "Authorization", in: "header")
@authorizers(
    "ingress-authorizer": {
        scheme: "smithy.api#httpApiKeyAuth"
        type: "token"
        uri: "PLACEHOLDER"
        identitySource: "method.request.header.Authorization"
        // Only a well-formed `Bearer <jwt>` header reaches the authorizer;
        // API Gateway answers 401 to anything else without an invocation.
        identityValidationExpression: "^Bearer [A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$"
        // Caching off: every call re-verifies the token, so a signed-out
        // user stops at once.
        resultTtlInSeconds: 0
    }
)
@authorizer("ingress-authorizer")
@integration(type: "aws_proxy", httpMethod: "POST", uri: "PLACEHOLDER")
@requestValidator("full")
service AgentIngressService {
    version: "2026-12-08"
    operations: [
        InvokeAgent
    ]
    errors: [
        ValidationException
        BadRequestError
        ForbiddenError
        TooManyRequestsError
        UpstreamError
    ]
}

/// The name of a declared agent.
@pattern("^[a-z][a-z0-9-]{0,31}$")
string AgentName

/// The name of a declared tool, as the tool gateway lists it.
@pattern("^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")
string ToolName

/// One tool call the agent is asked to make.
structure ToolCall {
    @required
    tool: ToolName

    /// The arguments of the call. The tool validates them.
    arguments: Document
}

/// At most 10 calls per invocation: an invocation costs one exchange at the
/// ingress and one per distinct tool (spec P-8).
@length(min: 1, max: 10)
list ToolCallList {
    member: ToolCall
}

/// How one call ended.
enum ToolCallStatus {
    OK = "ok"
    REFUSED = "refused"
}

/// The result of one call. A refusal carries a short reason and never token
/// content (spec §5.2).
structure ToolCallResult {
    @required
    tool: ToolName

    @required
    status: ToolCallStatus

    output: Document

    reason: String
}

list ToolCallResultList {
    member: ToolCallResult
}

/// Runs the named agent for the caller's tenant. The tenant and the user come
/// from the verified token, never from the request.
@http(method: "POST", uri: "/agents/{agent}/invoke", code: 200)
operation InvokeAgent {
    input := {
        @required
        @httpLabel
        agent: AgentName

        @required
        calls: ToolCallList
    }

    output := {
        @required
        results: ToolCallResultList
    }

    errors: [
        ValidationException
        BadRequestError
        ForbiddenError
        TooManyRequestsError
        UpstreamError
    ]
}
