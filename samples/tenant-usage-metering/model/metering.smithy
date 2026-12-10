// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

$version: "2.0"

namespace tenantusagemetering

use aws.auth#sigv4
use aws.protocols#restJson1
use smithy.framework#ValidationException

/// The tenant usage metering service (spec §5). Every operation is
/// IAM-authorised; which principals may call which route is the API's
/// resource policy (spec §3.2).
@restJson1
@sigv4(name: "execute-api")
service TenantUsageMeteringService {
    version: "2026-11-18"
    operations: [
        PutUsageEvents
        GetUsage
        ListUsage
        StartRecount
        StartReadmission
        StartIngestRedrive
        StartSinkRedrive
        StartResendBlocked
    ]
    resources: [
        Meter
        Sink
        Emitter
        TenantBinding
        MeteringPeriod
        Job
    ]
    errors: [
        ValidationException
        ValidationError
        ConflictException
        AccessDeniedException
        ThrottlingException
        InternalServerError
    ]
}

// ---------------------------------------------------------------------------
// Usage events (spec §4.8, §5)
// ---------------------------------------------------------------------------

/// The events of one batch, 1 to 100. Each member is free JSON, so the
/// deserialiser never fails a batch for one event: the function checks each
/// event and refuses a bad one alone, as `BAD_SHAPE` or `BAD_TIME` (spec
/// P-8). An event is an object with these string members (spec §4.8):
/// - `eventId`: a ULID or a lowercase UUID, reused on every resend;
/// - `tenantId`: a tenant bound to the calling emitter;
/// - `meterId`: `[a-z0-9_.-]{1,64}`, a meter in effect at the event's hour;
/// - `value`: a non-negative decimal, at most 12 integer and 6 fractional
///   digits; `COUNT` ignores it, `UNIQUE_COUNT` treats it as a string;
/// - `time`: ISO 8601 UTC with `Z`, kept as the emitter sent it;
/// - `dimensions` (optional): an object of at most 10 keys
///   `[A-Za-z0-9_.-]{1,64}` with string values up to 256 characters, and no
///   personal data (spec §6.1).
/// A member of another JSON type, or an unknown member, is `BAD_SHAPE`. The
/// service adds the emitter's identity; a body field never names it (P-2).
/// Sparse, so a `null` entry reaches the function and is `BAD_SHAPE`.
@sparse
@length(min: 1, max: 100)
list UsageEventList {
    member: Document
}

/// One result per event, in request order. `eventId` echoes the event's
/// id when it was a string; match on position, not on the id.
structure UsageEventResult {
    eventId: String

    @required
    result: EventResult

    reason: RefusalReason
}

list UsageEventResultList {
    member: UsageEventResult
}

/// Sends up to 100 usage events from a registered emitter. 200 with one
/// result per event, in request order; a caller that is not a registered
/// emitter gets 403.
@http(method: "POST", uri: "/usage-events", code: 200)
operation PutUsageEvents {
    input := {
        @required
        events: UsageEventList
    }
    output := {
        @required
        results: UsageEventResultList
    }
    errors: [
        PayloadTooLargeException
    ]
}

// ---------------------------------------------------------------------------
// Meters (spec §4.1, ADR-0004)
// ---------------------------------------------------------------------------

resource Meter {
    identifiers: {
        meterId: MeterId
    }
    read: GetMeter
    update: UpdateMeter
    delete: DeleteMeter
    list: ListMeters
    operations: [
        CreateMeter
    ]
}

@length(max: 100)
list ApplicationIdList {
    member: ApplicationId
}

structure MeterVersion {
    @required
    meterId: MeterId

    @required
    version: Integer

    @required
    unit: MeterUnit

    @required
    rule: SumRule

    @required
    periodMinutes: PeriodMinutes

    allowedApplications: ApplicationIdList

    @required
    effectiveFrom: Hour

    @required
    status: MeterStatus

    @required
    createdBy: String

    @required
    createdAt: IsoTimestamp
}

@length(min: 1, max: 32)
string MeterUnit

list MeterVersionList {
    member: MeterVersion
}

/// Creates a meter. `effectiveFrom` defaults to the next whole hour and may
/// name an earlier one inside the recount window (spec §4.1). Not
/// idempotent: a repeat is a 409 `ALREADY_EXISTS`.
@http(method: "POST", uri: "/meters", code: 201)
operation CreateMeter {
    input := {
        @required
        meterId: MeterId

        @required
        unit: MeterUnit

        @required
        rule: SumRule

        /// Defaults to 60.
        periodMinutes: PeriodMinutes

        allowedApplications: ApplicationIdList

        effectiveFrom: Hour
    }
    output := {
        @required
        meter: MeterVersion
    }
    errors: [
        ConflictException
    ]
}

/// The current version; with `versions=ALL`, every version too.
@readonly
@http(method: "GET", uri: "/meters/{meterId}")
operation GetMeter {
    input := {
        @required
        @httpLabel
        meterId: MeterId

        @httpQuery("versions")
        versions: MeterVersionsView
    }
    output := {
        @required
        meter: MeterVersion

        versions: MeterVersionList
    }
    errors: [
        ResourceNotFoundException
    ]
}

enum MeterVersionsView {
    CURRENT
    ALL
}

/// Writes a new version that counts from the next whole hour (spec P-6).
/// An absent member keeps its value; `allowedApplications: []` means all.
@http(method: "PATCH", uri: "/meters/{meterId}", code: 200)
operation UpdateMeter {
    input := {
        @required
        @httpLabel
        meterId: MeterId

        unit: MeterUnit

        rule: SumRule

        /// Absent keeps the current value.
        periodMinutes: PeriodMinutes

        allowedApplications: ApplicationIdList
    }
    output := {
        @required
        meter: MeterVersion
    }
    errors: [
        ResourceNotFoundException
        ConflictException
    ]
}

/// Retires the meter from the next whole hour; versions are kept.
@idempotent
@http(method: "DELETE", uri: "/meters/{meterId}", code: 200)
operation DeleteMeter {
    input := {
        @required
        @httpLabel
        meterId: MeterId
    }
    output := {
        @required
        meter: MeterVersion
    }
    errors: [
        ResourceNotFoundException
    ]
}

@readonly
@paginated(inputToken: "nextToken", outputToken: "nextToken", pageSize: "maxResults", items: "meters")
@http(method: "GET", uri: "/meters")
operation ListMeters {
    input := {
        @httpQuery("nextToken")
        nextToken: PaginationToken

        @httpQuery("maxResults")
        maxResults: PageSize
    }
    output := {
        @required
        meters: MeterVersionList

        nextToken: PaginationToken
    }
}

// ---------------------------------------------------------------------------
// Sinks (spec §4.4)
// ---------------------------------------------------------------------------

resource Sink {
    identifiers: {
        sinkId: SinkId
    }
    read: GetSink
    update: UpdateSink
    delete: DeleteSink
    list: ListSinks
    operations: [
        CreateSink
    ]
}

/// Where a target field takes its value from.
union MappingSource {
    /// A usage record field (spec §4.7).
    recordField: FieldName

    /// A meter field (spec §4.1).
    meterField: FieldName

    constant: MappingConstant
}

@pattern("^[A-Za-z][A-Za-z0-9_]{0,63}$")
string FieldName

@length(min: 0, max: 256)
string MappingConstant

@length(max: 50)
map FieldMapping {
    key: FieldName
    value: MappingSource
}

/// An HTTPS endpoint, or for `S3_EXPORT` a key prefix in the export bucket.
@length(min: 1, max: 2048)
string SinkEndpoint

/// A Secrets Manager name under `<fleet>/metering/sinks/` (spec §4.4).
@pattern("^[A-Za-z0-9/_+=.@-]{1,512}$")
string SecretName

@length(max: 100)
list MeterIdList {
    member: MeterId
}

structure SinkSummary {
    @required
    sinkId: SinkId

    @required
    type: SinkType

    @required
    enabled: Boolean

    @required
    endpoint: SinkEndpoint

    /// `HTTP` only.
    auth: SinkAuth

    secretName: SecretName

    mapping: FieldMapping

    meters: MeterIdList

    @required
    createdBy: String

    @required
    createdAt: IsoTimestamp
}

list SinkSummaryList {
    member: SinkSummary
}

/// Not idempotent: a repeat is a 409 `ALREADY_EXISTS`. `CreateSink` and
/// `UpdateSink` refuse a `secretName` outside `<fleet>/metering/sinks/`
/// with a `ValidationError` (spec §4.4). An `HTTP` sink's `auth` is set
/// here only (default `SECRET`); an `AWS_IAM` sink takes no `secretName`,
/// and its endpoint must be a Lambda function URL or an API Gateway host.
@http(method: "POST", uri: "/sinks", code: 201)
operation CreateSink {
    input := {
        @required
        sinkId: SinkId

        @required
        type: SinkType

        @required
        enabled: Boolean

        @required
        endpoint: SinkEndpoint

        auth: SinkAuth

        secretName: SecretName

        mapping: FieldMapping

        meters: MeterIdList
    }
    output := {
        @required
        sink: SinkSummary
    }
    errors: [
        ConflictException
    ]
}

@readonly
@http(method: "GET", uri: "/sinks/{sinkId}")
operation GetSink {
    input := {
        @required
        @httpLabel
        sinkId: SinkId
    }
    output := {
        @required
        sink: SinkSummary
    }
    errors: [
        ResourceNotFoundException
    ]
}

/// An absent member keeps its value; `meters: []` means all, and
/// `mapping: {}` clears the mapping. `secretName` cannot be cleared: a
/// `SECRET` sink always has one. `auth` cannot change after create.
@http(method: "PATCH", uri: "/sinks/{sinkId}", code: 200)
operation UpdateSink {
    input := {
        @required
        @httpLabel
        sinkId: SinkId

        enabled: Boolean

        endpoint: SinkEndpoint

        secretName: SecretName

        mapping: FieldMapping

        meters: MeterIdList
    }
    output := {
        @required
        sink: SinkSummary
    }
    errors: [
        ResourceNotFoundException
    ]
}

@idempotent
@http(method: "DELETE", uri: "/sinks/{sinkId}", code: 204)
operation DeleteSink {
    input := {
        @required
        @httpLabel
        sinkId: SinkId
    }
    output := {}
    errors: [
        ResourceNotFoundException
    ]
}

@readonly
@paginated(inputToken: "nextToken", outputToken: "nextToken", pageSize: "maxResults", items: "sinks")
@http(method: "GET", uri: "/sinks")
operation ListSinks {
    input := {
        @httpQuery("nextToken")
        nextToken: PaginationToken

        @httpQuery("maxResults")
        maxResults: PageSize
    }
    output := {
        @required
        sinks: SinkSummaryList

        nextToken: PaginationToken
    }
}

// ---------------------------------------------------------------------------
// Registrations (spec §3.4, §4.2, §4.3). Idempotent: hooks run again.
// ---------------------------------------------------------------------------

/// The control plane's ids for the operation that made a registration.
@mixin
structure ControlPlaneTrace {
    @length(min: 1, max: 128)
    controlPlaneExecutionId: String

    @length(min: 1, max: 256)
    controlPlaneOperatorId: String
}

/// The same ids, sent as headers on the `DELETE` registrations.
@mixin
structure ControlPlaneTraceHeaders {
    @httpHeader("X-Control-Plane-Execution-Id")
    @length(min: 1, max: 128)
    controlPlaneExecutionId: String

    @httpHeader("X-Control-Plane-Operator-Id")
    @length(min: 1, max: 256)
    controlPlaneOperatorId: String
}

structure Interval {
    @required
    activeFrom: IsoTimestamp

    @required
    closedAt: IsoTimestamp

    closedByExecutionId: String

    closedByOperatorId: String
}

list IntervalList {
    member: Interval
}

resource Emitter {
    identifiers: {
        emitterId: EmitterId
    }
    put: PutEmitter
    read: GetEmitter
    delete: DeleteEmitter
    list: ListEmitters
}

structure EmitterSummary with [ControlPlaneTrace] {
    @required
    emitterId: EmitterId

    @required
    applicationId: ApplicationId

    @required
    accountId: AccountId

    @required
    roleName: String

    @required
    status: RegistrationStatus

    @required
    activeFrom: IsoTimestamp

    closedAt: IsoTimestamp

    closesAt: IsoTimestamp

    /// The control plane's ids for the delete that closed it.
    closedByExecutionId: String

    closedByOperatorId: String

    intervals: IntervalList

    @required
    createdBy: String

    @required
    createdAt: IsoTimestamp
}

list EmitterSummaryList {
    member: EmitterSummary
}

/// Registers the emitter role `<fleet>-ue-<emitterId>`. 409
/// `ACCOUNT_NOT_ALLOWED` in a subscriber account or the metering account
/// (ADR-0006); 409 `PLACEMENT_MISMATCH` for a known emitter with another
/// account or application.
@idempotent
@http(method: "PUT", uri: "/emitters/{emitterId}", code: 200)
operation PutEmitter {
    input := with [ControlPlaneTrace] {
        @required
        @httpLabel
        emitterId: EmitterId

        @required
        applicationId: ApplicationId

        @required
        accountId: AccountId
    }
    output := {
        @required
        emitter: EmitterSummary
    }
    errors: [
        ConflictException
    ]
}

@readonly
@http(method: "GET", uri: "/emitters/{emitterId}")
operation GetEmitter {
    input := {
        @required
        @httpLabel
        emitterId: EmitterId
    }
    output := {
        @required
        emitter: EmitterSummary
    }
    errors: [
        ResourceNotFoundException
    ]
}

/// Moves the emitter to `CLOSING`; succeeds on a missing or closing item.
@idempotent
@http(method: "DELETE", uri: "/emitters/{emitterId}", code: 200)
operation DeleteEmitter {
    input := with [ControlPlaneTraceHeaders] {
        @required
        @httpLabel
        emitterId: EmitterId
    }
    output := {
        emitter: EmitterSummary
    }
}

@readonly
@paginated(inputToken: "nextToken", outputToken: "nextToken", pageSize: "maxResults", items: "emitters")
@http(method: "GET", uri: "/emitters")
operation ListEmitters {
    input := {
        @httpQuery("nextToken")
        nextToken: PaginationToken

        @httpQuery("maxResults")
        maxResults: PageSize
    }
    output := {
        @required
        emitters: EmitterSummaryList

        nextToken: PaginationToken
    }
}

resource TenantBinding {
    identifiers: {
        emitterId: EmitterId
        tenantId: TenantId
    }
    put: PutTenantBinding
    read: GetTenantBinding
    delete: DeleteTenantBinding
    list: ListTenantBindings
}

structure TenantBindingSummary with [ControlPlaneTrace] {
    @required
    emitterId: EmitterId

    @required
    tenantId: TenantId

    @required
    applicationId: ApplicationId

    billingAccount: BillingAccount

    @required
    status: RegistrationStatus

    @required
    activeFrom: IsoTimestamp

    closedAt: IsoTimestamp

    closesAt: IsoTimestamp

    /// The control plane's ids for the delete that closed it.
    closedByExecutionId: String

    closedByOperatorId: String

    intervals: IntervalList

    @required
    createdBy: String

    @required
    createdAt: IsoTimestamp
}

list TenantBindingSummaryList {
    member: TenantBindingSummary
}

/// Binds a tenant to an emitter. 409 `PLACEMENT_MISMATCH` when the emitter
/// is not registered, not `ACTIVE`, or of another application. An absent
/// `billingAccount` keeps the stored one. A newly set billing account
/// starts a `RESEND_BLOCKED` job for the tenant and application (spec
/// §4.7), returned as `resendJobId`.
@idempotent
@http(method: "PUT", uri: "/emitters/{emitterId}/tenants/{tenantId}", code: 200)
operation PutTenantBinding {
    input := with [ControlPlaneTrace] {
        @required
        @httpLabel
        emitterId: EmitterId

        @required
        @httpLabel
        tenantId: TenantId

        @required
        applicationId: ApplicationId

        billingAccount: BillingAccount
    }
    output := {
        @required
        binding: TenantBindingSummary

        resendJobId: JobId
    }
}

@readonly
@http(method: "GET", uri: "/emitters/{emitterId}/tenants/{tenantId}")
operation GetTenantBinding {
    input := {
        @required
        @httpLabel
        emitterId: EmitterId

        @required
        @httpLabel
        tenantId: TenantId
    }
    output := {
        @required
        binding: TenantBindingSummary
    }
    errors: [
        ResourceNotFoundException
    ]
}

/// Moves the binding to `CLOSING`; succeeds on a missing or closing item.
@idempotent
@http(method: "DELETE", uri: "/emitters/{emitterId}/tenants/{tenantId}", code: 200)
operation DeleteTenantBinding {
    input := with [ControlPlaneTraceHeaders] {
        @required
        @httpLabel
        emitterId: EmitterId

        @required
        @httpLabel
        tenantId: TenantId
    }
    output := {
        binding: TenantBindingSummary
    }
}

@readonly
@paginated(inputToken: "nextToken", outputToken: "nextToken", pageSize: "maxResults", items: "bindings")
@http(method: "GET", uri: "/emitters/{emitterId}/tenants")
operation ListTenantBindings {
    input := {
        @required
        @httpLabel
        emitterId: EmitterId

        @httpQuery("nextToken")
        nextToken: PaginationToken

        @httpQuery("maxResults")
        maxResults: PageSize
    }
    output := {
        @required
        bindings: TenantBindingSummaryList

        nextToken: PaginationToken
    }
}

// ---------------------------------------------------------------------------
// Usage records (spec §4.7)
// ---------------------------------------------------------------------------

structure UsageRecord {
    @required
    recordId: String

    @required
    kind: RecordKind

    @required
    tenantId: TenantId

    @required
    applicationId: ApplicationId

    @required
    meterId: MeterId

    @required
    meterVersion: Integer

    /// The hour that holds the period.
    @required
    hour: Hour

    /// The start of the period; equal to `hour` for a 60-minute period.
    @required
    period: Period

    @required
    periodMinutes: PeriodMinutes

    @required
    seq: Integer

    @required
    revision: Integer

    @required
    quantity: Quantity

    @required
    total: Quantity

    /// Below 2^53 (JavaScript safe integers).
    @required
    eventCount: Long

    billingAccount: BillingAccount

    sinks: SinkDeliveries
}

structure SinkDelivery {
    @required
    status: DeliveryStatus

    reason: String
}

map SinkDeliveries {
    key: SinkId
    value: SinkDelivery
}

list UsageRecordList {
    member: UsageRecord
}

/// `from` and `to` inclusive, at most 744 hours apart (400 otherwise).
@readonly
@paginated(inputToken: "nextToken", outputToken: "nextToken", pageSize: "maxResults", items: "records")
@http(method: "GET", uri: "/tenants/{tenantId}/applications/{applicationId}/meters/{meterId}/usage")
operation GetUsage {
    input := {
        @required
        @httpLabel
        tenantId: TenantId

        @required
        @httpLabel
        applicationId: ApplicationId

        @required
        @httpLabel
        meterId: MeterId

        @required
        @httpQuery("from")
        from: Hour

        @required
        @httpQuery("to")
        to: Hour

        @httpQuery("nextToken")
        nextToken: PaginationToken

        @httpQuery("maxResults")
        maxResults: PageSize
    }
    output := {
        @required
        records: UsageRecordList

        nextToken: PaginationToken
    }
}

/// `from` and `to` inclusive, at most 744 hours apart (400 otherwise).
@readonly
@paginated(inputToken: "nextToken", outputToken: "nextToken", pageSize: "maxResults", items: "records")
@http(method: "GET", uri: "/tenants/{tenantId}/applications/{applicationId}/usage")
operation ListUsage {
    input := {
        @required
        @httpLabel
        tenantId: TenantId

        @required
        @httpLabel
        applicationId: ApplicationId

        @required
        @httpQuery("from")
        from: Hour

        @required
        @httpQuery("to")
        to: Hour

        @httpQuery("nextToken")
        nextToken: PaginationToken

        @httpQuery("maxResults")
        maxResults: PageSize
    }
    output := {
        @required
        records: UsageRecordList

        nextToken: PaginationToken
    }
}

// ---------------------------------------------------------------------------
// Periods (spec §4.5)
// ---------------------------------------------------------------------------

/// The unit the recount counts, tracks and closes. Its key is an hour key
/// (`YYYY-MM-DDTHH`), the 60-minute period; a shorter period of a meter is
/// counted inside its hour (spec §4.1, ADR-0009).
resource MeteringPeriod {
    identifiers: {
        period: Hour
    }
    read: GetPeriod
    list: ListPeriods
}

structure PeriodSummary {
    @required
    period: Hour

    @required
    status: PeriodStatus

    /// Below 2^53 (JavaScript safe integers).
    @required
    generation: Long

    countedGeneration: Long

    countedAt: IsoTimestamp

    @required
    attempts: Integer
}

list PeriodSummaryList {
    member: PeriodSummary
}

/// Reads one counted period. The path value is an hour key, the unit the
/// recount counts, even for a meter with a shorter period.
@readonly
@http(method: "GET", uri: "/periods/{period}")
operation GetPeriod {
    input := {
        @required
        @httpLabel
        period: Hour
    }
    output := {
        @required
        periodSummary: PeriodSummary
    }
    errors: [
        ResourceNotFoundException
    ]
}

/// The periods that are not `CLOSED`. Each is an hour key, the unit the
/// recount counts, even for a meter with a shorter period.
@readonly
@paginated(inputToken: "nextToken", outputToken: "nextToken", pageSize: "maxResults", items: "periods")
@http(method: "GET", uri: "/periods")
operation ListPeriods {
    input := {
        @httpQuery("nextToken")
        nextToken: PaginationToken

        @httpQuery("maxResults")
        maxResults: PageSize
    }
    output := {
        @required
        periods: PeriodSummaryList

        nextToken: PaginationToken
    }
}

// ---------------------------------------------------------------------------
// Jobs (spec §4.6)
// ---------------------------------------------------------------------------

resource Job {
    identifiers: {
        jobId: JobId
    }
    read: GetJob
    list: ListJobs
}

/// Counts stay below 2^53 (JavaScript safe integers).
structure JobCounts {
    @required
    processed: Long

    @required
    admitted: Long

    @required
    refused: Long

    @required
    redriven: Long
}

structure JobSummary {
    @required
    jobId: JobId

    @required
    kind: JobKind

    @required
    status: JobStatus

    @required
    counts: JobCounts

    /// The job's inputs (spec §4.6).
    from: Hour

    to: Hour

    reason: ReadmittableReason

    sinkId: SinkId

    tenantId: TenantId

    applicationId: ApplicationId

    /// Why the job `FAILED`.
    statusReason: String

    @required
    createdBy: String

    @required
    createdAt: IsoTimestamp

    @required
    updatedAt: IsoTimestamp
}

list JobSummaryList {
    member: JobSummary
}

/// Both bounds inclusive; at most 744 hours (31 days) apart.
@mixin
structure HourRange {
    @required
    from: Hour

    @required
    to: Hour
}

/// Recounts each hour in range; 409 when the whole range is `CLOSED` or
/// within 60 minutes of its close.
@http(method: "POST", uri: "/jobs/recount", code: 202)
operation StartRecount {
    input := with [HourRange] {}
    output := {
        @required
        job: JobSummary
    }
    errors: [
        ConflictException
    ]
}

@http(method: "POST", uri: "/jobs/readmission", code: 202)
operation StartReadmission {
    input := with [HourRange] {
        reason: ReadmittableReason
    }
    output := {
        @required
        job: JobSummary
    }
}

@http(method: "POST", uri: "/jobs/ingest-redrive", code: 202)
operation StartIngestRedrive {
    input := {}
    output := {
        @required
        job: JobSummary
    }
}

/// Sends a sink's `FAILED` deliveries again, or with an hour range every
/// record of the range (a backfill). `from` and `to` come together or not
/// at all (400 otherwise), inclusive, at most 744 hours apart.
@http(method: "POST", uri: "/jobs/sink-redrive", code: 202)
operation StartSinkRedrive {
    input := {
        @required
        sinkId: SinkId

        from: Hour

        to: Hour
    }
    output := {
        @required
        job: JobSummary
    }
    errors: [
        ResourceNotFoundException
    ]
}

@http(method: "POST", uri: "/jobs/resend-blocked", code: 202)
operation StartResendBlocked {
    input := {
        @required
        tenantId: TenantId

        @required
        applicationId: ApplicationId
    }
    output := {
        @required
        job: JobSummary
    }
}

@readonly
@http(method: "GET", uri: "/jobs/{jobId}")
operation GetJob {
    input := {
        @required
        @httpLabel
        jobId: JobId
    }
    output := {
        @required
        job: JobSummary
    }
    errors: [
        ResourceNotFoundException
    ]
}

@readonly
@paginated(inputToken: "nextToken", outputToken: "nextToken", pageSize: "maxResults", items: "jobs")
@http(method: "GET", uri: "/jobs")
operation ListJobs {
    input := {
        @httpQuery("nextToken")
        nextToken: PaginationToken

        @httpQuery("maxResults")
        maxResults: PageSize
    }
    output := {
        @required
        jobs: JobSummaryList

        nextToken: PaginationToken
    }
}
