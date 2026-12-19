import { test } from "node:test";
import assert from "node:assert/strict";
import { stationAccess, stationMode, stationModes } from "./station.js";

test("only single station scopes map to a station mode", () => {
  for (const mode of stationModes) assert.equal(stationMode("station:" + mode), mode);
  for (const scope of ["station:*", "station:self station:manned", "station:", "attendance", undefined]) assert.equal(stationMode(scope), undefined);
});

test("stations cannot operate the live desk or manage other devices", () => {
  for (const mode of stationModes) {
    assert.ok(stationAccess(mode, "GET", "/membership/apiKeys/station"));
    for (const path of [
      "/membership/apiKeys/stations",
      "/attendance/visits/station",
      "/attendance/visits/move",
      "/attendance/visits/correct",
      "/attendance/checkin/page",
      "/attendance/checkin/broadcast",
      "/membership/people"
    ]) {
      for (const method of ["GET", "POST", "DELETE"]) assert.equal(stationAccess(mode, method, path), false);
    }
  }
});

test("only assisted stations allow both check-in and checkout", () => {
  for (const mode of stationModes) {
    assert.equal(stationAccess(mode, "POST", "/attendance/visits/checkout"), mode !== "self");
    assert.equal(stationAccess(mode, "GET", "/membership/householdPickup/abc"), mode !== "self");
    assert.equal(stationAccess(mode, "POST", "/attendance/visits/checkin"), mode !== "checkout");
    assert.equal(stationAccess(mode, "POST", "/membership/people/stationGuest"), mode !== "checkout");
  }
});
