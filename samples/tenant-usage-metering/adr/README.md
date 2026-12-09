<!-- Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved. -->
<!-- SPDX-License-Identifier: MIT-0 -->
# Decisions

| Number | Title | Status | Date | Amends / Amended by |
| --- | --- | --- | --- | --- |
| [0001](0001-admit-usage-by-signature-and-control-plane-placement.md) | Admit usage by the caller's signature and the control plane's placement | Accepted | 2026-11-18 |  |
| [0002](0002-route-checked-events-through-a-custom-event-bus.md) | Route checked usage events through an EventBridge Custom Event Bus to Firehose | Accepted | 2026-11-18 |  |
| [0003](0003-recount-each-hour-from-the-raw-store.md) | Recount each hour from the raw store and dedupe on (applicationId, tenantId, eventId) | Accepted | 2026-11-18 | Amended by [0009](0009-let-each-meter-set-its-aggregate-period.md) |
| [0004](0004-keep-meters-and-sink-mappings-in-a-run-time-catalog.md) | Keep meters and sink mappings in a run-time catalog | Accepted | 2026-11-18 |  |
| [0005](0005-keep-billing-events-off-the-telemetry-path.md) | Keep billing events off the telemetry path | Accepted | 2026-11-18 |  |
| [0006](0006-publish-a-subscriber-construct-with-a-dead-letter-queue.md) | Publish a subscriber construct that always has a dead-letter queue | Accepted | 2026-11-18 |  |
| [0007](0007-sign-http-sink-deliveries-with-the-dispatcher-role.md) | Offer SigV4 with the dispatcher's role as an HTTP sink auth mode | Accepted | 2026-11-19 |  |
| [0008](0008-key-registrations-by-emitter-not-cell.md) | Key registrations by emitter, not by cell | Accepted | 2026-11-20 |  |
| [0009](0009-let-each-meter-set-its-aggregate-period.md) | Let each meter set its aggregate period | Accepted | 2026-12-09 | Amends [0003](0003-recount-each-hour-from-the-raw-store.md) |
