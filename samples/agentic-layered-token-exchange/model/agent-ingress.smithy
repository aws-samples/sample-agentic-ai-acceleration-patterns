// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

$version: "2.0"

namespace layeredtokenexchange

use aws.protocols#restJson1
use smithy.framework#ValidationException

/// The agent gateway's API (spec §5.1, R-7): the one door a tenant user calls.
/// The gateway's own JWT authorizer checks the sign-in access token, the agent
/// interceptor exchanges it for a hop-1 token and invokes the agent's Runtime.
/// The gateway is an AgentCore Gateway, not an API Gateway, so the model holds
/// no API Gateway trait; the bearer token travels in the `Authorization`
/// header.
@title("Agentic Layered Token Exchange - Agent Gateway")
@restJson1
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

/// The name of a declared agent: lower-case letters and digits in words
/// separated by single hyphens, starting with a letter, at most 32 characters.
/// It is also the agent gateway's target name (open-questions Q-10).
@length(min: 1, max: 32)
@pattern("^[a-z][a-z0-9]*(-[a-z0-9]+)*$")
string AgentName

/// A conversation id (spec R-16).
@pattern("^[A-Za-z0-9_-]{1,64}$")
string ConversationId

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
@http(method: "POST", uri: "/{agent}/invocations", code: 200)
operation InvokeAgent {
    input := {
        @required
        @httpLabel
        agent: AgentName

        /// Names one conversation of the caller with this agent. Absent means
        /// `default`. It is part of the Runtime session id (spec R-16).
        @httpHeader("X-Conversation-Id")
        conversationId: ConversationId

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
