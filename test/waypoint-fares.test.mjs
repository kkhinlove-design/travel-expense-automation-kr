import assert from "node:assert/strict";
import test from "node:test";

import { findWaypointFareMatch } from "../lib/travel-fare-matching.js";

const presets = [
  { origin: "전주", destination: "익산", outbound_fare: 3_500, return_fare: 3_600, scope: "global" },
  { origin: "익산", destination: "서울", outbound_fare: 17_000, return_fare: 17_200, scope: "global" },
  { origin: "전주", destination: "서울", outbound_fare: 23_900, return_fare: 23_900, scope: "global" },
];
const trip = (waypoints, extra = {}) => ({
  transportType: "public", tripScope: "domestic", origin: "전주", destination: "서울 (방문기관)",
  startAt: "2026-12-08T09:00", endAt: "2026-12-08T18:00", waypoints, ...extra,
});

test("sums preset fares leg by leg when a waypoint is set", () => {
  const match = findWaypointFareMatch(trip([{ id: "a", name: "익산터미널" }]), presets);
  assert.equal(match.complete, true);
  assert.equal(match.legs.length, 2);
  assert.equal(match.outbound, 20_500);
  assert.equal(match.return, 20_800);
});

test("reports the leg without a preset instead of a partial sum", () => {
  const match = findWaypointFareMatch(trip(["정읍"]), presets);
  assert.equal(match.complete, false);
  assert.deepEqual(match.missing.map((leg) => `${leg.origin}>${leg.destination}`), ["전주>정읍", "정읍>서울 (방문기관)"]);
});

test("does nothing without a named waypoint", () => {
  assert.equal(findWaypointFareMatch(trip([{ id: "a", name: " " }]), presets).complete, false);
  assert.equal(findWaypointFareMatch(trip([]), presets).legs.length, 0);
});
