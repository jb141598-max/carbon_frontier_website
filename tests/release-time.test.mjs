import {test} from "node:test";
import assert from "node:assert/strict";
import {instants,wallTime,nz,pacific} from "../release-time.mjs";

test("Pacific time converts to the next day in Auckland across seasons",()=>{
  for(const [input,utc,local] of [
    ["2027-01-10T12:00","2027-01-10T20:00Z","2027-01-11T09:00"],
    ["2027-07-10T12:00","2027-07-10T19:00Z","2027-07-11T07:00"],
    ["2027-03-20T12:00","2027-03-20T19:00Z","2027-03-21T08:00"]
  ]) {
    const t=Date.parse(utc)/1000;
    assert.deepEqual(instants(input,pacific),[t]);
    assert.equal(wallTime(t,nz),local);
    assert.deepEqual(instants(local,nz),[t]);
  }
});

test("clock jumps reject skipped minutes and expose both occurrences of a repeated minute",()=>{
  for(const [zone,gap,fold] of [[nz,"2027-09-26T02:30","2027-04-04T02:30"],
    [pacific,"2027-03-14T02:30","2027-11-07T01:30"]]) {
    assert.deepEqual(instants(gap,zone),[]);
    const times=instants(fold,zone);
    assert.equal(times.length,2);
    assert.equal(times[1]-times[0],3600);
    for(const t of times) assert.equal(wallTime(t,zone),fold);
  }
});

test("midnight and fractional offsets work independently of the browser zone",()=>{
  assert.deepEqual(instants("2027-01-01T00:00","Asia/Kathmandu"),[Date.parse("2026-12-31T18:15Z")/1000]);
  assert.deepEqual(instants("2027-01-01T00:00","UTC"),[Date.parse("2027-01-01T00:00Z")/1000]);
  assert.deepEqual(instants("",nz),[]);
  assert.deepEqual(instants("2027-02-30T16:00",nz),[]);
});
