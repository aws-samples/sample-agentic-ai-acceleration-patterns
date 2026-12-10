<!-- Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved. -->
<!-- SPDX-License-Identifier: MIT-0 -->
# ADR-0009: Let each meter set its aggregate period

- Status: Accepted
- Date: 2026-12-09
- Deciders: Dave Roberts (SA)
- Amends: [0003-recount-each-hour-from-the-raw-store](0003-recount-each-hour-from-the-raw-store.md)

## Context
Usage is totalled per hour. Billing systems differ: a token meter may bill
per 5 minutes, a request meter per hour. The hour is in the table keys,
the S3 prefixes, the API (`/hours`, `Hour`), the recount, the lease and the
close timers. Decision drivers: one deployment must serve meters with
different periods; the default must stay byte-compatible; the recount,
fence and close logic must not change.

## Options considered
### Option 1: One period for the whole deployment
A deploy-time setting. Simple, but one deployment cannot mix a 5-minute
token meter with an hourly request meter.

### Option 2: A period per meter, every period a divisor of an hour
`periodMinutes` on the meter version. The hour stays the unit of storage,
recount, lease and close; only the grouping and the usage record key use
the period. Because a period never spans two hours, `UNIQUE_COUNT`, dedupe
and the close rule keep working.

### Option 3: A period per meter, any length including a day
Needs a recount over many hours, and a roll-up cannot serve `UNIQUE_COUNT`.
Rebuilds the close and lease model.

## Decision
Option 2, with `periodMinutes` one of 1, 5, 10, 15, 20, 30, 60, default 60.
It is part of the meter version, so a change starts at the next whole hour
(P-6). A 60-minute period keeps the key `YYYY-MM-DDTHH`, so existing
records, `recordId`s and sink idempotency keys do not change. Shorter
periods use `YYYY-MM-DDTHH:MM`. The status resource is renamed from
`/hours` to `/periods` (`GetPeriod`, `ListPeriods`, `PeriodSummary`,
`PeriodStatus`, member `period`), a breaking change made while the sample
has no users (decided 2026-12-09). Its key is still an hour key, the unit
the recount counts: a shorter period is counted inside its hour, so
`/periods/{period}` takes only a 60-minute key. Job and usage ranges and
`effectiveFrom` keep the `Hour` type. `UsageRecorded` gains `period` and
`periodMinutes`; `kind` keeps the value `HOURLY`.

## Consequences
Easier: mixed billing cadences in one deployment; no migration. Harder: a
1-minute meter writes up to 60 records per tenant and hour, so sink,
outbox and cost figures scale with it; the README lists the multiplier.
Periods longer than an hour need a new decision (spec §7, item 3).
Held in place by tests: `test/period.test.ts` pins the period key of
every allowed length, the key and record id of a 60-minute meter, the
reading of a record stored before periods existed, and the usage sort
range; `test/recount.test.ts` pins a 15-minute meter and an hourly meter
in one hour; the integ run reads a sub-hour record back.
