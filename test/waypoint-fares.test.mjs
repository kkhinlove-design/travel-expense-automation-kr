import assert from "node:assert/strict";
import test from "node:test";

import { findFareRouteWarning, findWaypointFareMatch, findWaypointFareWarning } from "../lib/travel-fare-matching.js";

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

test("warns when a leg matches a narrower preset place", () => {
  const airport = [
    { origin: "전주", destination: "익산", outbound_fare: 3_500, return_fare: 3_500, scope: "global" },
    { origin: "익산", destination: "인천공항", outbound_fare: 30_000, return_fare: 30_000, scope: "global" },
  ];
  const warning = findWaypointFareWarning(trip(["익산"], { destination: "인천" }), airport);
  assert.equal(warning?.presetLocation, "인천공항");
  assert.equal(findWaypointFareWarning(trip([{ id: "a", name: "익산" }]), presets), null);
});

test("flags a leg whose fare is not registered for the travel date", () => {
  const dated = [
    { origin: "전주", destination: "익산", outbound_fare: 4_000, return_fare: 4_000, effective_from: "2026-10-01" },
    { origin: "익산", destination: "서울", outbound_fare: 14_700, return_fare: 14_700, effective_from: "0001-01-01", effective_until: "2026-10-01" },
  ];
  const match = findWaypointFareMatch(trip(["익산"]), dated);
  assert.equal(match.complete, false);
  assert.deepEqual(match.missing.map((leg) => leg.unavailableDate), [true]);
});

test("warns when only the return date matches a narrower preset place", () => {
  const dated = [
    { origin: "전주", destination: "익산", outbound_fare: 3_700, return_fare: 3_700, effective_from: "0001-01-01" },
    { origin: "익산", destination: "인천", outbound_fare: 20_000, return_fare: 20_000, effective_from: "0001-01-01", effective_until: "2026-10-01" },
    { origin: "익산", destination: "인천공항", outbound_fare: 30_000, return_fare: 30_000, effective_from: "2026-10-01" },
  ];
  const overnight = { destination: "인천", startAt: "2026-09-30T09:00", endAt: "2026-10-01T18:00" };
  assert.equal(findWaypointFareWarning(trip(["익산"], overnight), dated)?.presetLocation, "인천공항");
  assert.equal(findFareRouteWarning(trip([], { ...overnight, origin: "익산" }), dated)?.presetLocation, "인천공항");
});

test("uses a fare typed for a leg that has no preset and mirrors one direction", () => {
  const withManual = trip(["정읍"], { waypointLegFares: { "전주>정읍": { outbound: 5_000 }, "정읍>서울 (방문기관)": { outbound: 20_000, return: 21_000 } } });
  const match = findWaypointFareMatch(withManual, presets);
  assert.equal(match.complete, true);
  assert.equal(match.outbound, 25_000);
  assert.equal(match.return, 26_000);
  assert.deepEqual(match.rows.map((row) => row.source), ["manual", "manual"]);
});

test("keeps the preset for a leg even when a typed fare exists, and still reports unfilled legs", () => {
  const partly = trip(["익산"], { waypointLegFares: { "전주>익산": { outbound: 99_999 } } });
  assert.equal(findWaypointFareMatch(partly, presets).outbound, 20_500);
  const unfilled = findWaypointFareMatch(trip(["정읍"], { waypointLegFares: { "전주>정읍": { outbound: 5_000 } } }), presets);
  assert.equal(unfilled.complete, false);
  assert.deepEqual(unfilled.missing.map((leg) => leg.key), ["정읍>서울 (방문기관)"]);
});

test("typed fare fills only the direction whose date has no preset", () => {
  const dated = [
    { origin: "전주", destination: "익산", outbound_fare: 3_700, return_fare: 3_700, effective_from: "0001-01-01" },
    { origin: "익산", destination: "서울", outbound_fare: 14_700, return_fare: 14_700, effective_from: "0001-01-01", effective_until: "2026-10-01" },
  ];
  const overnight = { startAt: "2026-09-30T09:00", endAt: "2026-10-01T18:00", waypointLegFares: { "익산>서울 (방문기관)": { outbound: 99_000, return: 16_000 } } };
  const match = findWaypointFareMatch(trip(["익산"], overnight), dated);
  assert.equal(match.complete, true);
  assert.equal(match.outbound, 3_700 + 14_700);
  assert.equal(match.return, 3_700 + 16_000);
  assert.deepEqual([match.rows[1].outboundSource, match.rows[1].returnSource], ["preset", "manual"]);
});

test("does not sum leg fares for a corporate car or a local trip", () => {
  const typed = { waypointLegFares: { "전주>정읍": { outbound: 5_000 }, "정읍>서울 (방문기관)": { outbound: 20_000 } } };
  assert.equal(findWaypointFareMatch(trip(["정읍"], { ...typed, transportType: "corporate" }), presets).rows.length, 0);
  assert.equal(findWaypointFareMatch(trip(["정읍"], { ...typed, tripScope: "local" }), presets).complete, false);
});

test("does not copy a hidden typed fare into the direction left blank", () => {
  const dated = [
    { origin: "전주", destination: "익산", outbound_fare: 3_700, return_fare: 3_700, effective_from: "0001-01-01" },
    { origin: "익산", destination: "서울", outbound_fare: 14_700, return_fare: 14_700, effective_from: "0001-01-01", effective_until: "2026-10-01" },
  ];
  const overnight = { startAt: "2026-09-30T09:00", endAt: "2026-10-01T18:00", waypointLegFares: { "익산>서울 (방문기관)": { outbound: 99_000 } } };
  const match = findWaypointFareMatch(trip(["익산"], overnight), dated);
  assert.equal(match.complete, false);
  assert.equal(match.rows[1].returnSource, "missing");
});
