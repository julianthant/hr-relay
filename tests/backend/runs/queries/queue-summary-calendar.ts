import assert from "node:assert/strict";
import { queryActivitySummaries, visitActivitySummaryRange } from "../../../../src/backend/runs/queries/activity-summaries.js";
import { PACIFIC_TIME_ZONE } from "../../../../src/models/dashboard/search-calendar.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { activityDatePartAtInstant } from "../../../../src/rules/activity/activity-volume.js";
import { testAdmittedWorker } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { type foundationFixture, id, NOW } from "../../../support/helpers/database-foundation/fixtures.js";

type Fixture = Pick<Awaited<ReturnType<typeof foundationFixture>>, "db" | "run" | "clock" | "path">;

export function assertEnqueueBuckets(f: Fixture) {
  const enqueuedAt="2026-09-09T07:20:00.000Z";
  const queued=RunRecordSchema.parse({...f.run,
    envelope:{...f.run.envelope,runId:id(3200),itemId:id(3200),enqueuedAt},
    lifecycle:{state:"queued"},version:1,claimGeneration:0,createdAt:enqueuedAt,updatedAt:enqueuedAt});
  f.db.authority.runs.enqueue(queued);
  const claimTime="2026-09-09T08:20:00.000Z";
  const { workerId }=testAdmittedWorker(f.db,f.clock,{path:f.path,workflow:"person-lookup",poolIndex:2,browserSystems:["ucpath","crm"]});
  const claim=f.db.authority.runs.claimNext({workflow:"person-lookup",workerId,now:claimTime});
  assert.equal(claim.state,"claimed");

  const day=activityDatePartAtInstant(enqueuedAt,PACIFIC_TIME_ZONE);
  const report=queryActivitySummaries(f.db,{from:day,to:day,generatedAt:NOW},{descriptors:{resolve:()=>undefined},ledger:{foldActivityRange:()=>({systems:[]})}});
  const enqueueBucket=report.volume?.buckets.find(bucket=>Date.parse(bucket.start)<=Date.parse(enqueuedAt)&&Date.parse(enqueuedAt)<Date.parse(bucket.endExclusive));
  assert.equal(enqueueBucket?.runs,1);
  const claimBucket=report.volume?.buckets.find(bucket=>Date.parse(bucket.start)<=Date.parse(claimTime)&&Date.parse(claimTime)<Date.parse(bucket.endExclusive));
  assert.equal(claimBucket?.runs,0);
  assert.equal(report.volume?.coveredRuns,report.totalRuns);
  const mismatchTimeZone=activityDatePartAtInstant(enqueuedAt,"Etc/GMT+12")!==day?"Etc/GMT+12":"Pacific/Kiritimati";
  const mismatchDay=activityDatePartAtInstant(enqueuedAt,mismatchTimeZone);
  assert.notEqual(mismatchDay,day);
  assert.throws(()=>visitActivitySummaryRange(f.db,mismatchDay,mismatchDay,{ timeZone: mismatchTimeZone, visit: () => undefined }),
  /activity-summary-local-day-time-zone-mismatch/u);
}

export function assertPacificDay(f: Fixture) {
  const enqueuedAt="2026-09-09T03:00:00.000Z";
  f.db.authority.runs.enqueue(RunRecordSchema.parse({...f.run,
    envelope:{...f.run.envelope,runId:id(3250),itemId:id(3250),enqueuedAt},
    lifecycle:{state:"queued"},version:1,claimGeneration:0,createdAt:enqueuedAt,updatedAt:enqueuedAt}));
  assert.equal(f.db.dashboard.readRunSummaries().find(row=>row.runId===id(3250))?.localDay,"2026-09-08");
  const report=queryActivitySummaries(f.db,{from:"2026-09-08",to:"2026-09-08",generatedAt:NOW},
    {descriptors:{resolve:()=>undefined},ledger:{foldActivityRange:()=>({systems:[]})}});
  assert.equal(report.totalRuns,1);
  assert.deepEqual(report.days.map(day=>day.day),["2026-09-08"]);
  assert.equal(report.volume?.timeZone,"America/Los_Angeles");
  assert.equal(report.volume?.interval.start,"2026-09-08T00:00:00.000-07:00");
  assert.equal(report.volume?.buckets.find(bucket=>bucket.start==="2026-09-08T20:00:00.000-07:00")?.runs,1);
}

function seedTransitionDays(f: Fixture) {
  const enqueuedAt=[
    "2026-03-08T07:59:59.000Z",
    "2026-03-08T08:00:00.000Z",
    "2026-03-08T08:30:00.000Z",
    "2026-03-08T09:30:00.000Z",
    "2026-03-08T10:30:00.000Z",
    "2026-03-09T07:00:00.000Z",
    "2026-11-01T07:00:00.000Z",
    "2026-11-01T08:30:00.000Z",
    "2026-11-01T09:30:00.000Z",
    "2026-11-01T10:30:00.000Z",
    "2026-11-02T08:00:00.000Z",
  ];
  for(const [index,at] of enqueuedAt.entries()) {
    const queued=RunRecordSchema.parse({...f.run,
      envelope:{...f.run.envelope,runId:id(3300+index),itemId:id(3300+index),enqueuedAt:at},
      lifecycle:{state:"queued"},version:1,claimGeneration:0,createdAt:at,updatedAt:at});
    f.db.authority.runs.enqueue(queued);
  }
}

function assertSpringForward(spring: ReturnType<typeof queryActivitySummaries>) {
  assert.equal(spring.totalRuns,4);
  assert.equal(spring.volume?.granularity,"hourly");
  assert.equal(spring.volume?.buckets.length,23);
  assert.equal(spring.volume?.coveredRuns,spring.totalRuns);
  assert.equal(spring.volume?.buckets.find(bucket=>bucket.start==="2026-03-08T00:00:00.000-08:00")?.runs,2);
  assert.equal(spring.volume?.buckets.find(bucket=>bucket.start==="2026-03-08T01:00:00.000-08:00")?.runs,1);
  assert.equal(spring.volume?.buckets.find(bucket=>bucket.start==="2026-03-08T03:00:00.000-07:00")?.runs,1);
  assert.ok(!spring.volume?.buckets.some(bucket=>bucket.start.startsWith("2026-03-08T02:")));
}

export function assertDaylightSavingDays(f: Fixture) {
  seedTransitionDays(f);

  const read=(day:string)=>queryActivitySummaries(f.db,{from:day,to:day,generatedAt:NOW},
    {descriptors:{resolve:()=>undefined},ledger:{foldActivityRange:()=>({systems:[]})}});

  const spring=read("2026-03-08");
  assertSpringForward(spring);

  const fall=read("2026-11-01");
  const repeated=fall.volume?.buckets.filter(bucket=>bucket.start.startsWith("2026-11-01T01:00:00"))??[];
  assert.equal(fall.totalRuns,4);
  assert.equal(fall.volume?.buckets.length,25);
  assert.equal(fall.volume?.coveredRuns,fall.totalRuns);
  assert.deepEqual(repeated.map(bucket=>[bucket.start,bucket.runs]),[
    ["2026-11-01T01:00:00.000-07:00",1],
    ["2026-11-01T01:00:00.000-08:00",1],
  ]);

  const nextDay=read("2026-03-09");
  assert.equal(nextDay.totalRuns,1);
  assert.equal(nextDay.volume?.buckets.find(bucket=>bucket.start==="2026-03-09T00:00:00.000-07:00")?.runs,1);

  const knownZero=read("2026-03-10");
  assert.equal(knownZero.totalRuns,0);
  assert.equal(knownZero.volume?.state,"complete");
  assert.equal(knownZero.volume?.coveredRuns,0);
  assert.ok(knownZero.volume?.buckets.every(bucket=>bucket.runs===0));
}
