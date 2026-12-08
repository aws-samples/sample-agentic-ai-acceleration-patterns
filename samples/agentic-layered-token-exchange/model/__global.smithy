// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

$version: "2.0"

// Operation names use the AWS lifecycle verbs, plus the one non-lifecycle verb
// this sample needs: Invoke (docs/sample-standard.md §4.2). DANGER makes a bad
// name fail `smithy build`.
metadata validators = [
    {
        name: "StandardOperationVerb"
        severity: "DANGER"
        configuration: {
            verbs: ["Create", "Get", "Update", "Delete", "List", "Put", "Invoke"]
            suggestAlternatives: {
                Read: ["Get"]
                Fetch: ["Get"]
                Describe: ["Get"]
                Add: ["Create"]
                Remove: ["Delete"]
            }
        }
    }
]

namespace layeredtokenexchange

// ---------------------------------------------------------------------------
// Errors of the agent ingress (spec §5.1). 401 is the Lambda authorizer's
// answer and never reaches the operation, so it is not modelled.
// ---------------------------------------------------------------------------

/// The body is not valid, or a call names a tool the deployment does not declare.
@error("client")
@httpError(400)
structure BadRequestError {
    @required
    message: String
}

/// The token is not a sign-in token, names no tenant or more than one, lacks a
/// scope the agent needs, or the agent is not declared. The message never
/// carries token content.
@error("client")
@httpError(403)
structure ForbiddenError {
    @required
    message: String
}

/// The stage throttle, or Cognito, refused the exchange for rate.
@error("client")
@httpError(429)
@retryable(throttling: true)
structure TooManyRequestsError {
    @required
    message: String

    /// Seconds to wait before retrying.
    @httpHeader("Retry-After")
    retryAfterSeconds: Integer
}

/// Cognito or the agent failed.
@error("server")
@httpError(502)
structure UpstreamError {
    @required
    message: String
}
