import { fareDate, fareEffectiveDate } from "./fare-dates.js";

function normalizedFareLocation(value) {
  return String(value || "")
    .normalize("NFKC")
    .replace(/[()]/g, " ")
    .replace(/전라북도|전북특별자치도|전북|특별자치도|특별시|광역시/g, " ")
    .replace(/(?:시외|고속)?버스터미널|여객터미널|터미널|기차역|철도역|역(?=\s|$)/g, " ")
    .replace(/(전주|군산|익산|정읍|남원|김제|완주|진안|무주|장수|임실|순창|고창|부안)(?:시|군)(?=\s|$)/g, "$1")
    .toLocaleLowerCase("ko-KR")
    .replace(/[^0-9a-z가-힣]+/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function fareRouteWords(value) {
  return normalizedFareLocation(value)
    .split(" ")
    .map((word) => word.trim())
    .filter((word) => word.length >= 2);
}

export function fareLocationMatchScore(left, right) {
  const leftNormalized = normalizedFareLocation(left);
  const rightNormalized = normalizedFareLocation(right);
  if (!leftNormalized || !rightNormalized) return 0;
  if (leftNormalized === rightNormalized) return 1_000 + leftNormalized.length;

  const leftWords = fareRouteWords(left);
  const rightWords = fareRouteWords(right);
  let best = 0;
  leftWords.forEach((leftWord) => {
    rightWords.forEach((rightWord) => {
      if (leftWord === rightWord) {
        best = Math.max(best, 200 + leftWord.length);
      } else if (leftWord.includes(rightWord) || rightWord.includes(leftWord)) {
        best = Math.max(best, 100 + Math.min(leftWord.length, rightWord.length));
      }
    });
  });
  return best;
}

function fareAmount(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.max(0, Math.round(numeric)) : 0;
}

function farePairKey(preset) {
  return `${fareAmount(preset.outbound_fare ?? preset.outboundFare)}:${fareAmount(preset.return_fare ?? preset.returnFare)}`;
}

function rankCandidates(origin, destination, presets, { reverse = false } = {}) {
  return presets
    .map((preset) => {
      const presetOrigin = reverse ? preset.destination : preset.origin;
      const presetDestination = reverse ? preset.origin : preset.destination;
      const originScore = fareLocationMatchScore(origin, presetOrigin);
      const destinationScore = fareLocationMatchScore(destination, presetDestination);
      if (!originScore || !destinationScore) return null;
      return { preset, score: originScore + destinationScore };
    })
    .filter(Boolean)
    .sort((left, right) => (
      right.score - left.score
      || Number(right.preset.scope === "global") - Number(left.preset.scope === "global")
      || String(left.preset.origin).localeCompare(String(right.preset.origin), "ko-KR")
      || String(left.preset.destination).localeCompare(String(right.preset.destination), "ko-KR")
    ));
}

function reversedPreset(preset) {
  const outboundFare = fareAmount(preset.return_fare ?? preset.returnFare);
  const returnFare = fareAmount(preset.outbound_fare ?? preset.outboundFare);
  return {
    ...preset,
    origin: preset.destination,
    destination: preset.origin,
    outbound_fare: outboundFare,
    return_fare: returnFare,
    outboundFare,
    returnFare,
    matchDirection: "reverse",
    matchedSourceOrigin: preset.origin,
    matchedSourceDestination: preset.destination,
  };
}

function selectCandidate(candidates, { reverse = false } = {}) {
  if (!candidates.length) return { preset: null, ambiguous: false, candidates: [] };
  const topScore = candidates[0].score;
  const topCandidates = candidates.filter((candidate) => candidate.score === topScore);
  const resolvedPresets = topCandidates.map(({ preset }) => reverse ? reversedPreset(preset) : preset);
  const farePairs = new Set(resolvedPresets.map(farePairKey));

  // 같은 지역 단어에 여러 노선이 걸리고 금액까지 다르면 첫 행을 임의 적용하지 않는다.
  // 금액이 같은 중복 후보는 실제 지급액이 같으므로 공용 기준표·가나다순 우선으로 적용한다.
  if (topCandidates.length > 1 && farePairs.size > 1) {
    return { preset: null, ambiguous: true, candidates: resolvedPresets };
  }

  return {
    preset: resolvedPresets[0],
    ambiguous: topCandidates.length > 1,
    candidates: resolvedPresets,
  };
}

function findRouteMatch(trip, presets) {
  if (!["personal", "public"].includes(trip?.transportType) || trip?.tripScope === "local") {
    return { preset: null, ambiguous: false, candidates: [] };
  }

  const origin = String(trip?.origin || "").trim();
  const destination = String(trip?.destination || "").trim();
  if (!fareRouteWords(origin).length || !fareRouteWords(destination).length) {
    return { preset: null, ambiguous: false, candidates: [] };
  }

  // 정방향 후보가 하나라도 있으면 역방향 후보보다 항상 우선한다.
  const directCandidates = rankCandidates(origin, destination, presets);
  if (directCandidates.length) return selectCandidate(directCandidates);

  // 정방향 노선이 없을 때에만 도착지→출발지 노선을 뒤집어 왕복 금액도 교환한다.
  const reverseCandidates = rankCandidates(origin, destination, presets, { reverse: true });
  return selectCandidate(reverseCandidates, { reverse: true });
}

function faresOnDate(presets, date) {
  const latestDates = new Map();
  const routeKey = (preset) => JSON.stringify([normalizedFareLocation(preset.origin), normalizedFareLocation(preset.destination)]);
  for (const preset of presets) {
    const effective = fareEffectiveDate(preset);
    if (effective > date || (preset.effective_until && date >= preset.effective_until)) continue;
    const key = routeKey(preset);
    if (!latestDates.has(key) || latestDates.get(key) < effective) latestDates.set(key, effective);
  }
  return presets.filter((preset) => latestDates.get(routeKey(preset)) === fareEffectiveDate(preset)
    && (!preset.effective_until || date < preset.effective_until));
}

// 입력한 지명보다 기준표 노선이 더 좁은 곳을 가리키면 다른 곳의 요금일 수 있다.
// 예: "인천" → "인천공항". "수원시청" → "수원"처럼 입력이 더 구체적인 경우는 경고하지 않는다.
function broaderFareLocation(tripLocation, presetLocation) {
  const tripNormalized = normalizedFareLocation(tripLocation);
  const presetNormalized = normalizedFareLocation(presetLocation);
  if (tripNormalized.replace(/\s/g, "") === presetNormalized.replace(/\s/g, "")) return "";
  const tripWords = fareRouteWords(tripLocation);
  const presetWords = fareRouteWords(presetLocation);
  if (tripWords.some((word) => presetWords.includes(word))) return "";
  return tripWords.find((word) => presetWords.some((presetWord) => presetWord.includes(word))) || "";
}

export function findFareRouteWarning(trip, presets = []) {
  const { preset } = findAutomaticFareMatch(trip, presets);
  if (!preset) return null;
  // 가는 날과 오는 날에 서로 다른 기준표 노선이 걸릴 수 있으므로 오는 길 노선도 함께 본다.
  const pairs = [
    [trip?.destination, preset.destination],
    [trip?.origin, preset.origin],
    [trip?.destination, preset.returnPresetDestination],
    [trip?.origin, preset.returnPresetOrigin],
  ].filter(([, presetLocation]) => presetLocation);
  for (const [tripLocation, presetLocation] of pairs) {
    const inputWord = broaderFareLocation(tripLocation, presetLocation);
    if (inputWord) return { inputWord, presetLocation };
  }
  return null;
}

export function findAutomaticFareMatch(trip, presets = []) {
  const dated = presets.some((preset) => preset.effective_from || preset.effectiveFrom);
  if (!dated) return findRouteMatch(trip, presets);
  const outboundDate = fareDate(trip?.startAt);
  const returnDate = fareDate(trip?.endAt);
  if (!outboundDate || !returnDate || returnDate < outboundDate) {
    return { preset: null, ambiguous: false, candidates: [], missingDate: true };
  }
  const outbound = findRouteMatch(trip, faresOnDate(presets, outboundDate));
  const returning = findRouteMatch(trip, faresOnDate(presets, returnDate));
  if (!outbound.preset || !returning.preset) {
    return { preset: null, ambiguous: outbound.ambiguous || returning.ambiguous, candidates: [...outbound.candidates, ...returning.candidates], unavailableDate: findRouteMatch(trip, presets).candidates.length > 0 };
  }
  return {
    ...outbound,
    preset: {
      ...outbound.preset,
      return_fare: returning.preset.return_fare ?? returning.preset.returnFare,
      returnFare: returning.preset.return_fare ?? returning.preset.returnFare,
      returnPresetOrigin: returning.preset.origin,
      returnPresetDestination: returning.preset.destination,
      outboundEffectiveFrom: fareEffectiveDate(outbound.preset),
      returnEffectiveFrom: fareEffectiveDate(returning.preset),
      outboundTravelDate: outboundDate,
      returnTravelDate: returnDate,
    },
  };
}

// 경유지가 있으면 출발지 → 경유지 → … → 도착지의 구간마다 기준표 운임을 찾아 더한다.
// 기준표에 없는 구간은 사용자가 구간별로 적어 둔 금액(trip.waypointLegFares)을 쓴다.
// 그것도 없으면 일부만 더한 금액을 적용하지 않고 빠진 구간을 알려 준다.
function cleanPlace(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

export function waypointLegKey(origin, destination) {
  return `${cleanPlace(origin)}>${cleanPlace(destination)}`;
}

function manualLegAmount(value) {
  if (value === undefined || value === null || value === "") return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? Math.round(numeric) : null;
}

// 가는 날·오는 날을 따로 본다. 한쪽 날짜의 운임만 등록돼 있으면 그쪽은 기준표를 쓰고
// 나머지 방향만 직접 입력을 받는다.
function directionalRouteMatches(trip, presets) {
  const dated = presets.some((preset) => preset.effective_from || preset.effectiveFrom);
  if (!dated) {
    const match = findRouteMatch(trip, presets);
    return { outbound: match, returning: match };
  }
  const outboundDate = fareDate(trip?.startAt);
  const returnDate = fareDate(trip?.endAt);
  if (!outboundDate || !returnDate || returnDate < outboundDate) return null;
  return {
    outbound: findRouteMatch(trip, faresOnDate(presets, outboundDate)),
    returning: findRouteMatch(trip, faresOnDate(presets, returnDate)),
  };
}

export function findWaypointFareMatch(trip, presets = []) {
  const waypoints = (Array.isArray(trip?.waypoints) ? trip.waypoints : [])
    .map((waypoint) => cleanPlace(typeof waypoint === "string" ? waypoint : waypoint?.name))
    .filter(Boolean);
  const points = [cleanPlace(trip?.origin), ...waypoints, cleanPlace(trip?.destination)];
  const empty = { complete: false, legs: [], rows: [], missing: [], outbound: 0, return: 0 };
  // 기준표 운임은 대중교통·자가용 인정 운임에만 쓴다. 법인차(통행료·주차비)나 관내 출장에는 구간 합산을 하지 않는다.
  if (!["personal", "public"].includes(trip?.transportType) || trip?.tripScope === "local") return empty;
  if (!waypoints.length || !points[0] || !points.at(-1)) return empty;
  const manualFares = trip?.waypointLegFares && typeof trip.waypointLegFares === "object" ? trip.waypointLegFares : {};

  const rows = [];
  for (let index = 0; index < points.length - 1; index += 1) {
    const origin = points[index];
    const destination = points[index + 1];
    const key = waypointLegKey(origin, destination);
    const legTrip = { ...trip, origin, destination };
    const matches = directionalRouteMatches(legTrip, presets);
    if (!matches) return empty;
    const outboundPreset = matches.outbound.preset;
    const returnPreset = matches.returning.preset;
    const manualOutbound = manualLegAmount(manualFares[key]?.outbound);
    const manualReturn = manualLegAmount(manualFares[key]?.return);
    // 기준표가 있는 방향은 기준표가 우선이다. 없는 방향만 직접 적은 금액을 쓰고,
    // 양방향 모두 기준표가 없을 때만, 한쪽만 적은 금액을 반대 방향에도 쓴다.
    // 기준표가 있는 방향에 남아 있는(화면에 안 보이는) 예전 입력값은 복사하지 않는다.
    const outbound = outboundPreset ? fareAmount(outboundPreset.outbound_fare ?? outboundPreset.outboundFare) : (manualOutbound ?? (returnPreset ? null : manualReturn));
    const returning = returnPreset ? fareAmount(returnPreset.return_fare ?? returnPreset.returnFare) : (manualReturn ?? (outboundPreset ? null : manualOutbound));
    const outboundSource = outboundPreset ? "preset" : outbound === null ? "missing" : "manual";
    const returnSource = returnPreset ? "preset" : returning === null ? "missing" : "manual";
    const sources = [outboundSource, returnSource];
    rows.push({
      key,
      origin,
      destination,
      source: sources.includes("missing") ? "missing" : sources.includes("manual") ? "manual" : "preset",
      outboundSource,
      returnSource,
      manualOutbound,
      manualReturn,
      outbound: outbound ?? 0,
      return: returning ?? 0,
      presetOrigin: outboundPreset?.origin,
      presetDestination: outboundPreset?.destination,
      returnPresetOrigin: returnPreset?.origin,
      returnPresetDestination: returnPreset?.destination,
      outboundEffectiveFrom: outboundPreset ? fareEffectiveDate(outboundPreset) : undefined,
      returnEffectiveFrom: returnPreset ? fareEffectiveDate(returnPreset) : undefined,
      ambiguous: Boolean((!outboundPreset && matches.outbound.ambiguous) || (!returnPreset && matches.returning.ambiguous)),
      unavailableDate: (!outboundPreset || !returnPreset) && findRouteMatch(legTrip, presets).candidates.length > 0,
    });
  }
  const legs = rows.filter((row) => row.source !== "missing");
  const missing = rows.filter((row) => row.source === "missing");
  return {
    complete: !missing.length,
    legs,
    rows,
    missing,
    outbound: legs.reduce((sum, leg) => sum + leg.outbound, 0),
    return: legs.reduce((sum, leg) => sum + leg.return, 0),
  };
}

// 경유 구간 중 입력한 지명보다 좁은 기준표 노선(예: "인천" → "인천공항")이 걸린 구간을 찾는다.
export function findWaypointFareWarning(trip, presets = []) {
  const { legs } = findWaypointFareMatch(trip, presets);
  for (const leg of legs) {
    const pairs = [
      [leg.destination, leg.presetDestination],
      [leg.origin, leg.presetOrigin],
      [leg.destination, leg.returnPresetDestination],
      [leg.origin, leg.returnPresetOrigin],
    ].filter(([, presetLocation]) => presetLocation);
    for (const [tripLocation, presetLocation] of pairs) {
      const inputWord = broaderFareLocation(tripLocation, presetLocation);
      if (inputWord) return { inputWord, presetLocation };
    }
  }
  return null;
}
