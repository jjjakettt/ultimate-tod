/*
 * Ultimate TOD: transit-oriented development for Subway Builder
 * https://github.com/jjjakettt/ultimate-tod · MIT License · by jjjakettt
 *
 * 1. TOD zones: outline an area near a station and redevelop it.
 *    - Rezone (US style): a small fee; after permits, private developers build at a pace set by
 *      ridership, city growth and how many lines meet there. No direct income: you earn from the
 *      extra riders.
 *    - Fund it (Hong Kong style): pay demolition and construction up front, finished in 6 days
 *      (10 for a District), and the rent pays you back. A rezoned zone can be funded later to speed it up.
 *    Densities from Low-Rise to District, distance tiers (400 / 800 / 1,200 m), height limits,
 *    airport height limits (the standard surfaces around each runway, shown on the map), and
 *    nearby zones can merge into a District.
 *    New streets and 3D buildings are laid out on the map and rise as the zone is built.
 * 2. Leasing: each zone fills its empty space on its own, faster at busy hubs. Part of that is
 *    people and jobs moving in from areas without transit (no place loses more than 20%), the rest
 *    is new arrivals on top of the city's normal growth. Rezoned developers slow down while too
 *    much of what they built sits empty.
 * 3. City growth: the city grows at the chosen rate, mostly near stations (up to a ceiling), so
 *    areas without transit grow slowly once the network spreads.
 * 4. Organic growth (optional): stations with service slowly attract development on their own.
 *
 * Saves: the game rebuilds demand from base city data when a save loads, so everything this mod
 * adds is recorded per playthrough (api.storage, keyed by game session id) and replayed after the
 * save loads; anything recorded after the save's time is discarded. Saves still open with the mod
 * turned off (without the TOD changes).
 */
(function () {
  "use strict";

  const api = window.SubwayBuilderAPI;
  const TAG = "[TOD]";
  if (!api) {
    console.error(TAG + " SubwayBuilderAPI not found");
    return;
  }

  const MOD_VERSION = "1.0.10";
  // The build script sets this to false for the Release build and removes every
  // dev-only block (see scripts/build.js), so the testing tools never ship to players.
  const DEV = true; // @build-flag
  const React = api.utils.React;
  const h = React.createElement;
  const UI = (api.utils && api.utils.components) || {};
  const store = api.storage.scoped(); // must be called before any await
  const nativePersistence = typeof api.demand.setPersistence === "function";
  const demandApi = nativePersistence ? api.demand.setPersistence(true) : api.demand;

  // ---------------------------------------------------------------- tuning
  const TUNING = {
    // organic station growth
    BASE_POTENTIAL: 4000,
    HUB_BONUS_PER_ROUTE: 0.35,
    HUB_BONUS_MAX: 2.5,
    WEEKLY_RATE: 0.06,
    MAX_CYCLE_RATE: 0.6,
    NON_TOD_ORGANIC: 0.4, // stations without a TOD zone grow at this fraction of the organic pace
    PLANNING_DAYS: 7,
    RAMP_DAYS: 28,
    MERGE_RADIUS_M: 250,
    SITE_OFFSET_M: 90,
    // shared
    LOCAL_RADIUS_M: 800,
    MIN_TRIP_M: 1200,
    GRAVITY_SCALE_M: 5000,
    TRANSIT_BONUS: 3,
    POP_CHUNK: 100,
    MAX_POPS_PER_CYCLE: 800,
    // zones
    ZONE_MIN_CAPACITY: 300,
    US_PERMIT_DAYS: 5, // rezoning -> first developer breaks ground
    DISTRICT_PLAN_DAYS: 8, // the same wait for a District's master plan
    US_WEEKLY_RATE: 0.035, // share of the unbuilt capacity developers build per week (market factor 1)
    // a funded zone is finished in 6 days, a District in 10
    HK_DEMOLITION_DAYS: 1,
    HK_CONSTRUCTION_DAYS: 5,
    DISTRICT_DEMOLITION_DAYS: 2,
    DISTRICT_CONSTRUCTION_DAYS: 8,
    // share of a zone's empty space that leases each week at an ordinary station (~20% a month);
    // busy hubs lease up to twice as fast, quiet single-line stops less than half as fast
    LEASE_WEEKLY: 0.05,
    LEASE_FUNDED: 10, // funded zones lease this many times faster, to match how fast they are built
    RELOCATE_MAX_SHARE: 0.2, // no demand point loses more than this share of its people or jobs to TOD
    NEAR_GROWTH_DEFAULT: 7, // people near stations are this many times likelier to get new growth
    NEAR_CAP_DEFAULT: 3, // ...but areas near stations grow at most this many times the city rate
    // Rezoned developers slow down while their buildings sit empty: full speed up to 8% empty,
    // easing to a crawl (10%) by 28% empty. It never stops outright.
    BRAKE_FREE: 0.08,
    BRAKE_SPAN: 0.2,
    BRAKE_MIN: 0.1,
    REZONE_FEE_PER_M2: 25,
    HK_COST_PER_PERSON: 90000,
    HK_DEMOLITION_PER_M2: 150,
    // Rent in a funded zone (rezoned ones earn only the extra riders' fares), per person a year in an
    // average part of the city with one line. See rentRate for what moves it up or down.
    RENT_PER_PERSON_YEAR: 24000,
    // Each game day pays a month of rent: at a day of rent, a funded zone took years to earn its cost back,
    // and a full year would dwarf the fares, which are one day of trips.
    RENT_DAYS_PER_YEAR: 12,
    RENT_AREA_MIN: 0.75, // the quietest areas
    RENT_AREA_MAX: 3, // the heart of downtown
    RENT_PER_LINE: 0.1, // each line after the first, up to four lines
    MAX_RELOCATE_POP_SIZE: 400,
  };
  const ZONE_TYPES = {
    housing: { label: "Housing", res: 0.85, heightMul: 0.9 },
    mixed: { label: "Mixed", res: 0.55, heightMul: 1 },
    offices: { label: "Offices", res: 0.2, heightMul: 1.25 },
  };
  // How much a zone can add: a share of the whole city's population per km² of "effective" area
  // (land near stations counts fully, land further out counts less), scaled by the city growth rate
  // (x1 at 1%/yr, x0.5 with no growth, up to x2 at 3%/yr) and by the hub score.
  const DENSITIES = {
    low: { label: "Low-Rise", blurb: "Townhomes and 3–4 storey apartments", sharePerKm2: 0.0008, height: [9, 16], size: [6, 10], maxKm2: 1.5, capShare: 0.01 },
    mid: { label: "Mid-Rise", blurb: "5–12 storey apartment blocks over shops", sharePerKm2: 0.002, height: [18, 32], size: [9, 15], maxKm2: 1.5, capShare: 0.01 },
    high: { label: "High-Rise", blurb: "Towers, Vancouver / Hong Kong style", sharePerKm2: 0.005, height: [100, 300], size: [11, 18], maxKm2: 1.5, capShare: 0.01 },
    district: { label: "District", blurb: "A new business district of office towers around a major hub", sharePerKm2: 0.009, height: [150, 400], size: [14, 24], maxKm2: 3, capShare: 0.02 },
  };
  // Distance tiers from the nearest station (how real station-area plans step down).
  const TIERS = [
    { max: 400, weight: 1, rezoneCap: null, taper: 1, label: "within 400 m" },
    { max: 800, weight: 0.6, rezoneCap: "mid", taper: 0.75, label: "400–800 m" },
    { max: 1200, weight: 0.25, rezoneCap: "low", taper: 0.5, label: "800–1,200 m" },
  ];
  const tierOf = (d) => (d <= 400 ? 0 : d <= 800 ? 1 : d <= 1200 ? 2 : -1);
  // Hub score: more lines in reach = more people want to live and work there, so zones fill
  // faster and hold more. Any station can take towers; a busy hub just fills them sooner.
  const HUB = { 1: { pace: 1, cap: 1 }, 2: { pace: 1.5, cap: 1.4 }, 3: { pace: 2, cap: 1.8 }, 4: { pace: 2.5, cap: 2.2 } };
  const hubOf = (lines) => HUB[clamp(Math.round(lines) || 1, 1, 4)];
  const isDistrict = (z) => z && z.density === "district";
  // Game Pace multiplies growth, construction, developer pace and move-ins together (x1, x2, x4).
  const GAME_PACES = [
    { value: 1, label: "Realistic" },
    { value: 2, label: "Fast ×2" },
    { value: 4, label: "Very Fast ×4" },
  ];
  const gamePace = () => clamp(Number(state.settings.gamePace) || 1, 0.25, 8);
  const paceDays = (days, pace) => Math.max(1, Math.round(days / (pace || gamePace())));
  const demoDays = (z, pace) => paceDays(isDistrict(z) ? TUNING.DISTRICT_DEMOLITION_DAYS : TUNING.HK_DEMOLITION_DAYS, pace);
  const conDays = (z, pace) => paceDays(isDistrict(z) ? TUNING.DISTRICT_CONSTRUCTION_DAYS : TUNING.HK_CONSTRUCTION_DAYS, pace);
  const permitDays = (z, pace) => paceDays(isDistrict(z) ? TUNING.DISTRICT_PLAN_DAYS : TUNING.US_PERMIT_DAYS, pace);
  // Which densities each model can pick. Towers go anywhere; Districts need a major hub.
  function densityAllowed(density, model, lines, heightCap) {
    // without runway data, the old flat airport cap still rules out towers
    if (heightCap && (density === "high" || density === "district")) return false;
    if (density === "district") return lines >= 3;
    return true;
  }
  function costPerPerson(density, lines) {
    let c = TUNING.HK_COST_PER_PERSON * (density === "district" ? 1.5 : 1);
    if (lines >= 3) c *= 0.85;
    return c;
  }
  const growthFactor = (pct) => clamp(0.5 + 0.5 * pct, 0.5, 2);
  function zoneShare(density, effAreaM2, lines) {
    const dd = DENSITIES[density] || DENSITIES.mid;
    const share = dd.sharePerKm2 * clamp(effAreaM2 / 1e6, 0.05, dd.maxKm2) * growthFactor(state.settings.cityGrowth) * hubOf(lines).cap;
    return Math.min(share, dd.capShare * hubOf(lines).cap);
  }
  function zoneCapacity(density, effAreaM2, lines, cityPeople) {
    return Math.max(TUNING.ZONE_MIN_CAPACITY, Math.round((cityPeople * zoneShare(density, effAreaM2, lines)) / 100) * 100);
  }
  function zoneStationsAll() {
    // any built station on a line, trains or not: a zone can be drawn while the line's trains are away
    const built = allStations().filter((s) => s.buildType !== "blueprint");
    const onLine = built.filter((s) => (s.routeIds || []).length > 0);
    return onLine.length ? onLine : built;
  }
  // Airports: nothing gets built on them, and buildings nearby are height-limited (like FAA obstruction rules).
  const AIRPORT_LIMIT_M = 2000; // distance from an airport within which buildings are capped
  const AIRPORT_MAX_HEIGHT = 45;
  function airportRings(bbox) {
    const map = getMap();
    if (!map || typeof map.querySourceFeatures !== "function") return [];
    const feats = safe(() => map.querySourceFeatures("general-tiles", { sourceLayer: "airports" }), []) || [];
    const pad = 0.03; // ~3 km
    const rings = [];
    const seen = new Set();
    for (const f of feats) {
      const g = f.geometry;
      if (!g) continue;
      const polys = g.type === "Polygon" ? [g.coordinates] : g.type === "MultiPolygon" ? g.coordinates : [];
      for (const poly of polys) {
        const ring = poly[0];
        if (!ring || ring.length < 4) continue;
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const q of ring) {
          x0 = Math.min(x0, q[0]);
          x1 = Math.max(x1, q[0]);
          y0 = Math.min(y0, q[1]);
          y1 = Math.max(y1, q[1]);
        }
        if (x1 < bbox[0] - pad || x0 > bbox[2] + pad || y1 < bbox[1] - pad || y0 > bbox[3] + pad) continue;
        const key = x0.toFixed(4) + "," + y0.toFixed(4) + "," + ring.length; // tiles repeat features
        if (seen.has(key)) continue;
        seen.add(key);
        rings.push(ring.map((q) => [+q[0].toFixed(6), +q[1].toFixed(6)]));
      }
    }
    return rings;
  }
  const inAnyRing = (q, rings) => rings.some((r) => pointInPolygon(q, r));
  function distToRings(q, rings) {
    if (inAnyRing(q, rings)) return 0;
    const kx = 111320 * Math.cos(q[1] * RAD);
    let best = Infinity;
    for (const r of rings) for (let i = 1; i < r.length; i++) best = Math.min(best, segDistance(q, r[i - 1], r[i], kx, 111320).d);
    return best;
  }

  // Airport height limits: the standard obstacle limitation surfaces (ICAO Annex 14) around every
  // runway in the city's runway file. Near the runway buildings stay under 45 m (the inner
  // horizontal surface, 4 km out), then a cone rises 1:20 to 145 m; approach funnels off each runway
  // end start at the ground and climb 2% then 2.5% to 150 m, 15 km out. Short runways get smaller ones.
  // Without the file, the old rule applies: 45 m within 2 km of airport land.
  const OLS = {
    big: { ext: 60, strip: 150, ihsR: 4000, conH: 100, apIn: 150, apDiv: 0.15, ap: [[3000, 0.02], [3600, 0.025]], apMax: 150, apLen: 15000 },
    small: { ext: 60, strip: 75, ihsR: 2500, conH: 55, apIn: 40, apDiv: 0.1, ap: [[2500, 0.04]], apMax: 100, apLen: 2500 },
  };
  const IHS_H = 45, CONE_SLOPE = 0.05, TRANS_SLOPE = 1 / 7;
  const MIN_BUILD_H = 8; // below this a lot can't be built
  const runways = { city: null, list: null, loading: null, ver: 0 };
  function parseRunways(fc) {
    const list = [];
    for (const f of fc.features || []) {
      const g = f.geometry, pr = f.properties || {};
      if (!g || !(pr.aeroway === "runway" || /"aeroway"=>"runway"/.test(pr.other_tags || ""))) continue;
      const polys = g.type === "Polygon" ? [g.coordinates] : g.type === "MultiPolygon" ? g.coordinates : [];
      for (const poly of polys) {
        const ring = poly && poly[0];
        if (!ring || ring.length < 4) continue;
        const lat = ring[0][1], kx = 111320 * Math.cos(lat * RAD);
        const pts = ring.map((q) => [(q[0] - ring[0][0]) * kx, (q[1] - ring[0][1]) * 111320]);
        let best = null; // smallest box around the outline: its long side is the runway
        for (let i = 1; i < pts.length; i++) {
          const dx = pts[i][0] - pts[i - 1][0], dy = pts[i][1] - pts[i - 1][1], l = Math.hypot(dx, dy);
          if (l < 1) continue;
          const ux = dx / l, uy = dy / l;
          let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
          for (const q of pts) {
            const a = q[0] * ux + q[1] * uy, b = -q[0] * uy + q[1] * ux;
            a0 = Math.min(a0, a); a1 = Math.max(a1, a); b0 = Math.min(b0, b); b1 = Math.max(b1, b);
          }
          const A = (a1 - a0) * (b1 - b0);
          if (!best || A < best.A) best = a1 - a0 >= b1 - b0 ? { A, L: a1 - a0, ux, uy, cx: (a0 + a1) / 2 * ux - (b0 + b1) / 2 * uy, cy: (a0 + a1) / 2 * uy + (b0 + b1) / 2 * ux } : { A, L: b1 - b0, ux: -uy, uy: ux, cx: (a0 + a1) / 2 * ux - (b0 + b1) / 2 * uy, cy: (a0 + a1) / 2 * uy + (b0 + b1) / 2 * ux };
        }
        if (!best || best.L < 600) continue; // helipads and strips too short to matter
        const P = best.L >= 1200 ? OLS.big : OLS.small;
        const cx = ring[0][0] + best.cx / kx, cy = ring[0][1] + best.cy / 111320;
        const reach = best.L / 2 + P.ext + Math.max(P.apLen, P.ihsR + P.conH / CONE_SLOPE);
        const rx = reach / kx, ry = reach / 111320;
        list.push({ cx, cy, kx, ux: best.ux, uy: best.uy, half: best.L / 2, P, box: [cx - rx, cy - ry, cx + rx, cy + ry] });
      }
    }
    return list;
  }
  function runwayLimit(r, q) {
    const x = (q[0] - r.cx) * r.kx, y = (q[1] - r.cy) * 111320;
    const s = Math.abs(x * r.ux + y * r.uy), t = Math.abs(-x * r.uy + y * r.ux);
    const P = r.P, end = r.half + P.ext;
    const d = s <= end ? t : Math.hypot(s - end, t); // from the runway strip's centre line
    let h = d <= P.ihsR ? IHS_H : d <= P.ihsR + P.conH / CONE_SLOPE ? IHS_H + (d - P.ihsR) * CONE_SLOPE : Infinity;
    if (s <= end) h = Math.min(h, t <= P.strip ? 0 : (t - P.strip) * TRANS_SLOPE); // the strip, then the sides
    else {
      const u = s - end;
      if (u <= P.apLen && t <= P.apIn + u * P.apDiv) {
        let a = 0, left = u;
        for (const [len, sl] of P.ap) {
          const k = Math.min(left, len);
          a += k * sl;
          left -= k;
          if (left <= 0) break;
        }
        h = Math.min(h, P.apMax, a + (left > 0 ? Infinity : 0)); // past the sloped parts: flat at apMax
      }
    }
    return h;
  }
  // tallest building allowed at q (Infinity: no limit); rw = runways to check
  function airAt(q, rw) {
    let h = Infinity;
    for (const r of rw || runways.list || []) if (q[0] >= r.box[0] && q[0] <= r.box[2] && q[1] >= r.box[1] && q[1] <= r.box[3]) h = Math.min(h, runwayLimit(r, q));
    return h;
  }
  // a zone's limit at q: the runway surfaces, or the old flat cap when there's no runway file
  const zoneAirAt = (z, q) => (runways.list ? airAt(q) : z.heightCap || Infinity);
  function loadRunways() {
    const code = cityCode();
    if (!code) return Promise.resolve(false);
    if (runways.city === code && (runways.list || runways.loading)) return runways.loading || Promise.resolve(true);
    runways.city = code;
    runways.list = null;
    runways.loading = (async () => {
      for (const url of await dataUrls(code, "runways_taxiways")) {
        try {
          const res = await fetch(url);
          if (!res.ok) continue;
          const text = await readMaybeGzip(res);
          if (!/^\s*\{/.test(text)) continue;
          const list = parseRunways(JSON.parse(text));
          if (runways.city !== code) return false;
          runways.list = list;
          runways.ver++;
          console.log(TAG + " read " + list.length + " runways for " + code);
          return true;
        } catch (e) {
          /* try the next place */
        }
      }
      console.warn(TAG + " could not read the runways for " + code + "; using the flat airport height rule");
      return false;
    })().finally(() => (runways.loading = null));
    return runways.loading;
  }
  // How a height limit shrinks a zone: high-rise and District follow heightFactor; lower densities
  // only lose room where the limit is below their own buildings; lots under 8 m can't be built.
  function limitFactor(density, lim) {
    if (!lim || lim === Infinity) return 1;
    if (lim < MIN_BUILD_H) return 0;
    if (density === "high" || density === "district") return heightFactor(density, lim);
    return clamp(lim / DENSITIES[density].height[1], 0.3, 1);
  }
  // Capacity factor for a zone or proposal: its own height limit and the airport surfaces over its land.
  function airFactor(p, density, maxH) {
    const own = limitFactor(density, maxH);
    if (!p || !p.airHist || !p.airHist.length || !p.airW) return own;
    let capW = 0, sum = 0;
    for (const [cap, w] of p.airHist) {
      capW += w;
      sum += w * limitFactor(density, Math.min(maxH || Infinity, cap));
    }
    return (sum + Math.max(0, p.airW - capW) * own) / p.airW;
  }

  // Samples the outline: how much land sits in each distance tier, which stations it reaches, how many lines.
  // Water: the map's own water shapes over an area, as runs of wet cells per row:
  // { x, y, dx, dy, rows: [[from, to, from, to, ...], ...] }. Zones keep a list of these.
  const WATER_CELL_M = 8;
  const boxOf = (r) => r.reduce((b, q) => [Math.min(b[0], q[0]), Math.min(b[1], q[1]), Math.max(b[2], q[0]), Math.max(b[3], q[1])], [Infinity, Infinity, -Infinity, -Infinity]);
  // can the map's water be trusted over this area right now (on screen, close enough and loaded)?
  function waterReady(box) {
    const map = getMap();
    if (!map || typeof map.querySourceFeatures !== "function" || typeof map.getBounds !== "function") return false;
    const b = safe(() => map.getBounds(), null);
    if (!b || !(b.getWest() <= box[0] && b.getSouth() <= box[1] && b.getEast() >= box[2] && b.getNorth() >= box[3])) return false;
    return safe(() => map.getZoom(), 0) >= 12 && safe(() => map.isSourceLoaded("general-tiles"), false) === true;
  }
  function waterOver(poly) {
    const map = getMap();
    if (!map || typeof map.querySourceFeatures !== "function") return [];
    const [x0, y0, x1, y1] = boxOf(poly), kx = 111320 * Math.cos(y0 * RAD);
    const cell = Math.max(WATER_CELL_M, ((x1 - x0) * kx) / 500, ((y1 - y0) * 111320) / 500);
    const dx = cell / kx, dy = cell / 111320, nx = Math.ceil((x1 - x0) / dx), ny = Math.ceil((y1 - y0) / dy);
    const rows = Array.from({ length: ny }, () => []);
    for (const f of safe(() => map.querySourceFeatures("general-tiles", { sourceLayer: "water" }), []) || []) {
      const g = f.geometry;
      const polys = !g ? [] : g.type === "Polygon" ? [g.coordinates] : g.type === "MultiPolygon" ? g.coordinates : [];
      for (const rings of polys) {
        if (!rings[0] || rings[0].length < 4) continue;
        const b = boxOf(rings[0]);
        if (b[2] < x0 || b[0] > x1 || b[3] < y0 || b[1] > y1) continue;
        const cross = new Map(); // row -> where the shape's edges (islands included) cross its middle
        for (const r of rings)
          for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
            const [ax, ay] = r[j], [bx, by] = r[i];
            const lo = Math.max(0, Math.ceil((Math.min(ay, by) - y0) / dy - 0.5)), hi = Math.min(ny - 1, Math.floor((Math.max(ay, by) - y0) / dy - 0.5));
            for (let k = lo; k <= hi; k++) {
              const y = y0 + (k + 0.5) * dy;
              if (ay > y === by > y) continue;
              (cross.get(k) || cross.set(k, []).get(k)).push(ax + ((bx - ax) * (y - ay)) / (by - ay));
            }
          }
        for (const [k, xs] of cross) {
          xs.sort((a, c) => a - c);
          for (let i = 1; i < xs.length; i += 2) {
            const from = Math.max(0, Math.ceil((xs[i - 1] - x0) / dx - 0.5)), to = Math.min(nx - 1, Math.floor((xs[i] - x0) / dx - 0.5));
            if (from <= to) rows[k].push([from, to]);
          }
        }
      }
    }
    if (!rows.some((r) => r.length)) return [];
    // map tiles overlap at their edges: join the runs
    const flat = rows.map((r) => {
      const out = [];
      for (const [a, c] of r.sort((p, q) => p[0] - q[0])) {
        if (out.length && a <= out[out.length - 1] + 1) out[out.length - 1] = Math.max(out[out.length - 1], c);
        else out.push(a, c);
      }
      return out;
    });
    return [{ x: +x0.toFixed(7), y: +y0.toFixed(7), dx, dy, rows: flat }];
  }
  function isWater(masks, q) {
    for (const m of masks || []) {
      const r = m.rows[Math.floor((q[1] - m.y) / m.dy)];
      if (!r || !r.length) continue;
      const c = Math.floor((q[0] - m.x) / m.dx);
      for (let i = 0; i < r.length && r[i] <= c; i += 2) if (c <= r[i + 1]) return true;
    }
    return false;
  }
  // does any of a four-cornered footprint stand in water? (checked every ~8 m)
  function lotInWater(masks, ring) {
    if (!masks || !masks.length) return false;
    const [a, b, c, d] = ring, nu = Math.max(1, Math.ceil(distM(a, b) / WATER_CELL_M)), nv = Math.max(1, Math.ceil(distM(b, c) / WATER_CELL_M));
    for (let i = 0; i <= nu; i++)
      for (let j = 0; j <= nv; j++) {
        const u = i / nu, v = j / nv;
        const at = (k) => (a[k] * (1 - u) + b[k] * u) * (1 - v) + (d[k] * (1 - u) + c[k] * u) * v;
        if (isWater(masks, [at(0), at(1)])) return true;
      }
    return false;
  }
  function analyzeArea(poly, opts) {
    let area = polygonAreaM2(poly);
    const c0 = centroid(poly);
    let reach = 0;
    for (const v of poly) reach = Math.max(reach, distM(c0, v));
    const near = zoneStationsAll().filter((st) => distM(c0, st.coords) <= reach + 1250);
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const q of poly) {
      minX = Math.min(minX, q[0]);
      maxX = Math.max(maxX, q[0]);
      minY = Math.min(minY, q[1]);
      maxY = Math.max(maxY, q[1]);
    }
    const step = Math.max(35, Math.sqrt(area / 1500));
    const airports = airportRings([minX, minY, maxX, maxY]);
    let airportArea = 0;
    const water = (opts && opts.water) || waterOver(poly);
    let waterArea = 0;
    const dLat = step / 111320;
    const dLng = step / (111320 * Math.cos(c0[1] * RAD));
    const tierArea = [0, 0, 0, 0];
    const airH = new Map();
    let airW = 0, airMin = Infinity, airMax = 0;
    const rw = runways.list ? runways.list.filter((r) => r.box[0] <= maxX && r.box[2] >= minX && r.box[1] <= maxY && r.box[3] >= minY) : [];
    const covering = new Map();
    const touching = new Map();
    let samples = 0;
    for (let y = minY + dLat / 2; y < maxY; y += dLat)
      for (let x = minX + dLng / 2; x < maxX; x += dLng) {
        const q = [x, y];
        if (!pointInPolygon(q, poly)) continue;
        samples++;
        if (airports.length && inAnyRing(q, airports)) {
          airportArea++;
          tierArea[3] += 1; // airport land adds nothing
          continue;
        }
        if (water.length && isWater(water, q)) {
          waterArea++;
          tierArea[3] += 1; // neither does water
          continue;
        }
        let dmin = Infinity;
        for (const st of near) {
          const d = distM(q, st.coords);
          if (d < dmin) dmin = d;
          if (d <= 800) covering.set(st.id, st);
          if (d <= 1200) touching.set(st.id, st);
        }
        const tr = tierOf(dmin);
        tierArea[tr < 0 ? 3 : tr] += 1;
        if (tr >= 0) {
          const w = TIERS[tr].weight;
          airW += w;
          const a = rw.length ? airAt(q, rw) : Infinity;
          if (a < Infinity) {
            const k = Math.max(0, Math.floor(a / 5) * 5);
            airH.set(k, (airH.get(k) || 0) + w);
            airMin = Math.min(airMin, a);
            airMax = Math.max(airMax, a);
          }
        }
      }
    if (!samples) {
      tierArea[3] = 1;
      samples = 1;
    }
    if (opts && opts.joined) area = samples * step * step; // overlapping outlines count once
    for (let i = 0; i < 4; i++) tierArea[i] = (tierArea[i] / samples) * area;
    waterArea = (waterArea / samples) * area;
    airportArea = (airportArea / samples) * area;
    // height limit if any part of the zone is near an airport
    let airportDist = Infinity;
    if (airports.length) for (const q of poly.concat([c0])) airportDist = Math.min(airportDist, distToRings(q, airports));
    const heightCap = !runways.list && airportDist <= AIRPORT_LIMIT_M ? AIRPORT_MAX_HEIGHT : null;
    const effArea = tierArea[0] * TIERS[0].weight + tierArea[1] * TIERS[1].weight + tierArea[2] * TIERS[2].weight;
    const stations = Array.from(covering.values()).sort((a, b) => distM(c0, a.coords) - distM(c0, b.coords));
    const routes = new Set();
    stations.forEach((st) => (st.routeIds || []).forEach((r) => routes.add(r)));
    return {
      area,
      water,
      waterArea,
      airportArea,
      airportDist,
      heightCap,
      airports: heightCap || airportArea > 0 ? airports : [],
      airHist: [...airH.entries()].sort((a, b) => a[0] - b[0]),
      airW,
      airMin: airMin < Infinity ? Math.round(airMin) : null,
      airMax: airMin < Infinity ? Math.round(airMax) : null,
      effArea,
      tierArea,
      stations,
      lines: routes.size,
      stationIds: stations.map((st) => st.id),
      stationPts: Array.from(touching.values()).map((st) => [st.coords[0], st.coords[1]]),
    };
  }
  function cityPeopleOf(demand) {
    let n = 0;
    if (demand) for (const p of demand.points.values()) if (!isModPoint(p.id)) n += p.residents || 0;
    return n;
  }
  // The city without the people TOD itself brought in: zones are sized from this so they never
  // snowball off each other.
  function baseCityPeople(demand) {
    return Math.max(0, cityPeopleOf(demand) - ((state.ledger && state.ledger.todAdded) || 0));
  }
  const PACE = { slow: 0.5, normal: 1, fast: 2.5 };
  const CYCLE_CHOICES = [1, 3, 7, 14];
  const DEFAULT_SETTINGS = {
    enabled: true,
    organic: true,
    intensity: 1,
    pace: "normal",
    cycleDays: 1, // daily: growth trickles in like a real city
    showOverlay: true,
    linesBehind: true, // buildings hide the transit lines behind them in tilted views
    showAirport: false, // colour the airport height limits on the map (the limits always apply)
    buildingStyle: "blend",
    roadStyle: "game", // game: the map's road colour; classic: the mod's blue; custom: roadColor
    roadColor: "#3d6aa6",
    notify: true,
    cityGrowth: 1, // % per game year
    relocate: 30, // % of zone move-ins that come from existing residents/jobs elsewhere
    nearGrowth: 7, // growth near stations vs away from them (per person)
    nearCap: 3, // fastest growth near stations, as a multiple of the city's rate (organic growth included)
    gamePace: 1,
    autoStreets: true, // fill open land in a zone with a street grid (off: only your streets)
  };

  const POINT_PREFIX = "tod-"; // organic sites
  const ZONE_POINT_PREFIX = "todz-"; // extra points for zones with few existing points
  const MARKER_PREFIX = "todm-"; // marks a demand set that already contains this mod's changes
  const LEDGER_PREFIX = "ledger:";
  const LEDGER_INDEX_KEY = "ledgerIndex";
  const MAX_LEDGERS = 10; // playthroughs kept (each can be a few MB); the oldest is dropped
  const PANEL_ID = "tod-panel";
  const DAY = 86400;
  const SRC = { sites: "tod-sites", zones: "tod-zones", buildings: "tod-buildings", draw: "tod-draw", streets: "tod-streets", closed: "tod-closed" };
  const LYR = {
    sites: "tod-sites-circles",
    zoneClear: "tod-zone-cleared",
    buildings: "tod-buildings-3d",
    streets: "tod-streets-line",
    streetsOver: "tod-streets-over",
    closed: "tod-closed-streets",
    roads3d: "tod-roads-3d",
    zoneLine: "tod-zone-outline",
    protectFill: "tod-protected-fill",
    drawFill: "tod-draw-fill",
    drawLine: "tod-draw-line",
    drawPts: "tod-draw-points",
  };

  let heightMod = 1; // the game's building height scale for the current camera tilt

  // ---------------------------------------------------------------- state
  const state = {
    settings: Object.assign({}, DEFAULT_SETTINGS),
    sessionId: null,
    ledger: null,
    ready: false,
    blocked: false,
    lastCycle: null,
    draw: { phase: "idle", station: null, verts: [], hover: null, proposal: null },
  };
  let loadGen = 0;
  let mapRef = null;
  let panelRegistered = false;

  const listeners = new Set();
  let stateVersion = 0;
  function emit() {
    stateVersion++;
    listeners.forEach((fn) => {
      try {
        fn();
      } catch (e) {
        /* ignore */
      }
    });
  }
  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }
  function useTodState() {
    React.useSyncExternalStore(subscribe, () => stateVersion);
    return state;
  }

  // ---------------------------------------------------------------- helpers
  const EARTH_R = 6371000;
  const RAD = Math.PI / 180;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  function distM(a, b) {
    const cosLat = Math.cos(((a[1] + b[1]) / 2) * RAD);
    const dx = (b[0] - a[0]) * RAD * cosLat * EARTH_R;
    const dy = (b[1] - a[1]) * RAD * EARTH_R;
    return Math.sqrt(dx * dx + dy * dy);
  }
  function bearingRad(a, b) {
    const cosLat = Math.cos(((a[1] + b[1]) / 2) * RAD);
    return Math.atan2((b[0] - a[0]) * cosLat, b[1] - a[1]);
  }
  function offsetLoc(loc, meters, brg) {
    const dLat = ((meters * Math.cos(brg)) / EARTH_R) / RAD;
    const dLng = ((meters * Math.sin(brg)) / (EARTH_R * Math.cos(loc[1] * RAD))) / RAD;
    return [loc[0] + dLng, loc[1] + dLat];
  }
  function hashStr(str) {
    let x = 2166136261;
    for (let i = 0; i < str.length; i++) {
      x ^= str.charCodeAt(i);
      x = Math.imul(x, 16777619);
    }
    return x >>> 0;
  }
  function seededRandom(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function fmt(n) {
    n = Math.round(n);
    if (Math.abs(n) >= 10000) return Math.round(n / 1000) + "k";
    if (Math.abs(n) >= 1000) return (n / 1000).toFixed(1) + "k";
    return String(n);
  }
  function money(n) {
    const a = Math.abs(n);
    const s = n < 0 ? "-$" : "$";
    if (a >= 1e9) return s + (a / 1e9).toFixed(2) + "B";
    if (a >= 1e6) return s + (a / 1e6).toFixed(1) + "M";
    if (a >= 1e3) return s + Math.round(a / 1e3) + "k";
    return s + Math.round(a);
  }
  // Everything the game calls into goes through guard(): an error in the mod is logged (at most
  // once a minute per place) and never reaches the game.
  const lastReport = {};
  function report(where, e) {
    const now = Date.now();
    if (lastReport[where] && now - lastReport[where] < 60000) return;
    lastReport[where] = now;
    console.error(TAG + " error in " + where + " (the game is unaffected)", e);
  }
  function guard(where, fn) {
    return function () {
      try {
        const r = fn.apply(this, arguments);
        if (r && typeof r.then === "function") r.then(null, (e) => report(where, e));
        return r;
      } catch (e) {
        report(where, e);
      }
    };
  }
  function safe(fn, fallback) {
    try {
      const v = fn();
      return v === undefined ? fallback : v;
    } catch (e) {
      return fallback;
    }
  }
  const nowT = () => safe(() => api.gameState.getElapsedSeconds(), 0);
  const pointId = (siteId) => POINT_PREFIX + siteId;
  const siteIdOf = (pid) => (typeof pid === "string" && pid.startsWith(POINT_PREFIX) ? pid.slice(POINT_PREFIX.length) : null);
  const isModPoint = (pid) => typeof pid === "string" && (pid.startsWith(POINT_PREFIX) || pid.startsWith(ZONE_POINT_PREFIX) || pid.startsWith(MARKER_PREFIX));
  const isBlocked = (res) => !!(res && !res.success && /blocked/i.test(res.error || ""));
  const notify = (msg, type) => safe(() => api.ui.showNotification(msg, type || "info", "Transit-oriented development"));

  // geometry (lng/lat rings, open)
  function pointInPolygon(pt, poly) {
    // winding number, not odd-even: outlines joined into one ring (see joinOutlines) may overlap
    let wind = 0;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const xi = poly[i][0], yi = poly[i][1], xj = poly[j][0], yj = poly[j][1];
      if (yi > pt[1] !== yj > pt[1] && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) wind += yi > yj ? 1 : -1;
    }
    return wind !== 0;
  }
  // Several outlines as one ring: all turn the same way and are joined by lines walked there and back,
  // which enclose nothing. Lets a merged District keep the exact shape of every zone in it.
  function joinOutlines(parts) {
    const ccw = parts.map((p) => {
      let a = 0;
      for (let i = 0, j = p.length - 1; i < p.length; j = i++) a += (p[j][0] - p[0][0]) * (p[i][1] - p[0][1]) - (p[i][0] - p[0][0]) * (p[j][1] - p[0][1]);
      return a < 0 ? p.slice().reverse() : p.slice();
    });
    const out = ccw[0].slice(), home = ccw[0][0];
    for (const p of ccw.slice(1)) out.push(home, ...p, p[0]);
    return out;
  }
  const outlinesOf = (z) => z.parts || [z.polygon]; // what to draw, and to measure gaps between
  function polygonAreaM2(poly) {
    const lat0 = poly[0][1];
    const kx = RAD * Math.cos(lat0 * RAD) * EARTH_R;
    const ky = RAD * EARTH_R;
    let a = 0;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) a += poly[j][0] * kx * (poly[i][1] * ky) - poly[i][0] * kx * (poly[j][1] * ky);
    return Math.abs(a / 2);
  }
  function centroid(poly) {
    let x = 0, y = 0;
    for (const p of poly) {
      x += p[0];
      y += p[1];
    }
    return [x / poly.length, y / poly.length];
  }
  const closeRing = (poly) => poly.concat([poly[0]]);
  function circleRing(center, r, n) {
    const out = [];
    for (let i = 0; i <= n; i++) out.push(offsetLoc(center, r, (i / n) * 2 * Math.PI));
    return out;
  }

  function makeGrid(cellM, lat0) {
    const cellLat = cellM / 111320;
    const cellLng = cellM / (111320 * Math.max(0.1, Math.cos(lat0 * RAD)));
    const cells = new Map();
    const key = (ix, iy) => ix * 1000003 + iy;
    return {
      add(loc, item) {
        const k = key(Math.floor(loc[0] / cellLng), Math.floor(loc[1] / cellLat));
        let a = cells.get(k);
        if (!a) cells.set(k, (a = []));
        a.push(item);
      },
      forNear(loc, fn) {
        const ix = Math.floor(loc[0] / cellLng);
        const iy = Math.floor(loc[1] / cellLat);
        for (let dx = -1; dx <= 1; dx++)
          for (let dy = -1; dy <= 1; dy++) {
            const a = cells.get(key(ix + dx, iy + dy));
            if (a) for (let i = 0; i < a.length; i++) fn(a[i]);
          }
      },
    };
  }

  function makePicker(cum, total, items) {
    return () => {
      const r = Math.random() * total;
      let lo = 0;
      let hi = cum.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (cum[mid] <= r) lo = mid + 1;
        else hi = mid;
      }
      return items[lo];
    };
  }

  // Weighted pickers for the far end of a commute from/to `loc` (gravity model, transit bonus).
  function buildSamplers(ctx, loc, exclude) {
    const pts = ctx.pts;
    const cumJ = new Float64Array(pts.length);
    const cumR = new Float64Array(pts.length);
    let tJ = 0;
    let tR = 0;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (!(exclude && exclude.has(p.id)) && !isModPoint(p.id)) {
        const d = distM(loc, p.location);
        if (d >= TUNING.MIN_TRIP_M) {
          const g = (ctx.served[i] ? TUNING.TRANSIT_BONUS : 1) / (1 + Math.pow(d / TUNING.GRAVITY_SCALE_M, 2));
          tJ += (p.jobs || 0) * g;
          tR += (p.residents || 0) * g;
        }
      }
      cumJ[i] = tJ;
      cumR[i] = tR;
    }
    return { pickJob: tJ > 0 ? makePicker(cumJ, tJ, pts) : null, pickHome: tR > 0 ? makePicker(cumR, tR, pts) : null };
  }

  // ---------------------------------------------------------------- game reads
  function allStations() {
    return (safe(() => api.gameState.getStations(), []) || []).filter((s) => s && Array.isArray(s.coords));
  }
  // Lines that run: a train out now (also on a detour, which has a route id of its own), or trains
  // scheduled at any time of day. Many lines have none out at midnight, when the daily growth runs.
  function runningRoutes() {
    const trains = safe(() => api.gameState.getTrains(), null);
    if (!trains) return null;
    const out = new Set(trains.map((t) => t.routeId));
    for (const r of safe(() => api.gameState.getRoutes(), []) || []) {
      if (!r) continue;
      if (r.tempParentId) {
        if (out.has(r.id)) out.add(r.tempParentId);
      } else if (r.trainSchedule ? Object.values(r.trainSchedule).some((n) => n > 0) : r.idealTrainCount > 0) out.add(r.id);
    }
    return out;
  }
  function operatingStations() {
    const stations = allStations();
    const served = runningRoutes();
    return stations.filter((s) => {
      if (s.buildType === "blueprint") return false;
      const routes = s.routeIds || [];
      if (routes.length === 0) return false;
      return served ? routes.some((r) => served.has(r)) : true;
    });
  }
  function stationRidership(id) {
    const r = safe(() => api.gameState.getStationRidership(id), null);
    return r && typeof r.total === "number" ? r.total : 0;
  }
  const ridershipFactor = (rider) => clamp(0.5 + Math.log10(1 + rider / 200) / 2, 0.5, 1.5);
  function hubFactor(routeCount) {
    return Math.min(TUNING.HUB_BONUS_MAX, 1 + TUNING.HUB_BONUS_PER_ROUTE * Math.max(0, (routeCount || 1) - 1));
  }
  function sitePotential(site) {
    return TUNING.BASE_POTENTIAL * state.settings.intensity * hubFactor(site.routes);
  }
  function siteStatus(site, t) {
    if (!site.live) return "idle";
    if ((t - site.openedT) / DAY < TUNING.PLANNING_DAYS) return "planning";
    if (sitePotential(site) - (site.residents + site.jobs) < TUNING.POP_CHUNK) return "built";
    return "building";
  }
  const STATUS_CODE = { planning: 0, building: 1, built: 2, idle: 3 };

  // ---------------------------------------------------------------- zones: model
  function hkBuilt(z, t) {
    const from = z.buildFrom || 0;
    const age = (t - z.buildStartT) / DAY - demoDays(z);
    return from + (z.capacity - from) * clamp(age / conDays(z), 0, 1);
  }
  function zoneBuiltNow(z, t) {
    return z.model === "build" ? hkBuilt(z, t) : z.built || 0;
  }
  function zoneStage(z, t) {
    const built = zoneBuiltNow(z, t);
    if (z.model === "build") {
      const age = (t - z.buildStartT) / DAY;
      if (age < demoDays(z)) return { key: "demolition", text: "Demolition, " + Math.ceil(demoDays(z) - age) + "d left" };
      if (built < z.capacity) {
        const pct = Math.round((100 * built) / z.capacity);
        return { key: "construction", text: (isDistrict(z) ? "Phase " + Math.min(3, 1 + Math.floor((3 * (age - demoDays(z))) / conDays(z))) + " of 3, " : "Construction ") + pct + "%" };
      }
      return { key: "complete", text: "Complete" };
    }
    const age = (t - (z.planT || z.createdT)) / DAY;
    if (age < permitDays(z)) return { key: "permits", text: (isDistrict(z) ? "Master plan, " : "Rezoned, permits ") + Math.ceil(permitDays(z) - age) + "d left" };
    if (built < z.capacity) return { key: "developing", text: "Developing " + Math.round((100 * built) / z.capacity) + "%" + (z.brake < 0.95 ? " · slowed, " + Math.round(100 * (z.empty || 0)) + "% empty" : "") };
    return { key: "complete", text: "Built out" };
  }
  function zoneFundCost(z, t) {
    const remaining = Math.max(0, z.capacity - zoneBuiltNow(z, t));
    return remaining * costPerPerson(z.density, z.lines || 1) + (z.built > 0 ? 0 : z.areaM2 * TUNING.HK_DEMOLITION_PER_M2 * (isDistrict(z) ? 2 : 1));
  }
  const rentText = (rate) => "$" + (Math.round(rate.day / 10) * 10).toLocaleString("en-US");
  // what a funded zone pays each game day with the people it has now
  const zoneRentDay = (z) => (z.model === "build" ? ((z.occR || 0) + (z.occJ || 0)) * rentRate(z).day : 0);
  // Rents follow the area: how many jobs and people are close by, against a typical resident's
  // neighbourhood in the same city, plus a bit more for each line that stops there.
  const RENT_REACH_M = 1500;
  const rentCache = { sid: null, day: -1, refDay: -1, ref: 0, rates: new Map() };
  function nearbyActivity(pts, loc) {
    const kx = 111320 * Math.cos(loc[1] * RAD), far = 4 * RENT_REACH_M;
    let sum = 0;
    for (const p of pts) {
      const dx = (p.location[0] - loc[0]) * kx, dy = (p.location[1] - loc[1]) * 111320;
      if (dx > far || dx < -far || dy > far || dy < -far) continue;
      sum += ((p.jobs || 0) + 0.5 * (p.residents || 0)) * Math.exp(-Math.sqrt(dx * dx + dy * dy) / RENT_REACH_M);
    }
    return sum;
  }
  // z: a zone or a proposal. Returns { area: x the city's typical neighbourhood, year, day } per person.
  function rentRate(z) {
    const day = Math.floor(nowT() / DAY), c = rentCache;
    if (c.sid !== state.sessionId || day < c.refDay) Object.assign(c, { sid: state.sessionId, day: -1, refDay: -1, ref: 0 });
    if (c.day !== day) {
      c.day = day;
      c.rates.clear();
    }
    const center = z.center || centroid(z.polygon), lines = clamp(Math.round(linesNow(z)) || 1, 1, 4);
    const key = center[0].toFixed(5) + "," + center[1].toFixed(5);
    let area = c.rates.get(key);
    if (area === undefined) {
      const demand = safe(() => api.gameState.getDemandData(), null);
      const pts = demand && demand.points ? Array.from(demand.points.values()).filter((p) => p && Array.isArray(p.location)) : [];
      if (pts.length && (c.refDay < 0 || day - c.refDay >= 30)) {
        // the median over about 300 residents spread evenly through the city
        const all = pts.reduce((x, p) => x + (p.residents || 0), 0), got = [];
        let run = 0, next = all / 600;
        for (const p of pts) {
          run += p.residents || 0;
          if (run < next || all <= 0) continue;
          const v = nearbyActivity(pts, p.location);
          for (; next <= run && got.length < 300; next += all / 300) got.push(v);
        }
        got.sort((a, b) => a - b);
        c.ref = got.length ? got[got.length >> 1] : 0;
        c.refDay = day;
      }
      area = c.ref > 0 ? clamp(Math.sqrt(nearbyActivity(pts, center) / c.ref), TUNING.RENT_AREA_MIN, TUNING.RENT_AREA_MAX) : 1;
      if (pts.length) c.rates.set(key, area);
    }
    const year = TUNING.RENT_PER_PERSON_YEAR * area * (1 + TUNING.RENT_PER_LINE * (lines - 1)) * (isDistrict(z) ? 1.5 : 1);
    return { area, year, day: year / TUNING.RENT_DAYS_PER_YEAR };
  }
  const rentArea = (a) => (a >= 2.2 ? "prime" : a >= 1.4 ? "strong" : a >= 0.9 ? "average" : "quiet") + " area";

  // Street centre lines inside a zone, read from the map's rendered road layers (zone must be on screen).
  // The game draws roads itself (not as map layers), so read its roads file once per city:
  // the same /data/<CITY>/roads.geojson its local data server hands to the game.
  const ROAD_CELL = 0.002; // degrees, about 200 m
  const ROAD_CLEAR = { highway: 16, major: 10, minor: 6 };
  const ROAD_HALF_M = { highway: 6, major: 4, medium: 3, minor: 2, pedestrian: 1 }; // half the width the game draws them
  const roads = { city: null, index: null, loading: null, source: null };
  const roadCell = (x, y) => Math.floor(x / ROAD_CELL) + ":" + Math.floor(y / ROAD_CELL);
  function cityCode() {
    return safe(() => api.utils.getCityCode(), null) || safe(() => api.gameState.getCityCode(), null) || safe(() => api.getCityCode(), null);
  }
  async function readMaybeGzip(res) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf[0] === 0x1f && buf[1] === 0x8b && typeof DecompressionStream === "function") {
      const out = await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
      return out;
    }
    return new TextDecoder().decode(buf);
  }
  const roadUrls = (code) => dataUrls(code, "roads");
  async function dataUrls(code, file, ext) {
    ext = ext || ".geojson";
    const urls = [];
    const seen = safe(() => performance.getEntriesByType("resource").map((e) => e.name), []) || [];
    for (const u of seen) if (u.includes("/" + file + ext)) urls.push(u);
    const base = new Set();
    for (const u of seen) {
      const m = u.match(/^(https?:\/\/(?:127\.0\.0\.1|localhost):\d+)\//);
      if (m) base.add(m[1]);
    }
    // the game's preload exposes window.electronAPI; otherwise look at plain values only (no getters)
    const own = (k) => safe(() => { const d = Object.getOwnPropertyDescriptor(window, k); return d && "value" in d ? d.value : null; }, null);
    const isBridge = (o) => o && typeof o === "object" && typeof o.getDataServerPort === "function";
    const bridge = isBridge(own("electronAPI")) ? own("electronAPI") : Object.keys(window).map(own).find(isBridge);
    if (bridge) {
      const port = await Promise.resolve(safe(() => bridge.getDataServerPort(), null)).catch(() => null);
      if (port) base.add("http://127.0.0.1:" + port);
    }
    for (const b of base) urls.push(b + "/data/" + code + "/" + file + ext, b + "/data/" + code + "/" + file + ext + ".gz");
    urls.push("/data/" + code + "/" + file + ext);
    return [...new Set(urls)];
  }
  function indexRoads(fc) {
    const index = new Map();
    let n = 0;
    for (const f of fc.features || []) {
      const g = f.geometry, pr = f.properties || {};
      if (!g || pr.structure === "tunnel") continue; // towers can sit over tunnels
      const clear = ROAD_CLEAR[pr.roadClass] || ROAD_CLEAR.minor;
      const lines = g.type === "LineString" ? [g.coordinates] : g.type === "MultiLineString" ? g.coordinates : [];
      for (const line of lines) {
        const road = { name: pr.name, line, half: ROAD_HALF_M[pr.roadClass] || ROAD_HALF_M.minor }; // what the game puts one street name on
        for (let i = 1; i < line.length; i++) {
          const a = line[i - 1], b = line[i], sg = [a, b, clear, road];
          const x0 = Math.floor(Math.min(a[0], b[0]) / ROAD_CELL), x1 = Math.floor(Math.max(a[0], b[0]) / ROAD_CELL);
          const y0 = Math.floor(Math.min(a[1], b[1]) / ROAD_CELL), y1 = Math.floor(Math.max(a[1], b[1]) / ROAD_CELL);
          for (let x = x0; x <= x1; x++)
            for (let y = y0; y <= y1; y++) {
              const k = x + ":" + y;
              const arr = index.get(k);
              if (arr) arr.push(sg);
              else index.set(k, [sg]);
            }
          n++;
        }
      }
    }
    return { index, n };
  }
  function loadRoads() {
    const code = cityCode();
    if (!code) return Promise.resolve(false);
    if (roads.city === code && (roads.index || roads.loading)) return roads.loading || Promise.resolve(true);
    roads.city = code;
    roads.index = null;
    roads.loading = (async () => {
      for (const url of await roadUrls(code)) {
        try {
          const res = await fetch(url);
          if (!res.ok) continue;
          const text = await readMaybeGzip(res);
          if (!/^\s*\{/.test(text)) continue;
          const { index, n } = indexRoads(JSON.parse(text));
          if (!n) continue;
          if (roads.city !== code) return false;
          roads.index = index;
          roads.source = url;
          setTimeout(guard("roads read", redrawStreets), 0); // where streets end depends on them
          console.log(TAG + " read " + n + " road segments for " + code);
          return true;
        } catch (e) {
          /* try the next place */
        }
      }
      console.warn(TAG + " could not read the roads for " + code + "; towers fall back to the game's street check");
      return false;
    })().finally(() => (roads.loading = null));
    return roads.loading;
  }
  function roadsInPolygon(poly, padM) {
    if (!roads.index) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of poly) {
      minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]);
      minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
    }
    const py = padM / 111320, px = py / Math.max(0.01, Math.cos(minY * RAD));
    const out = new Set();
    for (let x = Math.floor((minX - px) / ROAD_CELL); x <= Math.floor((maxX + px) / ROAD_CELL); x++)
      for (let y = Math.floor((minY - py) / ROAD_CELL); y <= Math.floor((maxY + py) / ROAD_CELL); y++) for (const sg of roads.index.get(x + ":" + y) || []) out.add(sg);
    const shut = closedKeys();
    return shut.size ? [...out].filter((sg) => !shut.has(roadKey(sg[0], sg[1]))) : [...out];
  }
  // City streets the player closed: L.closedRoads [{pts, w, t}], one block each, exactly as in the roads
  // file. The game can't remove them, so they are painted over (see closedData) and built on.
  const roadKey = (a, b) => { const x = a[0] + "," + a[1], y = b[0] + "," + b[1]; return x < y ? x + "|" + y : y + "|" + x; };
  let shutSet = new Set(), shutVer = -1;
  function closedKeys() {
    if (shutVer !== cityVer) {
      shutSet = new Set();
      for (const c of cityList("closedRoads")) for (let i = 1; i < c.pts.length; i++) shutSet.add(roadKey(c.pts[i - 1], c.pts[i]));
      shutVer = cityVer;
    }
    return shutSet;
  }
  // ---- the game's construction checks
  // Tracks are checked against an index of the city's roads and one of its buildings. Neither is changed: what the
  // player removed is left out of the answers, so bringing it back works at any time.
  const openRoads = new WeakMap(); // road -> { shut, items: what is left of it, or null when all of it is }
  function openParts(item, shut) {
    const f = item && item.feature, g = f && f.geometry;
    if (!g || g.type !== "LineString") return null;
    const hit = openRoads.get(item);
    if (hit && hit.shut === shut) return hit.items;
    const pts = g.coordinates, runs = [];
    let run = null, cut = false;
    for (let i = 1; i < pts.length; i++) {
      if (shut.has(roadKey(pts[i - 1], pts[i]))) (cut = true), (run = null);
      else if (run) run.push(pts[i]);
      else runs.push((run = [pts[i - 1], pts[i]]));
    }
    const items = !cut ? null : runs.map((c) => { const [minX, minY, maxX, maxY] = ringBox(c); return { ...item, minX, minY, maxX, maxY, feature: { ...f, bbox: undefined, geometry: { type: "LineString", coordinates: c } } }; });
    openRoads.set(item, { shut, items });
    return items;
  }
  function hookRoads(index) {
    if (index.search.tod) return;
    const own = index.search, fn = function (box) {
      const all = own.call(this, box), shut = safe(closedKeys, null);
      if (!shut || !shut.size) return all;
      return safe(() => all.flatMap((it) => { const left = openParts(it, shut); return left ? left.filter((x) => x.maxX >= box.minX && x.minX <= box.maxX && x.maxY >= box.minY && x.minY <= box.maxY) : [it]; }), all);
    };
    fn.tod = own;
    index.search = fn;
  }
  function hookBuildings(det) {
    if (det.forEachBuildingInCell.tod) return;
    const own = det.forEachBuildingInCell;
    let seen = new Map(), of = null;
    const fn = function (col, row, cb) {
      const gone = wipedSet();
      if (!gone.size) return own.call(this, col, row, cb);
      if (of !== gone) (of = gone), (seen = new Map());
      return own.call(this, col, row, (i) => {
        if (!seen.has(i)) seen.set(i, safe(() => { const b = det.getBuilding(i); return (b.osmIds || []).some((id) => gone.has(String(id))); }, false));
        return seen.get(i) ? undefined : cb(i);
      });
    };
    fn.tod = own;
    det.forEachBuildingInCell = fn;
  }
  const isRoadIndex = (v) => {
    if (!v || typeof v !== "object" || typeof v.search !== "function" || !v.data || !Array.isArray(v.data.children)) return false;
    let n = v.data;
    while (n && !n.leaf) n = n.children && n.children[0];
    const it = n && n.children[0];
    return !!(it && it.feature && it.feature.geometry);
  };
  const isBuildingIndex = (v) => !!v && typeof v === "object" && typeof v.forEachBuildingInCell === "function" && typeof v.getBuilding === "function";
  // Both are held by the component the map lives in. Loading another city replaces them, so this is called again
  // while the pointer is on the map.
  function hookWorld() {
    const map = getMap(), found = { roads: 0, buildings: 0 };
    let el = map && safe(() => map.getContainer(), null), key = null;
    while (el && !(key = Object.keys(el).find((k) => /^__react(Fiber|InternalInstance)\$/.test(k)))) el = el.parentElement;
    if (!el) return found;
    const look = (f) => {
      for (let h = f && f.memoizedState, n = 0; h && typeof h === "object" && "next" in h && n < 500; h = h.next, n++) {
        const v = h.memoizedState;
        if (isRoadIndex(v)) hookRoads(v), found.roads++;
        else if (isBuildingIndex(v)) hookBuildings(v), found.buildings++;
      }
    };
    for (let f = el[key]; f; f = f.return) look(f), look(f.alternate);
    return found;
  }
  let worldT = 0;
  function hookWorldSoon() {
    if (Date.now() - worldT < 1000 || !(cityList("closedRoads").length || cityList("wiped").length)) return;
    worldT = Date.now();
    const found = safe(hookWorld, null);
    // @dev-start
    if (found && !hookWorld.told) (hookWorld.told = true), console.log(TAG + " construction checks found: " + found.roads + " road, " + found.buildings + " building");
    // @dev-end
  }
  // City buildings the player wiped: L.wiped [{ id, t }], by the id both the map and the game's checks use
  let wipedOf = null, wiped = new Set(), wipeVer = 0;
  function wipedSet() {
    const list = cityList("wiped");
    if (list !== wipedOf && (list.length || wiped.size)) (wiped = new Set(list.map((x) => String(x.id)))), wipeVer++;
    wipedOf = list;
    return wiped;
  }

  const sameSpot = (p, q) => p[0] === q[0] && p[1] === q[1];
  const roadsAt = (q) => { // the city's road pieces that end at this point
    const out = new Set(), e = 1e-7;
    for (const x of [q[0] - e, q[0] + e]) for (const y of [q[1] - e, q[1] + e]) for (const sg of (roads.index && roads.index.get(roadCell(x, y))) || []) if (sameSpot(sg[0], q) || sameSpot(sg[1], q)) out.add(sg);
    return [...out];
  };
  // The block of city street at loc, from junction to junction: {pts, w: half its width in m}, or null.
  function cityBlockAt(loc, tol) {
    if (!roads.index) return null;
    const kx = 111320 * Math.cos(loc[1] * RAD), cx = Math.floor(loc[0] / ROAD_CELL), cy = Math.floor(loc[1] / ROAD_CELL);
    let best = null, bd = tol;
    for (let x = cx - 1; x <= cx + 1; x++)
      for (let y = cy - 1; y <= cy + 1; y++)
        for (const sg of roads.index.get(x + ":" + y) || []) {
          const d = segDistance(loc, sg[0], sg[1], kx, 111320).d;
          if (d < bd) (bd = d), (best = sg);
        }
    return best && blockOf(best);
  }
  // The whole block a piece of road is part of: from junction to junction
  function blockOf(best) {
    const used = new Set([best]), pts = [best[0], best[1]];
    const walk = (add, end) => {
      for (let n = 0; n < 500; n++) {
        const q = end(), next = roadsAt(q);
        if (next.length !== 2) return; // a junction or a dead end
        const sg = next.find((x) => !used.has(x));
        if (!sg) return; // a loop
        used.add(sg);
        add(sameSpot(sg[0], q) ? sg[1] : sg[0]);
      }
    };
    walk((q) => pts.push(q), () => pts[pts.length - 1]);
    walk((q) => pts.unshift(q), () => pts[0]);
    return { pts, w: Math.max(...[...used].map((sg) => sg[2])), segs: used };
  }
  // Every block of the city's streets that comes near a box [x0, y0, x1, y1], without the freeways.
  // seen (piece of road -> its block) is kept while the box is dragged.
  // Gives up (null) when there are more than max.
  function blocksNear(box, seen, max) {
    const out = new Set(), [x0, y0, x1, y1] = box.map((v) => Math.floor(v / ROAD_CELL));
    if (!roads.index) return [];
    const add = (list) => {
      for (const sg of list || []) {
        let b = seen.get(sg);
        if (!b) {
          const { pts, w, segs } = blockOf(sg);
          b = { pts, w };
          segs.forEach((q) => seen.set(q, b));
        }
        if (b.w < ROAD_CLEAR.highway) out.add(b);
      }
      return out.size > max;
    };
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > roads.index.size) {
      for (const list of roads.index.values()) if (add(list)) return null;
    }
    else for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) if (add(roads.index.get(x + ":" + y))) return null;
    return [...out];
  }
  // Zones laid out before the roads could be read get laid out again, once.
  function fillOldZoneGaps() {
    const L = state.ledger;
    if (!L || state.blocked) return;
    let n = 0;
    for (const z of liveZones(L))
      if (z.gapFill !== 1) {
        const r = fillZoneGaps(z);
        if (r.blocked) break;
        n += r.added.length;
      }
    if (n) {
      saveLedger();
      refreshMap(true);
      console.log(TAG + " added " + n + " bubble(s) to empty parts of zones");
    }
  }
  function relayoutZones() {
    const L = state.ledger;
    if (!L || !roads.index) return;
    let n = 0;
    for (const z of liveZones(L)) stampEdits(z);
    for (const z of liveZones(L))
      if (layoutStale(z)) {
        z.towers = null;
        zoneFootprints(z);
        n++;
      }
    if (n) {
      saveLedger();
      refreshMap(true);
      console.log(TAG + " laid out " + n + " zone(s) along the city's streets");
    }
    fillZones();
  }
  // Older zones get their block interiors filled one at a time, so the game never stops for long.
  let fillTimer = null;
  function fillZones() {
    clearTimeout(fillTimer);
    const L = state.ledger;
    const z = L && roads.index && liveZones(L).find((x) => x.towers && (x.layout || 0) < LAYOUT_VERSION && !layoutStale(x));
    if (!z) return;
    if (safe(() => fillZone(z), null)) refreshMap(true);
    z.layout = LAYOUT_VERSION;
    saveLedgerSoon();
    fillTimer = setTimeout(fillZones, 150);
  }
  function roadSegmentsFor(poly) {
    const fromFile = roadsInPolygon(poly, 80);
    if (fromFile) return fromFile; // an empty list means: no roads here
    const map = getMap();
    if (!map || typeof map.queryRenderedFeatures !== "function" || typeof map.project !== "function") return null;
    const layers = (safe(() => map.getStyle().layers, []) || [])
      .filter((l) => l.type === "line" && /road|street|highway|motorway|primary|secondary|tertiary|residential|path/i.test(l.id) && !String(l.id).startsWith("tod-"))
      .map((l) => l.id);
    if (!layers.length) return null;
    const px = poly.map((c) => map.project(c));
    const xs = px.map((q) => q.x), ys = px.map((q) => q.y);
    const feats = safe(() => map.queryRenderedFeatures([[Math.min(...xs) - 30, Math.min(...ys) - 30], [Math.max(...xs) + 30, Math.max(...ys) + 30]], { layers }), []) || [];
    const segs = [];
    for (const f of feats) {
      const g = f.geometry;
      if (!g) continue;
      const lines = g.type === "LineString" ? [g.coordinates] : g.type === "MultiLineString" ? g.coordinates : [];
      for (const line of lines) for (let i = 1; i < line.length; i++) segs.push([line[i - 1], line[i]]);
    }
    return segs.length ? segs : null;
  }
  // distance (m) from point c to segment ab, plus the segment's bearing
  function segDistance(c, a, b, kx, ky) {
    const ax = (a[0] - c[0]) * kx, ay = (a[1] - c[1]) * ky, bx = (b[0] - c[0]) * kx, by = (b[1] - c[1]) * ky;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const tt = len2 > 0 ? clamp(-(ax * dx + ay * dy) / len2, 0, 1) : 0;
    const qx = ax + tt * dx, qy = ay + tt * dy;
    return { d: Math.sqrt(qx * qx + qy * qy), ang: Math.atan2(dy, dx) };
  }

  // New streets for open land (rail yards, parking lots, cleared sites) inside a zone: a grid
  // turned to match the roads around it, joined up to them. Streets the player draws count as
  // roads, and the grid fills in around them.
  const STREET_OPEN_M = 45; // land this far from any road counts as open
  const BLOCK_M = { low: 75, mid: 95, high: 115, district: 135 };
  function planStreets(z, poly, segs, kx, ky) {
    const user = zoneUserStreets(z).filter((l) => l && l.length >= 2);
    const userSegs = [];
    for (const l of user) for (let i = 1; i < l.length; i++) userSegs.push([l[i - 1], l[i]]);
    const all = (segs || []).concat(userSegs);
    const c0 = centroid(poly);
    const toM = (p) => [(p[0] - c0[0]) * kx, (p[1] - c0[1]) * ky];
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of poly.map(toM)) {
      minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]);
      minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
    }
    const pad = STREET_OPEN_M + 20;
    const near = all.filter(([a, b]) => {
      const A = toM(a), B = toM(b);
      return Math.max(A[0], B[0]) > minX - pad && Math.min(A[0], B[0]) < maxX + pad && Math.max(A[1], B[1]) > minY - pad && Math.min(A[1], B[1]) < maxY + pad;
    });
    // without road data from the map, ask the game about each spot (a limited number of times)
    let gameChecks = 0;
    const roadDist = (q) => {
      let d = Infinity;
      for (const [a, b] of near) d = Math.min(d, segDistance(q, a, b, kx, ky).d);
      if (!segs && d >= STREET_OPEN_M) {
        if (gameChecks++ > 400) return 0;
        const hits = safe(() => api.gameState.getStreetsAt(q, STREET_OPEN_M), null);
        if (!Array.isArray(hits)) return 0; // nothing to go on: leave it alone
        if (hits.length) return STREET_OPEN_M / 2;
      }
      return d;
    };
    // grid direction: the most common road bearing, folded to 90°
    let sx = 0, sy = 0;
    for (const [a, b] of near) {
      const dx = (b[0] - a[0]) * kx, dy = (b[1] - a[1]) * ky, len = Math.hypot(dx, dy), an = Math.atan2(dy, dx) * 4;
      sx += len * Math.cos(an);
      sy += len * Math.sin(an);
    }
    const ang = sx || sy ? Math.atan2(sy, sx) / 4 : 0;
    const ca = Math.cos(ang), sa = Math.sin(ang);
    const toLL = (u, v) => [+(c0[0] + (u * ca - v * sa) / kx).toFixed(6), +(c0[1] + (u * sa + v * ca) / ky).toFixed(6)];
    const span = Math.hypot(maxX - minX, maxY - minY) / 2 + 10;
    if (!autoStreetsOn()) return user;
    const block = BLOCK_M[z.density] || 110;
    const offset = ((hashStr(z.id) % 1000) / 1000) * block;
    const STEP = 8;
    const usable = (q) => pointInPolygon(q, poly) && !isWater(z.water, q) && !(z.airports && z.airports.length && inAnyRing(q, z.airports));
    const lines = [];
    for (const fam of [0, 1]) {
      for (let s = -span + offset; s <= span; s += block) {
        const at = (t) => (fam ? toLL(s, t) : toLL(t, s));
        let run = null;
        const close = () => {
          if (run && run[1] - run[0] >= block * 0.6) {
            // reach out to the nearest road so the new street is connected
            const grow = (t, dir) => {
              for (let k = 0; k < 8; k++) {
                const q = at(t + dir * STEP);
                if (!usable(q)) break;
                t += dir * STEP;
                if (roadDist(q) < 5) break;
              }
              return t;
            };
            lines.push([at(grow(run[0], -1)), at(grow(run[1], 1))]);
          }
          run = null;
        };
        for (let t = -span; t <= span; t += STEP) {
          const q = at(t);
          if (usable(q) && roadDist(q) >= STREET_OPEN_M) run = run ? [run[0], t] : [t, t];
          else close();
        }
        close();
      }
    }
    return lines.concat(user);
  }
  const autoStreetsOn = () => state.settings.autoStreets !== false;

  // ---------------------------------------------------------------- building layout
  // With road data, buildings go on lots along every street front, the way real blocks fill
  // up: each lot faces its street, set back a little, with frontages and depths that vary.
  // Leftover land inside big blocks gets a few larger lots. Without road data they scatter.
  const LOT = {
    low: { f: [8, 20], d: [10, 18], gap: [0, 2], set: [1, 3] },
    mid: { f: [14, 38], d: [14, 26], gap: [0, 0.6], set: [0.5, 2] },
    high: { f: [18, 46], d: [18, 36], gap: [1, 5], set: [2, 5] },
    district: { f: [24, 56], d: [24, 46], gap: [2, 6], set: [2, 6] },
  };
  const TOWER_MIN_WIDTH_M = 30; // narrower lots get mid-rise instead of a tower
  const TOWER_MAX_SLENDER = 6; // a tower is at most 6 times as tall as its lot is wide
  // Lot sizes by what goes on them: towers need big lots so they get a wide base.
  const LOT_CLASS = {
    tower: { high: { f: [34, 60], d: [30, 50] }, district: { f: [40, 70], d: [36, 60] } },
    mid: { f: [28, 60], d: [22, 36] }, // mid-rise blocks run along the street, like real ones
    low: { f: [9, 20], d: [11, 18] },
  };
  // chance of [tower, mid] by distance tier; the rest is low-rise
  const CLASS_ODDS = {
    high: [[0.55, 0.3], [0.3, 0.45], [0.1, 0.45]],
    district: [[0.7, 0.22], [0.45, 0.35], [0.15, 0.45]],
    mid: [[0, 0.8], [0, 0.7], [0, 0.55]],
    low: [[0, 0], [0, 0], [0, 0]],
  };
  function lotClass(z, tier, rnd, dmin) {
    const base = (CLASS_ODDS[z.density] || CLASS_ODDS.high)[Math.max(0, tier)] || [0, 0];
    // towers crowd around the station: much likelier in the first 250 m, rarer further out
    const near = dmin == null ? 1 : clamp(1.5 - dmin / 400, 0.3, 1.5);
    const tw = Math.min(0.9, base[0] * near);
    const odds = [tw, Math.min(1 - tw, base[1])];
    const x = rnd();
    return x < odds[0] ? "tower" : x < odds[0] + odds[1] ? "mid" : "low";
  }
  function lotDims(z, cls, rnd) {
    const P = LOT[z.density] || LOT.high;
    const C = cls === "tower" ? LOT_CLASS.tower[z.density] || LOT_CLASS.tower.high : z.density === "low" && cls === "low" ? P : LOT_CLASS[cls];
    return { f: rr(rnd, C.f), d: rr(rnd, C.d) };
  }
  const LAYOUT_VERSION = 9; // 9: buildings widened into the empty middle of their blocks (see fillZone); 4: towers no longer squeezed by short road pieces; 5: funded towers build to the limit; 6: airport surfaces; 7: big mid/low-rise lots
  // rezoned zones are unchanged by 5, so only funded ones are laid out again
  const layoutStale = (z) => {
    const v = z.layout || 0;
    return v < 4 || (v < 5 && z.model === "build") || (v < 6 && nearRunway(z)) || (v < 7 && (z.density === "mid" || z.density === "low")) || v > LAYOUT_VERSION;
  };
  // only zones under an airport surface change with 6
  const nearRunway = (z) => !!(z.heightCap || (runways.list && z.polygon.concat([z.center || centroid(z.polygon)]).some((q) => airAt(q) < Infinity)));
  const rr = (rnd, [a, b]) => a + rnd() * (b - a);
  function placeTowers(z, pins) {
    const poly = z.polygon;
    const rnd = seededRandom(hashStr(z.id));
    const lat0 = poly[0][1];
    const kx = 111320 * Math.cos(lat0 * RAD), ky = 111320;
    const type = ZONE_TYPES[z.type] || ZONE_TYPES.mixed;
    const dens = DENSITIES[z.density] || DENSITIES.high;
    const spts = z.stationPts && z.stationPts.length ? z.stationPts : null;
    const gameSegs = roadSegmentsFor(poly);
    z.layout = roads.index ? LAYOUT_VERSION : 1;
    z.streets = planStreets(z, poly, gameSegs, kx, ky);
    const removed = cityList("closedRoads").filter((c) => c.gen && lineTouches(c.pts, poly)).map((c) => c.pts);
    if (removed.length) {
      const grid = new Set(gridOf(z)), on = nearLines(segsOf(removed), 15);
      z.streets = z.streets.filter((l) => !grid.has(l) || !on([(l[0][0] + l[l.length - 1][0]) / 2, (l[0][1] + l[l.length - 1][1]) / 2]) || !on(l[0]) || !on(l[l.length - 1]));
    }
    const newSegs = [];
    for (const l of z.streets) for (let i = 1; i < l.length; i++) newSegs.push([l[i - 1], l[i], 6]);
    const segs = gameSegs || newSegs.length ? (gameSegs || []).concat(newSegs) : null;
    const lots = gameSegs && segs.length ? placeLots(z, poly, segs, kx, ky, rnd, spts, dens, type, null, { pins }) : null;
    return lots && lots.length >= 3 ? lots : scatterTowers(z, poly, segs, gameSegs, kx, ky, rnd, spts, dens, type);
  }
  // Work on the lots a zone already has, without laying it out again. Without opt (zones from before
  // version 9) every building widens into the empty ground around it. With opt, only ground near a change
  // is touched: opt.near(lngLat) says where, opt.cut has the new street pieces buildings must clear.
  // Returns the edited buildings that had to go, or null if it can't work here.
  function fillZone(z, opt) {
    const poly = z.polygon, gameSegs = roadSegmentsFor(poly);
    const newSegs = [];
    for (const l of z.streets || []) for (let i = 1; i < l.length; i++) newSegs.push([l[i - 1], l[i], 6]);
    const segs = (gameSegs || []).concat(newSegs);
    if (!segs.length || !z.towers || !z.towers.length) return null;
    const spts = z.stationPts && z.stationPts.length ? z.stationPts : null;
    const kx = 111320 * Math.cos(poly[0][1] * RAD), n = z.towers.length;
    const r = placeLots(z, poly, segs, kx, 111320, seededRandom(hashStr(z.id)), spts, DENSITIES[z.density] || DENSITIES.high, ZONE_TYPES[z.type] || ZONE_TYPES.mixed, z.towers, opt || {});
    z.layout = LAYOUT_VERSION;
    // new ones spread evenly through the building order, so a half-built zone stays about as far along
    const all = r.lots.map((t, i) => [i / n, t]).filter((x) => x[1]).concat(r.add.map((t, i) => [(i + 0.5) / r.add.length, t]));
    z.towers = all.sort((a, b) => a[0] - b[0]).map((x) => x[1]);
    if (r.legacy) z.legacy = r.legacy;
    covered.delete(z.id);
    scheduleScan(300);
    return r.lost;
  }
  // Every edit remembers the lot it was made on, so a new layout can put that building back first.
  function stampEdits(z) {
    if (!z.edits) return;
    for (const fp of (z.towers || []).concat(z.legacy || [])) {
      const e = lotEdit(z, fp);
      if (e && !e.lot) e.lot = { ring: fp.ring, height: fp.height, lm: fp.lm, ov: fp.ov };
    }
  }
  // The edited lots a new layout keeps as they are. A height limit makes a new signature tower, so the
  // old one isn't kept there; its edit passes to the new one (remapEdits).
  function pinnedLots(z) {
    const out = [], old = new Set((z.legacy || []).map(editKey));
    for (const [k, e] of Object.entries(z.edits || {})) {
      if (!e.lot || old.has(k) || (e.lm && z.maxHeight)) continue;
      const c = lotCenter(e.lot.ring);
      if (!pointInPolygon(c, z.polygon) || lotTouchesProtected(z, e.lot.ring)) continue;
      const fp = { ring: e.lot.ring, height: z.maxHeight && !e.h ? Math.min(e.lot.height, z.maxHeight) : e.lot.height };
      if (e.lot.lm && !z.maxHeight) fp.lm = e.lot.lm;
      if (e.lot.ov) fp.ov = e.lot.ov;
      const nk = editKey(fp);
      if (nk !== k) {
        if (z.edits[nk]) continue;
        z.edits[nk] = e;
        delete z.edits[k];
      }
      out.push(fp);
    }
    return out;
  }
  // smallest plan each class starts from inside a block; from there it grows until it meets something
  const FILL_SEED = { tower: [36, 32], mid: [22, 18], low: [14, 11] };
  // how wide and deep a building on the street may get when it widens into its block
  const WIDEN = { tower: [84, 70], mid: [90, 48], low: [36, 32] };
  const FILL_TOP_M = 100; // buildings inside a block stay below the towers on the street
  // keep, opt: work on these lots instead of making new ones (see fillZone); opt.pins: lots to keep in a new layout
  const FACE_ROW_M = { low: 24, mid: 32, high: 38, district: 40 }; // buildings this close to the middle of a new street are its first row
  function placeLots(z, poly, segs, kx, ky, rnd, spts, dens, type, keep, opt) {
    const near = keep && opt.near;
    const c0 = centroid(poly);
    const M = (p) => [(p[0] - c0[0]) * kx, (p[1] - c0[1]) * ky];
    const LL = (x, y) => [+(c0[0] + x / kx).toFixed(6), +(c0[1] + y / ky).toFixed(6)];
    const polyM = poly.map(M);
    const airM = (z.airports || []).map((r) => r.map(M));
    const stM = (spts || []).map(M);
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of polyM) {
      minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]);
      minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
    }
    const P = LOT[z.density] || LOT.high;
    // streets in metres, with a 40 m grid for quick lookups
    const S = [];
    for (const [a, b, cl] of segs) {
      const A = M(a), B = M(b);
      if (Math.max(A[0], B[0]) < minX - 80 || Math.min(A[0], B[0]) > maxX + 80 || Math.max(A[1], B[1]) < minY - 80 || Math.min(A[1], B[1]) > maxY + 80) continue;
      S.push({ A, B, cl: cl || 7 });
    }
    const segDist = (p, s) => {
      const dx = s.B[0] - s.A[0], dy = s.B[1] - s.A[1], l2 = dx * dx + dy * dy || 1;
      const t = clamp(((p[0] - s.A[0]) * dx + (p[1] - s.A[1]) * dy) / l2, 0, 1);
      return Math.hypot(s.A[0] + t * dx - p[0], s.A[1] + t * dy - p[1]);
    };
    // above-ground tracks and stations are obstacles too (tunnels are fine to build over)
    for (const tr of safe(() => api.gameState.getTracks(), []) || []) {
      const c = tr && tr.coords;
      if (!Array.isArray(c) || c.length < 2) continue;
      if (/tunnel|underground|cut/i.test(String(tr.trackType || tr.buildType || ""))) continue;
      const e0 = Number(tr.startElevation), e1 = Number(tr.endElevation);
      if (Number.isFinite(e0) && Number.isFinite(e1) && Math.max(e0, e1) < -4) continue;
      for (let i = 1; i < c.length; i++) {
        const A = M(c[i - 1]), B = M(c[i]);
        if (Math.max(A[0], B[0]) < minX - 80 || Math.min(A[0], B[0]) > maxX + 80 || Math.max(A[1], B[1]) < minY - 80 || Math.min(A[1], B[1]) > maxY + 80) continue;
        S.push({ A, B, cl: 9, transit: true });
      }
    }
    const nTransit = S.filter((x) => x.transit).length;
    if (nTransit)
      for (const st of zoneStationsAll()) {
        const P0 = M(st.coords);
        if (P0[0] < minX - 80 || P0[0] > maxX + 80 || P0[1] < minY - 80 || P0[1] > maxY + 80) continue;
        // only stations on an above-ground track: keep a platform-sized space around them
        if (S.some((x) => x.transit && segDist(P0, x) < 40)) S.push({ A: P0, B: P0, cl: 35, transit: true });
      }
    const SG = 40, sgrid = new Map();
    S.forEach((s, i) => {
      for (let x = Math.floor(Math.min(s.A[0], s.B[0]) / SG); x <= Math.floor(Math.max(s.A[0], s.B[0]) / SG); x++)
        for (let y = Math.floor(Math.min(s.A[1], s.B[1]) / SG); y <= Math.floor(Math.max(s.A[1], s.B[1]) / SG); y++) {
          const k = x + ":" + y;
          (sgrid.get(k) || sgrid.set(k, []).get(k)).push(i);
        }
    });
    const nearSegs = (p, r) => {
      const out = new Set();
      for (let x = Math.floor((p[0] - r) / SG); x <= Math.floor((p[0] + r) / SG); x++) for (let y = Math.floor((p[1] - r) / SG); y <= Math.floor((p[1] + r) / SG); y++) for (const i of sgrid.get(x + ":" + y) || []) out.add(i);
      return out;
    };
    // does segment s come within pad metres of lot o? (exact: clip it against the grown rectangle)
    const segHitsLot = (o, s, pad) => {
      const loc = (q) => [(q[0] - o.cx) * o.ux + (q[1] - o.cy) * o.uy, -(q[0] - o.cx) * o.uy + (q[1] - o.cy) * o.ux];
      const [x0, y0] = loc(s.A), [x1, y1] = loc(s.B);
      const X = o.hu + pad, Y = o.hv + pad, dx = x1 - x0, dy = y1 - y0;
      let t0 = 0, t1 = 1;
      for (const [p, q] of [[-dx, x0 + X], [dx, X - x0], [-dy, y0 + Y], [dy, Y - y0]]) {
        if (p === 0) {
          if (q < 0) return false;
        } else {
          const r = q / p;
          if (p < 0) t0 = Math.max(t0, r);
          else t1 = Math.min(t1, r);
          if (t0 > t1) return false;
        }
      }
      return true;
    };
    const clearOf = (o) => {
      for (const i of nearSegs([o.cx, o.cy], o.hu + o.hv + 40)) if (segHitsLot(o, S[i], S[i].cl)) return false;
      return true;
    };
    const distStation = (x, y) => {
      if (!stM.length) return 0;
      let d = Infinity;
      for (const sp of stM) d = Math.min(d, Math.hypot(sp[0] - x, sp[1] - y));
      return d;
    };
    // lots already placed, in a 60 m grid; overlap by separating axes
    const LG = 60, lgrid = new Map(), lots = [];
    const corners = (o) => [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => [o.cx + a * o.hu * o.ux - b * o.hv * o.uy, o.cy + a * o.hu * o.uy + b * o.hv * o.ux]);
    const overlaps = (o, q) => {
      // towers keep a 1.5 m gap; mid-rise and low-rise neighbours can nearly touch
      const pad = o.cls === "tower" || q.cls === "tower" ? 1.5 : 0.3;
      for (const [ax, ay] of [[o.ux, o.uy], [-o.uy, o.ux], [q.ux, q.uy], [-q.uy, q.ux]]) {
        const proj = (r) => r.hu * Math.abs(r.ux * ax + r.uy * ay) + r.hv * Math.abs(-r.uy * ax + r.ux * ay);
        if (Math.abs((q.cx - o.cx) * ax + (q.cy - o.cy) * ay) >= proj(o) + proj(q) + pad) return false;
      }
      return true;
    };
    const lotKeys = (o) => {
      const r = o.hu + o.hv, keys = [];
      for (let x = Math.floor((o.cx - r) / LG); x <= Math.floor((o.cx + r) / LG); x++) for (let y = Math.floor((o.cy - r) / LG); y <= Math.floor((o.cy + r) / LG); y++) keys.push(x + ":" + y);
      return keys;
    };
    // can lot o stand there? Notes its corners, station distance and airport height on it.
    const fits = (o, self) => {
      if (near && !self && !near(LL(o.cx, o.cy))) return false;
      const cs = corners(o);
      if (!cs.every((q) => pointInPolygon(q, polyM))) return false;
      if (airM.length && (cs.some((q) => inAnyRing(q, airM)) || inAnyRing([o.cx, o.cy], airM))) return false;
      const dmin = distStation(o.cx, o.cy);
      if (stM.length && tierOf(dmin) < 0) return false;
      if (!clearOf(o)) return false;
      if (z.water && z.water.length && lotInWater(z.water, cs.map((q) => LL(q[0], q[1])))) return false;
      // the airport surface over the lot (its lowest corner): too low to build means no lot
      const air = Math.min(zoneAirAt(z, LL(o.cx, o.cy)), ...cs.map((q) => zoneAirAt(z, LL(q[0], q[1]))));
      if (air < MIN_BUILD_H) return false;
      if (near && !self && lotTouchesProtected(z, cs.map((q) => LL(q[0], q[1])))) return false;
      const seen = new Set();
      for (const k of lotKeys(o)) for (const q of lgrid.get(k) || []) if (q !== self && !seen.has(q) && (seen.add(q), overlaps(o, q))) return false;
      o.dmin = dmin;
      o.air = air;
      o.cs = cs;
      return true;
    };
    const index = (o) => { for (const k of lotKeys(o)) { const g = lgrid.get(k) || lgrid.set(k, []).get(k); if (!g.includes(o)) g.push(o); } return o; };
    const asLot = (ring, cls) => {
      const [a, b, c] = ring.map(M), hu = Math.hypot(b[0] - a[0], b[1] - a[1]) / 2, hv = Math.hypot(c[0] - b[0], c[1] - b[1]) / 2;
      return { cx: (a[0] + c[0]) / 2, cy: (a[1] + c[1]) / 2, hu, hv, ux: (b[0] - a[0]) / (2 * hu || 1), uy: (b[1] - a[1]) / (2 * hu || 1), cls: cls || "mid" };
    };
    const ringOf = (o) => closeRing(corners(o).map((q) => LL(q[0], q[1])));
    const solid = [], lost = [];
    let mine = null, oldLegacy = null; // the zone's lots (null: gone), and the old zones' buildings
    if (keep) {
      const cut = ((opt && opt.cut) || []).map(([a, b]) => ({ A: M(a), B: M(b) }));
      const hit = (o) => cut.some((s) => segHitsLot(o, s, 6));
      // pull walls in, one side at a time, until the street runs past; null if too little is left
      const trim = (o) => {
        let best = null;
        for (let w = 0; w < 4; w++) {
          const n = Object.assign({}, o), sg = w % 2 ? -1 : 1, area = o.hu * o.hv;
          while (n.hu > 4 && n.hv > 4 && hit(n)) {
            if (w < 2) (n.hu -= 0.5), (n.cx += sg * 0.5 * o.ux), (n.cy += sg * 0.5 * o.uy);
            else (n.hv -= 0.5), (n.cx -= sg * 0.5 * o.uy), (n.cy += sg * 0.5 * o.ux);
          }
          if (hit(n) || Math.min(n.hu, n.hv) < Math.min(5, Math.min(o.hu, o.hv)) || n.hu * n.hv < area * 0.3) continue;
          if (!best || n.hu * n.hv > best.hu * best.hv) best = n;
        }
        return best;
      };
      // The first row along a new street makes way for buildings that face it, unless it already does. One
      // that lines up with another street it stands on stays, if the new street doesn't run through it.
      const lined = (o, s) => { const l = Math.hypot(s.B[0] - s.A[0], s.B[1] - s.A[1]) || 1, c = Math.abs(((s.B[0] - s.A[0]) * o.ux + (s.B[1] - s.A[1]) * o.uy) / l); return c > 0.995 || c < 0.1; };
      const isNew = (s) => { const m = [(s.A[0] + s.B[0]) / 2, (s.A[1] + s.B[1]) / 2]; return cut.some((c) => segDist(m, c) < 1); };
      const askew = (o) => {
        const by = cut.filter((s) => segHitsLot(o, s, FACE_ROW_M[z.density] || 30));
        if (!by.length || by.some((s) => lined(o, s))) return false;
        return hit(o) || ![...nearSegs([o.cx, o.cy], o.hu + o.hv + 20)].some((i) => !S[i].transit && !isNew(S[i]) && segHitsLot(o, S[i], S[i].cl + 6) && lined(o, S[i]));
      };
      for (const s of S) if (!s.transit && isNew(s)) s.fresh = true;
      const clear = (fp, own) => {
        const e = lotEdit(z, fp);
        if (lotTouchesProtected(z, fp.ring) && !(e && e.mv && !lotTouchesProtected(z, lotRing(z, fp)))) return e && !e.gone && lost.push(fp), null;
        if (!cut.length || (e && e.gone)) return fp;
        const o = asLot(lotRing(z, fp)); // where it stands now, if the player moved or widened it
        if (own && !e && !fp.lm && askew(o)) return null;
        if (!hit(o)) return fp;
        const n = trim(o);
        if (!n) return e && !e.gone && lost.push(fp), null;
        const nf = { ring: ringOf(n), height: fp.height, ov: Object.assign({ w: o.hu }, fp.ov) };
        if (!nf.ov.seed) nf.ov.seed = hashRing(fp.ring);
        if (e && e.wd) nf.ov.fit = 1;
        if (fp.lm) nf.lm = fp.lm;
        for (const k of ["wi", "h0", "h1", "s0"]) if (fp[k] != null) nf[k] = fp[k];
        if (e) {
          const ne = Object.assign({}, e, { at: round6(lotCenter(nf.ring)) });
          delete ne.mv;
          delete ne.ws;
          delete ne.wd;
          delete ne.lot;
          delete z.edits[editKey(fp)];
          ne.pin = true; // still the player's building, even if moving it was the only edit
          z.edits[editKey(nf)] = ne;
        }
        return nf;
      };
      mine = keep.map((fp) => clear(fp, true));
      if (z.legacy) oldLegacy = z.legacy.map((fp) => clear(fp)).filter(Boolean);
    }
    for (const t of mine ? mine : (opt && opt.pins) || []) {
      if (!t) continue;
      const e = lotEdit(z, t), o = index(asLot(t.ring, t.height > 45 ? "tower" : t.height > 17 ? "mid" : "low"));
      o.fp = t;
      o.fixed = !!(e || t.lm || !mine);
      solid.push(o);
      if (e && !e.gone && (e.ws || e.wd || e.mv)) solid.push(Object.assign(index(asLot(lotRing(z, t))), { fixed: true }));
    }
    const tryLot = (o) => {
      if (!fits(o)) return false;
      for (const k of lotKeys(o)) (lgrid.get(k) || lgrid.set(k, []).get(k)).push(o);
      lots.push(o);
      return true;
    };
    // A zone with a height limit builds its signature tower first: its lot comes before any other,
    // on a street as near the station as it fits. Each zone's landmark gets its own proportions: never
    // slimmer than 1:9 for its height and up to 1:5, on a plan from a deep block to a slab more than twice
    // as long as it is deep. Only where no such lot fits does it fall back to a slimmer one (1:14 at most).
    if (!keep && z.maxHeight && (z.density === "high" || z.density === "district")) {
      let cap = Math.min(z.maxHeight, MAX_BUILDING_M);
      if (z.heightCap) cap = Math.min(cap, z.heightCap);
      const least = Math.max(TOWER_MIN_WIDTH_M, cap / LANDMARK_SLENDER), sr = seededRandom(hashStr(z.id + ":sig"));
      const one = (a) => a[Math.floor(sr() * a.length)], slim = one([5, 6, 7, 8, 9, 9]);
      const want = Math.max(least, clamp(cap / slim, TOWER_MIN_WIDTH_M, 120)), aspect = one([0.7, 0.85, 1, 1, 1.2, 1.5, 1.8, 2.3]);
      const spots = [];
      S.forEach((s, i) => {
        if (s.transit) return;
        const dx = s.B[0] - s.A[0], dy = s.B[1] - s.A[1], len = Math.hypot(dx, dy);
        if (len < 4) return;
        const ux = dx / len, uy = dy / len;
        for (let t = 0; t <= len; t += 8)
          for (const side of [1, -1]) {
            const d = distStation(s.A[0] + ux * t - uy * side * want * 0.5, s.A[1] + uy * t + ux * side * want * 0.5);
            if (z.model === "rezone" && stM.length && d > 400) continue;
            spots.push({ s, ux, uy, t, side, d });
          }
      });
      spots.sort((a, b) => a.d - b.d);
      const sizes = [];
      for (let w = want; w >= least - 0.01; w -= Math.max(3, (want - least) / 4)) sizes.push(w);
      if (!sizes.length || sizes[sizes.length - 1] > least + 0.5) sizes.push(least);
      search: for (const sz of sizes)
        for (const sp of spots.slice(0, 300)) {
          const fr = Math.max(least * 1.05, Math.min(160, sz * Math.max(1, aspect))), dp = aspect < 1 ? Math.min(120, sz / aspect) : sz, off = sp.s.cl + 1.5 + dp / 2;
          const o = { cx: sp.s.A[0] + sp.ux * sp.t - sp.uy * sp.side * off, cy: sp.s.A[1] + sp.uy * sp.t + sp.ux * sp.side * off, hu: fr / 2, hv: dp / 2, ux: sp.ux, uy: sp.uy, cls: "tower", sig: true };
          if (tryLot(o)) break search;
        }
    }
    // walk both sides of every street: big roads first, they get first pick of the corners
    const order = S.map((s, i) => i).filter((i) => !S[i].transit).sort((i, j) => (S[j].fresh || 0) - (S[i].fresh || 0) || S[j].cl - S[i].cl || rnd() - 0.5);
    // A curve drawn as short pieces: its buildings line up with straight runs along it, long enough for one.
    const runs = [];
    for (let i = 0; near && i < S.length; i++) {
      if (!S[i].fresh || Math.hypot(S[i].B[0] - S[i].A[0], S[i].B[1] - S[i].A[1]) >= P.f[0] * 1.2) continue;
      let j = i;
      const far = () => Math.hypot(S[j].B[0] - S[i].A[0], S[j].B[1] - S[i].A[1]);
      while (far() < P.f[0] * 1.6 && S[j + 1] && S[j + 1].fresh && S[j + 1].A[0] === S[j].B[0] && S[j + 1].A[1] === S[j].B[1]) j++;
      if (j === i) continue;
      const run = { A: S[i].A, B: S[j].B, cl: S[i].cl, fresh: true };
      for (let k = i; k < j; k++) run.cl = Math.max(run.cl, S[i].cl + segDist(S[k].B, run));
      runs.push(run);
      i = j;
    }
    for (const s of runs.concat(keep && !near ? [] : order.map((i) => S[i]))) {
      const dx = s.B[0] - s.A[0], dy = s.B[1] - s.A[1], len = Math.hypot(dx, dy);
      if (len < P.f[0] * 0.8) continue;
      const ux = dx / len, uy = dy / len;
      for (const side of [1, -1]) {
        let t = rnd() * 3;
        while (t < len - P.f[0] * 0.6) {
          const here = distStation(s.A[0] + ux * t - uy * side * 20, s.A[1] + uy * t + ux * side * 20);
          let cls = lotClass(z, stM.length ? tierOf(here) : 0, rnd, stM.length ? here : null);
          let f = 0;
          const set = rr(rnd, P.set);
          let placed = false;
          // towers take as much of the block as they can get, right out to the next street;
          // other lots try their size, then a shallower one, then a smaller class
          const tries = [];
          if (cls === "tower") {
            const big = z.density === "district" ? 1.25 : 1;
            for (const fm of [110, 85, 65, 50, 38]) for (const dm of [70, 52, 40, 30]) tries.push(["tower", fm * big, dm * big]);
            tries.sort((a, b) => b[1] * b[2] - a[1] * a[2]);
            tries.length = 14;
          } else {
            const dm = lotDims(z, cls, rnd);
            // Mid-rise lots can be as big as tower lots, out to the next street; low-rise ones sometimes
            // too. A big lot is drawn as a row of separate buildings, so the street still varies.
            const bigTry = (fms, dms, keep) => {
              const t = [];
              for (const fm of fms) for (const dd of dms) t.push([cls, fm, dd]);
              t.sort((a, b) => b[1] * b[2] - a[1] * a[2]);
              tries.push(...t.slice(0, keep));
            };
            // (only in Mid-Rise and Low-Rise zones: in tower zones the big lots are the towers')
            const lowZone = z.density === "mid" || z.density === "low";
            if (cls === "mid" && lowZone && rnd() < 0.55) bigTry([140, 110, 85, 65, 50], [70, 52, 40, 30], 14);
            else if (cls === "mid" && rnd() < 0.4) for (const fm of [140, 110, 85, 65]) tries.push([cls, fm, dm.d]);
            if (cls === "low" && lowZone && rnd() < 0.25) bigTry([60, 45, 32], [40, 30, dm.d], 6);
            tries.push([cls, dm.f, dm.d], [cls, dm.f, dm.d * 0.75]);
            if (cls === "mid") tries.push([cls, Math.max(22, dm.f * 0.6), dm.d]); // a shorter block before giving up on mid-rise
          }
          if (cls !== "low") {
            const dm = lotDims(z, cls === "tower" ? "mid" : "low", rnd);
            tries.push([cls === "tower" ? "mid" : "low", dm.f, dm.d]);
          }
          for (const [c2, fm, dp] of tries) {
            // City road data comes in short pieces, so a tower or mid-rise block may run on past the end
            // of this one; clearOf still keeps it off the cross street. Low-rise lots stop at the end.
            f = c2 === "tower" || c2 === "mid" || fm > 30 ? fm : Math.min(fm, len - t);
            if (f < fm * 0.6) continue;
            if (c2 === "tower" && Math.min(f, dp) < TOWER_MIN_WIDTH_M) continue;
            const st = c2 === "tower" ? Math.min(set, 2) : c2 === "mid" ? Math.min(set, 1.5) : set; // towers and mid-rises sit at the sidewalk
            const off = s.cl + st + dp / 2;
            const o = { cx: s.A[0] + ux * (t + f / 2) - uy * side * off, cy: s.A[1] + uy * (t + f / 2) + ux * side * off, hu: f / 2, hv: dp / 2, ux, uy, cls: c2 };
            if ((placed = tryLot(o))) break;
          }
          // mid-rise neighbours share party walls, like a real street of apartment blocks
          t += placed ? f + (cls === "mid" ? rr(rnd, [0, 0.6]) : rr(rnd, P.gap)) : 2;
        }
      }
    }
    // fill what is left inside big blocks with larger lots turned to the nearest street
    for (let k = 0; k < (keep ? 0 : 500); k++) {
      const p = [minX + rnd() * (maxX - minX), minY + rnd() * (maxY - minY)];
      if (!pointInPolygon(p, polyM)) continue;
      let best = null;
      for (const i of nearSegs(p, 120)) {
        if (S[i].transit) continue;
        const d = segDist(p, S[i]);
        if (!best || d < best.d) best = { d, s: S[i] };
      }
      const dp0 = distStation(p[0], p[1]);
      const cls = lotClass(z, stM.length ? Math.max(0, tierOf(dp0)) : 0, rnd, stM.length ? dp0 : null);
      const dm = lotDims(z, cls, rnd);
      const hu = dm.f / 2, hv = dm.d / 2;
      let ux = 1, uy = 0;
      if (best) {
        const dx = best.s.B[0] - best.s.A[0], dy = best.s.B[1] - best.s.A[1], l = Math.hypot(dx, dy) || 1;
        ux = dx / l;
        uy = dy / l;
      }
      tryLot({ cx: p[0], cy: p[1], hu, hv, ux, uy, cls });
    }
    // Then whatever is still empty: find the ground furthest from any street or building and fit the
    // biggest building that goes there, over and over, until only alleys and small yards are left.
    const frnd = seededRandom(hashStr(z.id + ":fill"));
    // old buildings of a merged District that no new lot replaces
    if (z.legacy && z.legacy.length) {
      const olds = oldLegacy || z.legacy, zz = oldLegacy ? Object.assign({}, z, { legacy: olds }) : z;
      const over = solid.filter((o) => o.fp).map((o) => o.fp).concat(lots.map((o) => ({ ring: ringOf(o) })));
      legacyHits(zz, over).forEach((h0, i) => h0 === Infinity && solid.push(Object.assign(index(asLot(lotRing(z, olds[i]))), { fixed: true })));
    }
    const guard = zoneProtected(z).length > 0;
    const ok = (o, self) => !(guard && lotTouchesProtected(z, ringOf(o))) && fits(o, self);
    // Widen the buildings on the street into the empty ground behind and beside them, all at the same
    // pace, so neighbours share it. Edited buildings and landmarks keep their size.
    const walls = [];
    for (const o of lots.concat(solid)) {
      if (o.fixed || o.sig || (near && !near(LL(o.cx, o.cy)))) continue;
      if (near && o.fp && o.fp.ov && o.fp.ov.w && !opt.widen) continue;
      const [a, b] = WIDEN[o.cls], k = 0.75 + 0.25 * frnd(), m = o.cls === "low" && z.density === "low" ? 0.8 : 1;
      const lim = o.hu >= o.hv ? [a * k * m, b * k * m] : [b * k * m, a * k * m];
      o.was = o.hu;
      for (let w = 0; w < 4; w++) {
        const sg = w % 2 ? -1 : 1, q = w < 2 ? [o.cx + sg * o.hu * o.ux, o.cy + sg * o.hu * o.uy] : [o.cx - sg * o.hv * o.uy, o.cy + sg * o.hv * o.ux];
        // the wall on the street stays where it is
        if (![...nearSegs(q, 20)].some((i) => segDist(q, S[i]) < S[i].cl + 7)) walls.push({ o, w, sg, lim });
      }
    }
    const moved = (o, w, sg, d) => {
      const n = Object.assign({}, o);
      if (w < 2) (n.hu += d / 2), (n.cx += (sg * d * o.ux) / 2), (n.cy += (sg * d * o.uy) / 2);
      else (n.hv += d / 2), (n.cx -= (sg * d * o.uy) / 2), (n.cy += (sg * d * o.ux) / 2);
      return n;
    };
    for (let open = walls; open.length; )
      open = open.filter(({ o, w, sg, lim }) => {
        const n = moved(o, w, sg, 1), a = w < 2 ? n.hu : n.hv, b = w < 2 ? n.hv : n.hu;
        if (2 * a > lim[w < 2 ? 0 : 1] || a > 2.4 * b || !ok(moved(o, w, sg, 3), o)) return false; // an alley of 2 m stays
        o.cx = n.cx; o.cy = n.cy; o.hu = n.hu; o.hv = n.hv;
        o.grew = true;
        index(o);
        return true;
      });
    for (const o of lots) (o.cs = corners(o)), (o.dmin = distStation(o.cx, o.cy));
    const nMain = near ? 0 : lots.length; // near a change, lots on the new street count as added ones
    const C = Math.max(4, Math.sqrt(((maxX - minX) * (maxY - minY)) / 400000)), nx = Math.ceil((maxX - minX) / C), ny = Math.ceil((maxY - minY) / C);
    const shut = new Uint8Array(nx * ny); // 1: street, building, water or outside
    const stamp = (x0, y0, x1, y1, hit) => {
      for (let j = Math.max(0, Math.floor((y0 - minY) / C)); j <= Math.min(ny - 1, Math.floor((y1 - minY) / C)); j++)
        for (let i = Math.max(0, Math.floor((x0 - minX) / C)); i <= Math.min(nx - 1, Math.floor((x1 - minX) / C)); i++)
          if (!shut[j * nx + i] && hit(minX + (i + 0.5) * C, minY + (j + 0.5) * C)) shut[j * nx + i] = 1;
    };
    stamp(minX, minY, maxX, maxY, (x, y) => !pointInPolygon([x, y], polyM) || (stM.length && tierOf(distStation(x, y)) < 0) || (z.water && z.water.length && isWater(z.water, LL(x, y))));
    for (const s of S) stamp(Math.min(s.A[0], s.B[0]) - s.cl, Math.min(s.A[1], s.B[1]) - s.cl, Math.max(s.A[0], s.B[0]) + s.cl, Math.max(s.A[1], s.B[1]) + s.cl, (x, y) => segDist([x, y], s) < s.cl);
    const stampLot = (o) => {
      const r = o.hu + o.hv;
      stamp(o.cx - r, o.cy - r, o.cx + r, o.cy + r, (x, y) => Math.abs((x - o.cx) * o.ux + (y - o.cy) * o.uy) <= o.hu && Math.abs(-(x - o.cx) * o.uy + (y - o.cy) * o.ux) <= o.hv);
    };
    lots.concat(solid).forEach(stampLot);
    const turn = new Map();
    // direction of the nearest street, remembered per 24 m square
    const facing = (x, y) => {
      const k = Math.floor(x / 24) + ":" + Math.floor(y / 24);
      let u = turn.get(k);
      if (!u) {
        let best = null;
        for (const i of nearSegs([x, y], 160)) {
          const s = S[i], l = Math.hypot(s.B[0] - s.A[0], s.B[1] - s.A[1]);
          if (s.transit || l < 1) continue;
          const d = segDist([x, y], s);
          if (!best || d < best.d) best = { d, u: [(s.B[0] - s.A[0]) / l, (s.B[1] - s.A[1]) / l] };
        }
        turn.set(k, (u = best ? best.u : [1, 0]));
      }
      return u;
    };
    const ALLEY = 1.5; // kept clear all round, so neighbours stand 3 m apart
    // a strip under 40 m between two parallel roads (a median, a rail corridor, a slip road) stays clear
    const between = (x, y) => {
      const near = [];
      for (const i of nearSegs([x, y], 20)) {
        const s = S[i], dx = s.B[0] - s.A[0], dy = s.B[1] - s.A[1], t = clamp(((x - s.A[0]) * dx + (y - s.A[1]) * dy) / (dx * dx + dy * dy || 1), 0, 1);
        const vx = s.A[0] + t * dx - x, vy = s.A[1] + t * dy - y, d = Math.hypot(vx, vy);
        if (d < 20 && d > 0.1) near.push([vx / d, vy / d]);
      }
      return near.some((a, i) => near.some((b, j) => j > i && a[0] * b[0] + a[1] * b[1] < -0.9));
    };
    // push each wall out in turn until it meets something or the building is as big as it should get
    const grow = (o, kind) => {
      const big = kind === "low" && z.density !== "low" ? [34, 22] : kind === "low" ? [58, 34] : [96, 58];
      const mx = [(big[0] * (0.6 + 0.4 * frnd())) / 2, (big[1] * (0.65 + 0.35 * frnd())) / 2];
      if (o.hv > o.hu) mx.reverse();
      const open = [true, true, true, true];
      while (open.some(Boolean))
        for (let w = 0; w < 4; w++) {
          if (!open[w]) continue;
          const along = w < 2, sg = w % 2 ? -1 : 1, n = Object.assign({}, o);
          if (along) (n.hu += 1), (n.cx += sg * 1 * o.ux), (n.cy += sg * 1 * o.uy);
          else (n.hv += 1), (n.cx -= sg * 1 * o.uy), (n.cy += sg * 1 * o.ux);
          if (n.hu > mx[0] + ALLEY || n.hv > mx[1] + ALLEY || !ok(n)) open[w] = false;
          else o = n;
        }
      return o;
    };
    for (const least of z.density === "low" ? [14, 9, 7] : [14, 10]) {
      // distance from each empty cell to the nearest full one (two sweeps)
      const D = new Float32Array(nx * ny);
      const at = (i, j) => (i < 0 || j < 0 || i >= nx || j >= ny ? 0 : D[j * nx + i]);
      for (let k = 0; k < D.length; k++) D[k] = shut[k] ? 0 : 1e6;
      for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { const k = j * nx + i; if (D[k]) D[k] = Math.min(D[k], at(i - 1, j) + 1, at(i, j - 1) + 1, at(i - 1, j - 1) + 1.414, at(i + 1, j - 1) + 1.414); }
      for (let j = ny - 1; j >= 0; j--) for (let i = nx - 1; i >= 0; i--) { const k = j * nx + i; if (D[k]) D[k] = Math.min(D[k], at(i + 1, j) + 1, at(i, j + 1) + 1, at(i + 1, j + 1) + 1.414, at(i - 1, j + 1) + 1.414); }
      const cells = [];
      for (let k = 0; k < D.length; k++) if (D[k] * C >= least) cells.push(k);
      cells.sort((a, b) => D[b] - D[a] || a - b);
      for (const k of cells) {
        if (shut[k]) continue;
        const x = minX + ((k % nx) + 0.5) * C, y = minY + (Math.floor(k / nx) + 0.5) * C, room = D[k] * C;
        if (room < 20 && between(x, y)) continue;
        const dst = distStation(x, y), cls = lotClass(z, stM.length ? Math.max(0, tierOf(dst)) : 0, frnd, stM.length ? dst : null);
        const [ux, uy] = facing(x, y);
        // no houses in the middle of a block, except in Low-Rise zones
        const kinds = z.density === "low" ? (cls === "mid" ? ["mid", "low"] : ["low"]) : cls === "tower" ? ["tower", "mid"] : ["mid"];
        for (const kind of kinds) {
          const [f, d] = FILL_SEED[kind];
          if (d / 2 > room + C) continue;
          const o = [[f, d], [d, f]].map(([w, h2]) => ({ cx: x, cy: y, hu: w / 2 + ALLEY, hv: h2 / 2 + ALLEY, ux, uy, cls: kind })).find((x) => ok(x));
          if (!o) continue;
          const lot = grow(o, kind);
          if (!tryLot(lot)) continue;
          stampLot(lot);
          lot.hu -= ALLEY;
          lot.hv -= ALLEY;
          lot.cs = corners(lot);
          lot.inner = true;
          break;
        }
      }
    }
    const inner = lots.splice(nMain).map((o) => {
      const tier = stM.length ? tierOf(o.dmin) : 0;
      const hgt = lotHeight(z, dens, type, tier, o.dmin, frnd, o.cls, o.air);
      const fp = { key: o.dmin * (0.6 + 0.8 * frnd()), ring: closeRing(o.cs.map((q) => LL(q[0], q[1]))), height: Math.min(hgt, o.inner ? FILL_TOP_M : Infinity, z.maxHeight ? Math.max(6, Math.round(z.maxHeight * 0.85)) : Infinity, Math.round(Math.max(20, 2 * TOWER_MAX_SLENDER * Math.min(o.hu, o.hv)))) };
      if (o.inner || o.grew) fp.ov = { w: o.inner ? 1 : +o.was.toFixed(1) };
      return fp;
    }).sort((a, b) => a.key - b.key);
    if (keep) {
      const wider = new Map();
      for (const o of solid) if (o.grew) wider.set(o.fp, Object.assign({}, o.fp, { ring: ringOf(o), ov: Object.assign({ seed: hashRing(o.fp.ring), w: +o.was.toFixed(1) }, o.fp.ov) }));
      return { lots: mine.map((t) => (t && wider.get(t)) || t), legacy: oldLegacy, add: inner.map(({ key, ...fp }) => fp), lost };
    }
    // building starts near the station and spreads outward
    const out = lots.map((o) => ({ o, key: o.dmin * (0.6 + 0.8 * rnd()) }));
    out.sort((a, b) => a.key - b.key);
    const res = out.map(({ o, key }) => {
      const tier = stM.length ? tierOf(o.dmin) : 0;
      const ring = closeRing(o.cs.map((q) => LL(q[0], q[1])));
      const hgt = lotHeight(z, dens, type, tier, o.dmin, rnd, o.cls, o.air);
      return { key, ring, height: Math.min(hgt, Math.round(Math.max(20, 2 * TOWER_MAX_SLENDER * Math.min(o.hu, o.hv)))), ov: o.grew ? { w: +o.was.toFixed(1) } : undefined, o: Object.assign({ tier }, o) }; // never pencil-thin
    });
    crownZone(z, res);
    res.push(...inner);
    res.sort((a, b) => a.key - b.key);
    res.sort((a, b) => (b.lm || 0) - (a.lm || 0)); // the signature tower goes up first
    const tidy = ({ ring, height, lm, ov }) => Object.assign({ ring, height }, lm ? { lm } : null, ov ? { ov } : null);
    if (opt && opt.pins && opt.pins.length) {
      for (const fp of opt.pins) res.push(Object.assign({ key: distStation(...M(lotCenter(fp.ring))) }, fp));
      res.sort((a, b) => a.key - b.key);
      res.sort((a, b) => (b.lm || 0) - (a.lm || 0));
    }
    return res.map(tidy);
  }
  // A zone with a height limit gets one landmark tower that reaches it; the other towers stay
  // clearly below and taper off, so the skyline has a peak instead of a flat top.
  const LANDMARK_SLENDER = 14; // the landmark may be much slimmer than other towers (1:14, like a pencil tower)
  const LANDMARK_FREE_M = 150; // towers up to this height are not made rarer
  function crownZone(z, lots) {
    if (!z.maxHeight || (z.density !== "high" && z.density !== "district")) return;
    let cap = Math.min(z.maxHeight, MAX_BUILDING_M);
    if (z.heightCap) cap = Math.min(cap, z.heightCap);
    const reach = (l) => Math.min(cap, l.o.air || Infinity, 2 * LANDMARK_SLENDER * Math.min(l.o.hu, l.o.hv));
    // rezoned zones only allow towers within 400 m, so the landmark goes there
    const ok = (l) => z.model !== "rezone" || l.o.tier === 0;
    const sig = lots.find((l) => l.o.sig);
    let cands = sig ? [sig] : lots.filter((l) => l.o.cls === "tower" && ok(l) && l.height > 34);
    // no tower lot (a narrow zone, or the dice): the widest lot that could hold one becomes the landmark
    if (!cands.length) {
      const wideOk = lots.filter((l) => ok(l) && 2 * Math.min(l.o.hu, l.o.hv) >= TOWER_MIN_WIDTH_M * 0.8).sort((a, b) => Math.min(b.o.hu, b.o.hv) - Math.min(a.o.hu, a.o.hv));
      if (!wideOk.length) return;
      wideOk[0].o.cls = "tower";
      cands = [wideOk[0]];
    }
    const top = Math.max(...cands.map(reach));
    // of the lots that can reach it, the widest base wins (then the one nearest the station)
    const wide = (l) => Math.min(l.o.hu, l.o.hv);
    const best = cands.filter((l) => reach(l) >= top * 0.98).sort((a, b) => wide(b) - wide(a) || (a.o.dmin || 0) - (b.o.dmin || 0))[0];
    const H = Math.round(top);
    best.height = H;
    best.lm = 1; // drawn over its whole lot
    // The rest stay below 85% of it. Towers up to 150 m can be as many as the zone holds, but taller
    // ones get rarer the taller they are: the k-th next tallest reaches at most 85% of it times k^-0.4
    // (a 500 m limit leaves about a dozen others above 150 m, five above 200 m). A little jitter keeps neighbours apart.
    const jit = (l) => (hashStr(String(l.ring[0])) % 1000) / 1000;
    const floor = Math.min(H * 0.85, LANDMARK_FREE_M);
    const rest = lots.filter((l) => l !== best && l.height > 34).sort((a, b) => b.height - a.height);
    rest.forEach((l, i) => {
      const lim = Math.max(floor, H * 0.85 * Math.pow(i + 1, -0.4));
      if (l.height > lim) l.height = Math.round(Math.max(34, lim * (0.9 + 0.1 * jit(l))));
    });
  }
  // Heights vary within a zone: towers cluster near the station, with mid-rise and low infill
  // mixed in even in a high-rise zone.
  // Tower heights follow a long tail like real cities: most are 60-130 m, fewer reach 150-250 m
  // and only the odd landmark goes beyond. A higher height limit lets the tail reach further but
  // keeps it rare; nothing piles up at the limit. Lots by the station start a bit taller.
  const TOWER_TAIL = { high: { hmin: 55, alpha: 2.4 }, district: { hmin: 75, alpha: 2.2 } };
  // Funded (Hong Kong style) zones build out to the height limit, as public and railway
  // developments do: towers land at 70-100% of the limit (the distance tiers still step them down).
  // Applies only when there is a limit to build to (a height limit or an airport cap).
  function hkCeiling(z, air) {
    if (z.model !== "build" || !TOWER_TAIL[z.density]) return 0;
    // an airport limit counts only where it is lower than this density's usual tallest towers
    const lim = Math.min(air || Infinity, z.heightCap || Infinity);
    const cap = lim < DENSITIES[z.density].height[1] ? lim : Infinity;
    const M = Math.min(z.maxHeight || Infinity, cap);
    return isFinite(M) && M > TOWER_TAIL[z.density].hmin * 1.1 ? Math.min(M, MAX_BUILDING_M) : 0;
  }
  // Taller towers, so fewer of them: some tower lots get a podium block instead, keeping a funded
  // zone's tower volume near what the usual mix gives. Lots stay the same, so a new limit only
  // changes heights.
  function hkTowerShare(z, air) {
    const M = hkCeiling(z, air);
    if (!M) return 1;
    const { hmin, alpha } = TOWER_TAIL[z.density];
    const r = hmin / M;
    const usual = ((alpha * hmin) / (alpha - 1)) * (1 - Math.pow(r, alpha - 1)) / (1 - Math.pow(r, alpha)); // mean of the capped tail
    return clamp(usual / (0.85 * M), 0.65, 1);
  }
  function towerHeight(z, dmin, u, mul, air) {
    const hk = hkCeiling(z, air);
    if (hk) {
      if ((u * 9973) % 1 > hkTowerShare(z, air)) return z.density === "district" ? 30 + u * 35 : 20 + u * 22;
      return hk * (0.7 + 0.3 * u);
    }
    const t = TOWER_TAIL[z.density];
    const prox = clamp(1.25 - (dmin || 0) / 800, 0.7, 1.25);
    const hmin = t.hmin * prox * (mul || 1);
    let M = Math.min(MAX_BUILDING_M, z.maxHeight || MAX_BUILDING_M);
    if (z.heightCap) M = Math.min(M, z.heightCap);
    if (air) M = Math.min(M, air);
    if (M <= hmin * 1.1) return M * (0.8 + 0.2 * u);
    const q = u * (1 - Math.pow(hmin / M, t.alpha)); // Pareto cut off at the limit
    return hmin * Math.pow(1 - q, -1 / t.alpha);
  }
  function lotHeight(z, dens, type, tier, dmin, rnd, cls, air) {
    let r1 = rnd();
    const r2 = rnd();
    // the lot was sized for this: pick a roll inside that class's height band for this density
    // (District's mid band ends at 0.3, so mid lots there use 0.2; 0.3 used to give them tower heights)
    // in a Mid-Rise zone, about a third of the mid-rise lots close to the station get 10–12 storeys
    const tallMid = z.density === "mid" && tier === 0 && (dmin == null || dmin < 300) && (r2 * 7919) % 1 < 0.35;
    if (cls) r1 = cls === "tower" ? 0.99 : cls === "mid" ? (z.density === "mid" ? (tallMid ? 0.95 : 0.5) : z.density === "district" ? 0.2 : 0.3) : 0.05;
    const [h0, h1] = dens.height;
    let hgt;
    if (z.density === "high") hgt = r1 < 0.16 ? 9 + r2 * 10 : r1 < 0.42 ? 20 + r2 * 22 : towerHeight(z, dmin, r2, type.heightMul, air);
    else if (z.density === "district") hgt = r1 < 0.1 ? 15 + r2 * 15 : r1 < 0.3 ? 30 + r2 * 35 : towerHeight(z, dmin, r2, type.heightMul, air);
    else if (z.density === "mid") hgt = r1 < 0.25 ? 9 + r2 * 7 : r1 < 0.9 ? h0 + r2 * (h1 - h0) : 32 + r2 * 12;
    else hgt = r1 < 0.3 ? 6 + r2 * 3 : h0 + r2 * (h1 - h0);
    hgt = Math.max(6, hgt * TIERS[tier].taper);
    const capKey = z.model === "rezone" ? TIERS[tier].rezoneCap : null;
    if (capKey && DENSITIES[capKey].height[1] < hgt) hgt = DENSITIES[capKey].height[0] + r2 * (DENSITIES[capKey].height[1] - DENSITIES[capKey].height[0]);
    if (z.heightCap && hgt > z.heightCap) hgt = z.heightCap * (0.7 + 0.3 * r2);
    if (z.maxHeight && hgt > z.maxHeight) hgt = z.maxHeight * (0.75 + 0.25 * r2); // the zone's height limit
    if (air && hgt > air) hgt = Math.max(Math.min(6, air), air * (0.85 + 0.15 * r2)); // the airport surface: the tallest sit just under it
    return Math.round(Math.min(hgt, MAX_BUILDING_M));
  }
  // Fallback without road data: scattered towers kept off the streets the game reports.
  function scatterTowers(z, poly, segs, gameSegs, kx, ky, rnd, spts, dens, type) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of poly) {
      minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]);
      minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
    }
    let streetChecks = 0;
    const target = Math.min(z.density === "low" ? 140 : 90, Math.max(4, Math.round(polygonAreaM2(poly) / (z.density === "low" ? 2500 : z.density === "mid" ? 4000 : 6000))));
    const out = [];
    for (let tries = 0; tries < target * 40 && out.length < target; tries++) {
      const c = [minX + rnd() * (maxX - minX), minY + rnd() * (maxY - minY)];
      if (!pointInPolygon(c, poly)) continue;
      const w = dens.size[0] + rnd() * (dens.size[1] - dens.size[0]) * 1.3;
      const d = dens.size[0] + rnd() * (dens.size[1] - dens.size[0]) * 0.8;
      if (out.some((o) => distM(o.center, c) < Math.max(w, d) + o.size + 6)) continue;
      let tier = 0, dmin = 0;
      if (spts) {
        dmin = Infinity;
        for (const sp of spts) dmin = Math.min(dmin, distM(c, sp));
        tier = tierOf(dmin);
        if (tier < 0) continue;
      }
      if (z.airports && z.airports.length && inAnyRing(c, z.airports)) continue;
      if (z.water && z.water.length && [[0, 0], [0, 1], [90, 1], [180, 1], [270, 1]].some(([a, k]) => isWater(z.water, offsetLoc(c, (k * Math.max(w, d)) / 1.4, a * RAD)))) continue;
      const air = zoneAirAt(z, c);
      if (air < MIN_BUILD_H) continue;
      let ang = rnd() * Math.PI;
      if (segs) {
        let best = null;
        for (const sg of segs) {
          const r = segDistance(c, sg[0], sg[1], kx, ky);
          r.gap = r.d - (sg[2] || 7);
          if (!best || r.gap < best.gap) best = r;
        }
        if (best && best.gap < Math.max(w, d)) continue;
        if (best) ang = best.ang;
      }
      if (!gameSegs && streetChecks < 250) {
        streetChecks++;
        const near = safe(() => api.gameState.getStreetsAt(c, Math.max(w, d) + 7), []) || [];
        if (near.length) continue;
      }
      const ca = Math.cos(ang), sa = Math.sin(ang);
      const ring = [[-w, -d], [w, -d], [w, d], [-w, d]].map(([x, y]) => [+(c[0] + (x * ca - y * sa) / kx).toFixed(6), +(c[1] + (x * sa + y * ca) / ky).toFixed(6)]);
      if (!ring.every((q) => pointInPolygon(q, poly))) continue;
      const height = Math.min(lotHeight(z, dens, type, tier, dmin, rnd, null, air), Math.round(Math.max(20, 2 * TOWER_MAX_SLENDER * Math.min(w, d))));
      out.push({ center: c, size: Math.max(w, d), ring: closeRing(ring), height, o: { cls: height > 45 ? "tower" : "mid", hu: w, hv: d, air, tier, dmin }, order: (dmin || 0) * (0.6 + 0.8 * rnd()) }); // near the station first
    }
    out.sort((x, y) => x.order - y.order);
    crownZone(z, out); // a height limit gets its landmark here too
    return out.map((t) => (t.lm ? { ring: t.ring, height: t.height, lm: 1 } : { ring: t.ring, height: t.height }));
  }

  // Height limits a zone can be given (towers only; low and mid-rise are under all of them).
  const MAX_BUILDING_M = 1000; // nothing anywhere goes above this (No limit can reach it, rarely)
  const LIMIT_MIN_M = 60;
  // no limit: heights follow the zone's own spread; any number: one landmark reaches it
  const limitLabel = (v) => (v ? v + " m" : "No limit");
  // A lower height limit fits fewer people: towers are only part of a zone, so capacity never
  // drops below 45%.
  function heightFactor(density, maxH) {
    if (!maxH || (density !== "high" && density !== "district")) return 1;
    const typical = Math.min(MAX_BUILDING_M, DENSITIES[density].height[1] * 1.45) * 0.8;
    return clamp(0.45 + (0.55 * maxH) / typical, 0.45, 1);
  }
  const round100 = (n) => Math.round(n / 100) * 100;
  function setZoneMaxHeight(zid, v) {
    const z = state.ledger && activeZone(state.ledger, zid);
    if (!z) return;
    v = v || null;
    if (v === (z.maxHeight || null)) return;
    const t = nowT();
    const builtNow = zoneBuiltNow(z, t);
    const occ = (z.occR || 0) + (z.occJ || 0);
    const ratio = airFactor(z, z.density, v) / Math.max(0.01, airFactor(z, z.density, z.maxHeight));
    const oldCap = z.capacity;
    const r = resizeZone(z, round100(oldCap * ratio), t, "raise the limit");
    if (!r) return;
    if (z.openCap) z.openCap = round100(z.openCap * ratio);
    const wasMax = z.maxHeight || null;
    z.maxHeight = v;
    notify(z.name + ": height limit " + limitLabel(v) + ", room for " + fmt(r.cap) + " people (was " + fmt(oldCap) + ")" + (r.paid ? ", cost " + money(r.paid) : r.refund ? ", " + money(r.refund) + " refunded" : "") + ".");
    const short = z.towers && (builtNow > 0 || z.edits) ? relimitTowers(z, wasMax) : ((z.towers = null), zoneFootprints(z), null);
    if (short) notify("The signature building stops at " + short + " m, the most its base can carry. Give it a wider base under Edit a Building to go higher.");
    saveLedger();
    emit();
    refreshMap(true);
  }
  // A new limit on a zone that has buildings: every one keeps its place, footprint and design, and only
  // the towers' heights follow the limit. The player's own buildings aren't touched. Heights are always
  // worked out from the ones the zone was laid out with (fp.hb), so putting a limit back brings them back.
  // Returns the signature building's height if its base is too slim for the limit.
  function relimitTowers(z, wasMax) {
    const usual = DENSITIES[z.density].height[1], top = (m) => Math.min(m || Math.max(usual, wasMax || 0), z.heightCap || Infinity, MAX_BUILDING_M);
    const ref = top(wasMax), now = top(z.maxHeight), lots = [];
    let short = null;
    for (const fp of z.towers) {
      const h = fp.wi != null && fp.h1 ? fp.h1 : fp.height;
      if (!fp.hb || fp.hb[2] !== h) fp.hb = [h, ref, h];
      if (!lotEdit(z, fp)) lots.push(fp);
    }
    const set = (fp, h) => {
      if (h !== fp.hb[0]) h = Math.round(h);
      if (h === fp.hb[2]) return;
      if (fp.hb[0] >= 45) fp.ov = Object.assign({}, fp.ov, { form: (fp.ov && fp.ov.form) || towerMassing(fp.ring, fp.hb[2], 0, fp.lm, fp.ov).form }); // the design it has
      if (fp.wi != null && fp.h1) fp.h1 = h;
      fp.height = h;
      fp.hb = [fp.hb[0], fp.hb[1], h];
    };
    // how tall this base can go: slimmer for the signature building than for the others
    const most = (fp, slim) => { const f = ringFrame(fp.ring); return Math.min(now, airAt(lotCenter(fp.ring)), Math.max(fp.hb[0], 2 * slim * Math.min(f.lu, f.lv))); };
    const towers = lots.filter((fp) => fp.hb[0] >= 45).sort((a, b) => b.hb[0] - a.hb[0]);
    // a zone that never had a signature building: its best-placed tower goes up to a higher limit
    const sig = towers.find((fp) => fp.lm) || (now > ref && !z.towers.some((fp) => fp.lm) ? towers.slice().sort((a, b) => most(b, LANDMARK_SLENDER) - most(a, LANDMARK_SLENDER))[0] : null);
    if (sig) {
      const h = sig.hb[1] === now ? sig.hb[0] : Math.min(z.maxHeight ? now : sig.hb[0], most(sig, LANDMARK_SLENDER));
      set(sig, h);
      if (z.maxHeight && h < Math.min(now, airAt(lotCenter(sig.ring))) * 0.98) short = Math.round(h);
    }
    towers.filter((fp) => fp !== sig).forEach((fp, i) => {
      // taller ones stay rare: the k-th tallest reaches less (see crownZone), but none loses height to a higher limit
      const [h0, was] = fp.hb, k = now / was, rare = z.maxHeight ? Math.max(LANDMARK_FREE_M, now * 0.85 * Math.pow(i + 1, -0.4)) : Infinity;
      set(fp, k === 1 ? h0 : k > 1 ? Math.min(most(fp, 9), Math.max(h0, Math.min(h0 * k, rare))) : Math.min(most(fp, 9), Math.max(45, h0 * k)));
    });
    for (const fp of lots) if (fp.hb[0] < 45) set(fp, Math.min(fp.hb[0], now));
    legacyHitCache.delete(z.towers);
    scheduleScan(300);
    return short;
  }
  // Changes a zone's room for people. Funded zones pay for added space and get unbuilt space
  // refunded; what is built stays, and construction keeps its finish date. Null if unaffordable.
  function resizeZone(z, want, t, what, stays) { // stays: what is left of the built space, if some of it goes
    const builtNow = zoneBuiltNow(z, t);
    const occ = (z.occR || 0) + (z.occJ || 0);
    const oldCap = z.capacity;
    const cap = Math.max(TUNING.ZONE_MIN_CAPACITY, Math.ceil(occ / 100) * 100, want);
    let paid = 0, refund = 0;
    if (z.model === "build") {
      const cpp = costPerPerson(z.density, z.lines || 1);
      if (cap > oldCap) {
        paid = (cap - oldCap) * cpp;
        if (safe(() => api.gameState.getBudget(), Infinity) < paid) {
          notify("Not enough money to " + what + " (" + money(paid) + " needed).", "error");
          return null;
        }
        safe(() => api.actions.subtractMoney(Math.round(paid)));
        z.spent = (z.spent || 0) + paid;
      } else {
        refund = Math.max(0, oldCap - Math.max(cap, builtNow)) * cpp; // only space not yet built
        if (refund > 0) safe(() => api.actions.addMoney(Math.round(refund)));
        z.spent = Math.max(0, (z.spent || 0) - refund);
      }
      // keep what is built and when it finishes; extra space on a finished zone gets built now
      const bn = Math.min(stays != null ? stays : builtNow, cap);
      const pr = clamp(((t - z.buildStartT) / DAY - demoDays(z)) / conDays(z), 0, 1);
      if (pr >= 1) {
        z.buildFrom = bn;
        if (cap > bn) z.buildStartT = t - demoDays(z) * DAY;
      } else if (pr > 0 && stays != null && cap > oldCap) (z.buildFrom = bn), (z.buildStartT = t - demoDays(z) * DAY); // the crews carry on from here with the bigger plan
      else if (pr > 0) z.buildFrom = clamp((bn - cap * pr) / (1 - pr), 0, bn);
      else z.buildFrom = Math.min(z.buildFrom || 0, cap);
    } else z.built = Math.min(stays != null ? stays : z.built || 0, cap);
    z.capacity = cap;
    return { cap, paid, refund };
  }



  // ---------------------------------------------------------------- building massing
  // Each lot becomes one of many building types, picked from a hash of the lot so it looks the
  // same every time. Mostly 2020s styles: glass boxes, twisting and Y-shaped supertalls, stacked
  // "Jenga" towers, sky bridges and sky gardens, cantilevers, blades, wedges, notched slender
  // towers, 5-over-1 blocks, mass timber, zigzag facades, gateways and modern townhouses.
  const PART = { podium: 0, body: 1, band: 2, top: 3, roof: 4, spire: 5, core: 6, crane: 7, jib: 8, glass: 9, stone: 10, dark: 11, green: 12, wood: 13, white: 14, accent: 15 };
  const BODY_KINDS = [PART.body, PART.glass, PART.stone, PART.dark];
  const MODERN_KINDS = [PART.glass, PART.glass, PART.white, PART.dark, PART.body, PART.wood, PART.accent];
  function scaleRing(ring, k) {
    const n = ring.length, closed = n > 1 && ring[0][0] === ring[n - 1][0] && ring[0][1] === ring[n - 1][1];
    const pts = closed ? ring.slice(0, -1) : ring;
    let x = 0, y = 0;
    for (const q of pts) { x += q[0]; y += q[1]; }
    (x /= pts.length), (y /= pts.length);
    return ring.map(([a, b]) => [x + (a - x) * k, y + (b - y) * k]);
  }
  // the same building in the same spot and direction, [width, depth] metres
  function sizedRing(ring, wd) {
    const f = ringFrame(ring);
    return subRect(f, -wd[0] / 2 / f.lu, wd[0] / 2 / f.lu, -wd[1] / 2 / f.lv, wd[1] / 2 / f.lv);
  }
  // The player's edits to single buildings live on the zone, keyed by the lot they stand on:
  // z.edits[key] = { form, wd, ws, h, mv, gone, at, lm }: a design, its width and depth in metres (ws: a scale, from before 1.0.8), a height, how far it was
  // moved (in degrees), whether it was removed, and where its lot is. In a merged District the
  // buildings kept from the old zones (z.legacy) can be edited the same way.
  const editKey = (fp) => String(hashRing(fp.ring));
  const lotEdit = (z, fp) => (z.edits && z.edits[editKey(fp)]) || null;
  const lotGone = (z, fp) => { const e = lotEdit(z, fp); return !!(e && e.gone); };
  const lotCenter = (ring) => centroid(ring.slice(0, 4));
  const round6 = (q) => [Math.round(q[0] * 1e6) / 1e6, Math.round(q[1] * 1e6) / 1e6];
  function editRing(ring, e) {
    if (!e) return ring;
    const rg = e.wd ? sizedRing(ring, e.wd) : e.ws && e.ws !== 1 ? scaleRing(ring, e.ws) : ring;
    return e.mv ? rg.map((q) => [q[0] + e.mv[0], q[1] + e.mv[1]]) : rg;
  }
  const lotRing = (z, fp) => editRing(fp.ring, lotEdit(z, fp));
  const lotH = (z, fp) => { const e = lotEdit(z, fp); return e && e.h ? e.h : fp.height; };
  // what the building generator needs: the edit, on top of what an old building brought from its zone
  const lotOv = (z, fp) => { const e = lotEdit(z, fp); return fp.ov ? Object.assign({}, fp.ov, e) : e; };
  // A new layout (streets redrawn, a new height limit, a protected area, a merge) makes new lots. An
  // edited building is not lost: its edit moves to the new lot on the same spot (the new signature
  // tower, for the old one). An edit with no lot under it waits, in case one comes back.
  function remapEdits(z) {
    if (!z.edits || !z.towers) return;
    const byKey = new Map(z.towers.map((fp) => [editKey(fp), fp]));
    const taken = new Set(Object.keys(z.edits).filter((k) => byKey.has(k)));
    const old = new Set((z.legacy || []).map(editKey));
    for (const k of Object.keys(z.edits)) {
      const e = z.edits[k];
      if (byKey.has(k) || old.has(k) || !e.at) continue;
      const kx = 111320 * Math.cos((e.at[1] * Math.PI) / 180);
      let best = null, bd = Infinity;
      for (const [nk, fp] of byKey) {
        if (taken.has(nk)) continue;
        const c = lotCenter(fp.ring), d = Math.hypot((c[0] - e.at[0]) * kx, (c[1] - e.at[1]) * 111320);
        const score = e.lm && fp.lm ? -1 : pointInPolygon(e.at, fp.ring) ? d * 0.1 : d < 40 && !e.gone ? d : Infinity; // never remove a mere neighbour
        if (score < bd) (bd = score), (best = nk);
      }
      if (best == null) continue;
      if (e.mv) {
        const c = lotCenter(byKey.get(best).ring);
        (e.mv = round6([e.at[0] + e.mv[0] - c[0], e.at[1] + e.mv[1] - c[1]])), (e.at = round6(c));
      }
      z.edits[best] = e;
      delete z.edits[k];
      taken.add(best);
    }
    for (const e of Object.values(z.edits)) if (e.lot && !byKey.has(editKey(e.lot)) && !old.has(editKey(e.lot))) delete e.lot; // it stands on another lot now
    movedOut(z);
  }
  // a moved building stays where the player put it, unless that is a protected area by now
  function movedOut(z) {
    if (!z.edits) return;
    for (const fp of z.towers.concat(z.legacy || [])) {
      const e = lotEdit(z, fp);
      if (!e || !e.mv || !lotTouchesProtected(z, lotRing(z, fp))) continue;
      delete e.mv;
      if (!(e.form || e.ws || e.wd || e.h || e.gone)) delete z.edits[editKey(fp)];
    }
  }
  function hashRing(ring) {
    let hsh = 2166136261;
    const s = ring[0][0].toFixed(6) + "," + ring[0][1].toFixed(6) + "," + ring[2][0].toFixed(6);
    for (let i = 0; i < s.length; i++) hsh = Math.imul(hsh ^ s.charCodeAt(i), 16777619);
    return hsh >>> 0;
  }
  function ringFrame(ring) {
    const [p0, p1, , p3] = ring;
    const c = [(ring[0][0] + ring[2][0]) / 2, (ring[0][1] + ring[2][1]) / 2];
    const u = [(p1[0] - p0[0]) / 2, (p1[1] - p0[1]) / 2], v = [(p3[0] - p0[0]) / 2, (p3[1] - p0[1]) / 2];
    const kx = 111320 * Math.cos(c[1] * RAD);
    return { c, u, v, lu: Math.hypot(u[0] * kx, u[1] * 111320), lv: Math.hypot(v[0] * kx, v[1] * 111320) };
  }
  // points in footprint units: u (along the street) and v (depth) run from -1 to 1
  const fpt = (f, a, b) => [+(f.c[0] + a * f.u[0] + b * f.v[0]).toFixed(7), +(f.c[1] + a * f.u[1] + b * f.v[1]).toFixed(7)];
  const ringOf = (f, pts) => closeRing(pts.map(([a, b]) => fpt(f, a, b)));
  const subRect = (f, u0, u1, v0, v1) => ringOf(f, [[u0, v0], [u1, v0], [u1, v1], [u0, v1]]);
  const boxAt = (f, cu, cv, hu, hv) => subRect(f, cu - hu, cu + hu, cv - hv, cv + hv);
  // a shape drawn in metres around (cu, cv), turned by ang, so it keeps its shape on any lot
  const polyM = (f, cu, cv, pts, ang = 0) => {
    const c = Math.cos(ang), s = Math.sin(ang);
    return ringOf(f, pts.map(([x, y]) => [cu + (x * c - y * s) / f.lu, cv + (x * s + y * c) / f.lv]));
  };
  const rectM = (hx, hy) => [[-hx, -hy], [hx, -hy], [hx, hy], [-hx, hy]];
  const ngonM = (rM, n, a0 = 0) => Array.from({ length: n }, (_, i) => [Math.cos(a0 + (i / n) * Math.PI * 2) * rM, Math.sin(a0 + (i / n) * Math.PI * 2) * rM]);
  function stadiumM(hx, hy, rad, n = 4) {
    rad = Math.min(rad, hx * 0.98, hy * 0.98);
    const pts = [];
    for (const [x, y, a0] of [[hx - rad, hy - rad, 0], [-hx + rad, hy - rad, Math.PI / 2], [-hx + rad, -hy + rad, Math.PI], [hx - rad, -hy + rad, Math.PI * 1.5]])
      for (let i = 0; i <= n; i++) {
        const a = a0 + (i / n) * (Math.PI / 2);
        pts.push([x + Math.cos(a) * rad, y + Math.sin(a) * rad]);
      }
    return pts;
  }
  // a circle or ellipse that stays round on the ground whatever the lot's proportions
  function roundAt(f, cu, cv, rM, n) {
    const pts = [];
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      pts.push([cu + (Math.cos(a) * rM) / f.lu, cv + (Math.sin(a) * rM) / f.lv]);
    }
    return ringOf(f, pts);
  }
  function chamferAt(f, cu, cv, hu, hv, cutM) {
    const cu2 = Math.min(hu * 0.45, cutM / f.lu), cv2 = Math.min(hv * 0.45, cutM / f.lv);
    return ringOf(f, [[cu - hu + cu2, cv - hv], [cu + hu - cu2, cv - hv], [cu + hu, cv - hv + cv2], [cu + hu, cv + hv - cv2], [cu + hu - cu2, cv + hv], [cu - hu + cu2, cv + hv], [cu - hu, cv + hv - cv2], [cu - hu, cv - hv + cv2]]);
  }
  // designs with their own roofs (pitched, mansard, sawtooth...) get no rooftop plant box
  const NO_ROOF_BOX = new Set(["townhomes", "pavilion", "gable", "hip", "duplex", "canal", "cottages", "sawtooth", "mansard", "mansardrow", "porchrow", "turret", "chamfered", "brownstone", "tripledecker", "livework"]);
  // How much of its lot a building covers, in footprint units: [u0, u1, v0, v1]
  function partsBox(f, parts) {
    const det = f.u[0] * f.v[1] - f.u[1] * f.v[0], box = [Infinity, -Infinity, Infinity, -Infinity];
    const uv = (q) => { const x = q[0] - f.c[0], y = q[1] - f.c[1]; return [(x * f.v[1] - y * f.v[0]) / det, (y * f.u[0] - x * f.u[1]) / det]; };
    for (const p of parts) for (const q of p.ring) {
      const [a, b] = uv(q);
      (box[0] = Math.min(box[0], a)), (box[1] = Math.max(box[1], a)), (box[2] = Math.min(box[2], b)), (box[3] = Math.max(box[3], b));
    }
    return { box, uv };
  }
  // the size it is drawn at, [width, depth] in metres
  function drawnSize(ring, parts) {
    const f = ringFrame(ring), b = partsBox(f, parts).box;
    return [(b[1] - b[0]) * f.lu, (b[3] - b[2]) * f.lv];
  }
  // A size the player set is the size of the building itself, whatever its design would leave free around it.
  const sizedOv = (ov) => !!(ov && (ov.wd || ov.fit));
  function towerMassing(ring, H, depth = 0, lm = false, ov = null) {
    const parts = massingParts(ring, H, depth, lm, ov);
    if (depth || !sizedOv(ov) || !parts.length) return parts;
    const f = ringFrame(editRing(ring, ov)), { box: [u0, u1, v0, v1], uv } = partsBox(f, parts);
    if (!(u1 - u0 > 0.01 && v1 - v0 > 0.01)) return parts;
    const fit = (q) => { const [a, b] = uv(q); return fpt(f, (2 * (a - u0)) / (u1 - u0) - 1, (2 * (b - v0)) / (v1 - v0) - 1); };
    for (const p of parts) {
      p.ring = p.ring.map(fit);
      if (p.holes) p.holes = p.holes.map((o) => o.map(fit));
    }
    return parts;
  }
  function massingParts(ring, H, depth, lm, ov) {
    // ov: the player's edits to this building (see z.edits); seed keeps a building's look when its lot changed
    let seed = ov && ov.seed && !depth ? ov.seed : hashRing(ring);
    if (!depth) ring = editRing(ring, ov);
    const r = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
    const pick = (opts) => {
      let tot = 0;
      for (const o of opts) tot += o[1];
      let x = r() * tot;
      for (const o of opts) if ((x -= o[1]) <= 0) return o[0];
      return opts[0][0];
    };
    const anyOf = (arr) => arr[Math.floor(r() * arr.length)];
    const f = ringFrame(ring);
    const parts = [];
    // picks a design as usual (so the rest of the building's dice stay the same), then honours the
    // player's choice if it is one this building could have had
    const chooseForm = (opts) => {
      const got = pick(opts);
      if (depth) return got;
      parts.options = opts.filter((o) => o[1] > 0).map((o) => o[0]);
      return ov && ov.form && opts.some((o) => o[0] === ov.form) ? ov.form : got;
    };
    const add = (rg, base, top, k, holes) => top > base + 0.2 && parts.push({ ring: rg, base, top, k, holes });
    const body = r() < 0.7 ? anyOf(MODERN_KINDS) : BODY_KINDS[Math.floor(r() * BODY_KINDS.length)];
    const bands = r() < 0.2;
    const shaft = (rg, base, top, k) => {
      if (!bands) return add(rg, base, top, k);
      const step = Math.max(3.5 * (4 + Math.floor(r() * 3)), (top - base) / 18);
      let b = base;
      while (top - b > step + 2) {
        add(rg, b, b + step - 0.7, k);
        add(rg, b + step - 0.7, b + step, PART.band);
        b += step;
      }
      add(rg, b, top, k);
    };
    const roofBox = (cu, cv, top, s) => {
      const hu = Math.min(s, 0.92 - Math.abs(cu)), hv = Math.min(s * (f.lu / f.lv), 0.92 - Math.abs(cv));
      if (hu > 0.02 && hv > 0.02) add(boxAt(f, cu, cv, hu, hv), top, top + 2.5 + r() * 2, PART.roof);
    };
    // The roof a box can stand on at (cu, cv): the same surface under its whole footprint, not a courtyard,
    // a lower wing or a party wall. The middle of the lot and other spots are tried when its own won't do.
    const roofUnder = (cu, cv, s, tall) => { // tall: the parts, highest first, each with its box
      const hu = Math.min(s, 0.92 - Math.abs(cu)), hv = Math.min(s * (f.lu / f.lv), 0.92 - Math.abs(cv));
      if (hu <= 0.02 || hv <= 0.02) return null;
      let base = null;
      for (const a of [0, -0.98, 0.98])
        for (const b of [0, -0.98, 0.98]) {
          const q = boxAt(f, cu + hu * a, cv + hv * b, 0.001, 0.001)[0];
          const on = tall.find(({ p, x0, x1, y0, y1 }) => q[0] >= x0 && q[0] <= x1 && q[1] >= y0 && q[1] <= y1 && pointInPolygon(q, p.ring) && !(p.holes || []).some((o) => pointInPolygon(q, o)));
          const t = on ? on.p.top : 0;
          if (base == null) base = t;
          if (t < 5 || Math.abs(t - base) > 0.05) return null;
        }
      return base;
    };
    const greenRoof = (rg, top) => add(rg, top, top + 0.8, PART.green);
    const big = f.lu > 15 && f.lv > 12;
    const luWas = ov && ov.w && !depth ? ov.w : f.lu; // its width before it widened into the block

    if (H < 45) {
      const low = H < 17;
      // A wide lot becomes a row of separate buildings (a deep one, a front and a back row), each
      // its own design and height, the way a street fills up plot by plot.
      if (!depth && !(ov && ov.form) && luWas > (low ? 14 : 28) && r() < (luWas > 45 ? 0.7 : 0.4)) {
        const rows = f.lv > 24 && r() < 0.6 ? [[-1, -0.06], [0.06, 1]] : [[-1, 1]];
        rows.forEach(([v0, v1], ri) => {
          const plotM = low ? 9 + r() * 12 : 20 + r() * 28;
          const n = clamp(Math.round((f.lu * 2) / plotM), 2, 7);
          const gapU = (r() < 0.6 ? 0.15 : 1.2) / f.lu; // a party wall or a narrow passage
          let u = -1;
          for (let i = 0; i < n && u < 0.98; i++) {
            const w = i === n - 1 ? 1 - u : Math.min(1 - u, (2 / n) * (0.7 + r() * 0.6));
            if (w * f.lu < 5) break;
            const hh = clamp(H * (ri ? 0.75 + r() * 0.25 : 0.8 + r() * 0.35), 6, 44);
            for (const p of towerMassing(subRect(f, u, u + w - (u + w < 0.999 ? gapU : 0), v0, v1), hh, 1)) parts.push(p);
            u += w;
          }
        });
        parts.form = "parcels";
        return parts;
      }
      const palK = [PART.white, PART.dark, PART.wood, PART.body, PART.accent, PART.stone, PART.glass];
      const k0 = Math.floor(r() * palK.length);
      const kOf = (i) => palK[(k0 + i) % palK.length];
      const mu = (m) => m / f.lu, mv = (m) => m / f.lv; // metres to footprint units
      // u ranges for n plots side by side across the lot
      const plots = (n) => Array.from({ length: n }, (_, i) => [-1 + (2 * i) / n, -1 + (2 * (i + 1)) / n]);
      // a pitched roof: slices narrowing to a ridge along u (or along v, so the gable faces the street)
      const pitched = (u0, u1, v0, v1, base, rise, k, ridgeV, n = 4) => {
        for (let i = 0; i < n; i++) {
          const s = 1 - i / n;
          const b = base + (rise * i) / n, t = base + (rise * (i + 1)) / n;
          if (ridgeV) {
            const c = (u0 + u1) / 2, hw = ((u1 - u0) / 2) * s;
            add(subRect(f, c - hw, c + hw, v0, v1), b, t, k);
          } else {
            const c = (v0 + v1) / 2, hw = ((v1 - v0) / 2) * s;
            add(subRect(f, u0, u1, c - hw, c + hw), b, t, k);
          }
        }
      };
      // a hipped roof: slices shrinking the same distance on every side
      const hipped = (u0, u1, v0, v1, base, rise, k, n = 4) => {
        const HU = ((u1 - u0) / 2) * f.lu, HV = ((v1 - v0) / 2) * f.lv, m = Math.min(HU, HV) * 0.9;
        const cu = (u0 + u1) / 2, cv = (v0 + v1) / 2;
        for (let i = 0; i < n; i++) {
          const d = (m * i) / n;
          add(subRect(f, cu - (HU - d) / f.lu, cu + (HU - d) / f.lu, cv - (HV - d) / f.lv, cv + (HV - d) / f.lv), base + (rise * i) / n, base + (rise * (i + 1)) / n, k);
        }
      };
      const form = chooseForm(low
        ? [
            ["block", 1], ["row", f.lu > 14 ? 3 : 0], ["ell", 1.5], ["retail", H > 14 ? 1.5 : 0], ["zigzag", f.lu > 18 ? 1 : 0], ["corner", 1], ["timber", 2],
            ["pavilion", H < 14 ? 2 : 0], ["modular", H > 9 ? 2 : 0], ["townhomes", f.lu > 14 ? 3 : 0], ["ublock", big ? 1.5 : 0], ["courtyard", big ? 1 : 0],
            ["gable", 4], ["hip", 2.5], ["duplex", f.lu > 7 ? 3 : 0], ["canal", f.lu > 9 ? 2.5 : 0], ["brownstone", f.lu > 9 && H > 9 ? 3 : 0], ["walkup", H > 8 ? 3 : 0],
            ["cornershop", 2.5], ["cottages", f.lu > 11 && f.lv > 9 ? 2.5 : 0], ["sawtooth", f.lu > 8 && f.lv > 8 ? 1.5 : 0], ["splitlevel", 2], ["livework", H > 8 ? 2 : 0],
            ["tripledecker", H > 9 ? 2 : 0], ["mansardrow", f.lu > 9 ? 2 : 0], ["atriumhouse", f.lu > 9 && f.lv > 8 ? 1.5 : 0], ["stackedflats", H > 9 ? 2 : 0], ["porchrow", f.lu > 11 ? 2 : 0],
          ]
        : [
            ["block", 0.6], ["courtyard", big ? 2 : 0], ["ell", 1], ["terrace", 1], ["retail", 2], ["fiveOverOne", big ? 4 : 0], ["ublock", big ? 2 : 0], ["zigzag", f.lu > 18 ? 1.5 : 0],
            ["corner", 2], ["timber", 2], ["gateway", f.lu > 24 ? 1.5 : 0], ["modular", 1.5], ["greenstep", 1.5],
            ["perimeter", big ? 4 : 0], ["chamfered", big ? 2.5 : 0], ["stepback", 3], ["mansard", f.lv > 6 ? 2.5 : 0], ["bays", f.lu > 8 ? 3 : 0], ["balconies", 3], ["loft", 2.5],
            ["bars", f.lu > 14 && f.lv > 9 ? 2 : 0], ["podiumbars", f.lv > 14 ? 2.5 : 0], ["hybrid", f.lu > 16 ? 2 : 0], ["twocourt", f.lu > 32 && f.lv > 13 ? 2 : 0], ["arcade", 2],
            ["fins", 2], ["pixel", f.lu > 12 ? 2 : 0], ["townbase", f.lv > 12 ? 2.5 : 0], ["lowfront", big ? 1.5 : 0], ["pilotis", 1.2], ["rounded", 2], ["cascade", f.lu > 14 ? 1.5 : 0],
            ["turret", f.lu > 8 && f.lv > 8 ? 1.5 : 0], ["bridged", f.lv > 14 ? 1.2 : 0], ["deckaccess", 1.5],
          ]);
      const lowKind = () => anyOf(r() < 0.75 ? MODERN_KINDS : BODY_KINDS);
      if (form === "row") {
        // narrow attached buildings, each its own height and colour
        const n = Math.max(2, Math.min(6, Math.round((f.lu * 2) / (7 + r() * 8))));
        let u = -1;
        for (let i = 0; i < n; i++) {
          const w = i === n - 1 ? 1 - u : (2 / n) * (0.75 + r() * 0.5);
          const hh = Math.max(6, H * (0.7 + r() * 0.5));
          add(subRect(f, u, Math.min(1, u + w), -1, 1 - r() * 0.3), 0, hh, lowKind());
          u += w;
          if (u >= 1) break;
        }
      } else if (form === "courtyard") {
        const iu = 1 - Math.min(0.6, 14 / f.lu), iv = 1 - Math.min(0.6, 14 / f.lv);
        const outer = subRect(f, -1, 1, -1, 1), hole = subRect(f, -iu, iu, -iv, iv).reverse();
        add(outer, 0, H, body, [hole]);
        if (r() < 0.5) add(subRect(f, -1, 1, -1, -iv), H, H + 3.5, PART.top);
        greenRoof(subRect(f, -iu, iu, -iv, iv), 0);
      } else if (form === "ell") {
        const cut = -0.3 + r() * 0.6, back = -0.2 + r() * 0.5;
        add(subRect(f, -1, cut, -1, 1), 0, H, body);
        add(subRect(f, cut, 1, -1, back), 0, Math.max(6, H * (0.55 + r() * 0.35)), lowKind());
      } else if (form === "terrace") {
        const steps = 2 + Math.floor(r() * 2);
        for (let i = 0; i < steps; i++) add(subRect(f, -1, 1, -1 + (i * 1.2) / steps, 1), i === 0 ? 0 : H * (i / steps), H * ((i + 1) / steps), i === 0 ? body : PART.top);
      } else if (form === "retail") {
        const shop = 4.5 + r() * 1.5;
        add(subRect(f, -1, 1, -1, 1), 0, shop, PART.podium);
        const iu = 0.92 + r() * 0.08, iv = 0.85 + r() * 0.1;
        add(subRect(f, -iu, iu, -iv, iv), shop, H - (r() < 0.5 ? 3.5 : 0), body);
        add(subRect(f, -iu * 0.85, iu * 0.85, -iv * 0.7, iv * 0.7), H - 3.5, H, PART.top);
      } else if (form === "fiveOverOne") {
        // the 2020s US standard: a concrete shop floor, then wood-frame flats round a courtyard
        // deck, the street face broken into panels of different colours
        const shop = 4.5;
        add(subRect(f, -1, 1, -1, 1), 0, shop, PART.podium);
        const du = Math.min(0.42, 12 / f.lu), dv = Math.min(0.42, 12 / f.lv);
        const m = 3 + Math.floor(r() * 3);
        const kinds = [PART.white, PART.dark, PART.wood, PART.body, PART.accent];
        const k0 = Math.floor(r() * kinds.length);
        for (let i = 0; i < m; i++) {
          const u0 = -1 + (2 * i) / m, u1 = -1 + (2 * (i + 1)) / m;
          add(subRect(f, u0, u1, -1, -1 + 2 * dv), shop, H - (i % 2 ? 0 : 1.2), kinds[(k0 + i) % kinds.length]);
        }
        add(subRect(f, -1, 1, 1 - 2 * dv, 1), shop, H, body);
        add(subRect(f, -1, -1 + 2 * du, -1 + 2 * dv, 1 - 2 * dv), shop, H, kinds[(k0 + 2) % kinds.length]);
        add(subRect(f, 1 - 2 * du, 1, -1 + 2 * dv, 1 - 2 * dv), shop, H, kinds[(k0 + 3) % kinds.length]);
        greenRoof(subRect(f, -1 + 2 * du, 1 - 2 * du, -1 + 2 * dv, 1 - 2 * dv), shop);
        const cu0 = r() < 0.5 ? -1 : 1 - 2 * du;
        add(subRect(f, cu0, cu0 + 2 * du, -1, -1 + 2 * dv), H - 1, H + 3 + r() * 3, PART.glass); // corner feature
      } else if (form === "ublock") {
        // flats round a garden open to the street
        const du = Math.min(0.4, 11 / f.lu), dv = Math.min(0.5, 12 / f.lv);
        add(subRect(f, -1, -1 + 2 * du, -1, 1), 0, H, body);
        add(subRect(f, 1 - 2 * du, 1, -1, 1), 0, H * (0.8 + r() * 0.2), body);
        add(subRect(f, -1 + 2 * du, 1 - 2 * du, 1 - 2 * dv, 1), 0, H, lowKind());
        greenRoof(subRect(f, -1 + 2 * du, 1 - 2 * du, -1, 1 - 2 * dv), 0);
      } else if (form === "zigzag") {
        // a sawtooth front: bays step in and out with alternating heights
        const n = 3 + Math.floor(r() * 4);
        const ka = anyOf(MODERN_KINDS), kb = anyOf(MODERN_KINDS);
        for (let i = 0; i < n; i++) {
          const u0 = -1 + (2 * i) / n, u1 = -1 + (2 * (i + 1)) / n;
          add(subRect(f, u0, u1, i % 2 ? -0.75 : -1, i % 2 ? 1 : 0.85), 0, i % 2 ? H * (0.8 + r() * 0.1) : H, i % 2 ? kb : ka);
        }
      } else if (form === "corner") {
        // a mid-rise with a taller glass corner
        const hh = H * (0.8 + r() * 0.1);
        add(subRect(f, -1, 1, -1, 1), 0, hh, body);
        const cw = Math.min(0.5, 10 / f.lu), cd = Math.min(0.6, 10 / f.lv);
        const side = r() < 0.5 ? -1 : 1;
        add(side < 0 ? subRect(f, -1, -1 + 2 * cw, -1, -1 + 2 * cd) : subRect(f, 1 - 2 * cw, 1, -1, -1 + 2 * cd), 0, H + 3 + r() * 6, PART.glass);
      } else if (form === "timber") {
        // mass timber with a planted roof
        add(subRect(f, -0.96, 0.96, -0.94, 0.94), 0, H, PART.wood);
        greenRoof(subRect(f, -0.8, 0.8, -0.75, 0.75), H);
        if (r() < 0.5) add(subRect(f, -0.96, 0.96, -0.94, -0.85), H, H + 1.1, PART.dark);
      } else if (form === "gateway") {
        // two blocks joined over a passage to the street behind
        const gap = Math.min(0.3, 6 / f.lu);
        add(subRect(f, -1, -gap, -1, 1), 0, H, body);
        add(subRect(f, gap, 1, -1, 1), 0, H * (0.85 + r() * 0.15), body);
        add(subRect(f, -gap, gap, -0.9, 0.9), Math.min(8, H * 0.45), H * 0.85, PART.glass);
      } else if (form === "pavilion") {
        // low glass hall under a thin overhanging roof
        add(subRect(f, -0.82, 0.82, -0.78, 0.78), 0, H - 0.9, PART.glass);
        add(subRect(f, -1, 1, -1, 1), H - 0.9, H, PART.white);
        if (r() < 0.6) greenRoof(subRect(f, -0.7, 0.7, -0.6, 0.6), H);
      } else if (form === "modular") {
        // stacked boxes, each shifted, with roof terraces where they overhang
        const n = 2 + Math.floor(r() * 3);
        let b = 0;
        for (let i = 0; i < n; i++) {
          const t = H * ((i + 1) / n);
          const hu = 0.65 + r() * 0.3, hv = 0.6 + r() * 0.35;
          const cu = (r() - 0.5) * 2 * (1 - hu), cv = (r() - 0.5) * 2 * (1 - hv);
          add(boxAt(f, cu, cv, hu, hv), b, t, i % 2 ? PART.white : body);
          if (i < n - 1 && r() < 0.6) greenRoof(boxAt(f, cu, cv, hu * 0.9, hv * 0.9), t);
          b = t;
        }
      } else if (form === "greenstep") {
        // terraces planted all the way up
        const steps = 3 + Math.floor(r() * 2);
        for (let i = 0; i < steps; i++) {
          const v0 = -1 + (i * 1.3) / steps;
          const top = H * ((i + 1) / steps);
          add(subRect(f, -1, 1, v0, 1), i ? H * (i / steps) : 0, top, i % 2 ? PART.white : body);
          if (i < steps - 1) greenRoof(subRect(f, -1, 1, v0, v0 + 1.3 / steps), top);
        }
      } else if (form === "townhomes") {
        // modern flat-roofed townhouses with roof decks
        const n = Math.max(3, Math.min(8, Math.round((f.lu * 2) / 6.5)));
        const kinds = [PART.white, PART.dark, PART.wood];
        for (let i = 0; i < n; i++) {
          const u0 = -1 + (2 * i) / n, u1 = -1 + (2 * (i + 1)) / n;
          const hh = i % 2 ? H * 0.88 : H;
          const front = -1 + (i % 3) * 0.05;
          add(subRect(f, u0, u1, front, 0.6), 0, hh, kinds[(i + (seed & 1)) % 3]);
          add(subRect(f, u0 + 0.15 / n, u1 - 0.15 / n, 0.25, 0.55), hh, hh + 2.6, PART.dark);
        }
      } else if (form === "gable" || form === "hip") {
        // a house or small block under a pitched or hipped roof, sometimes with a porch
        const rise = Math.min(4.5, 2 + Math.min(f.lu, f.lv) * 0.18), wall = Math.max(3.5, H - rise);
        const pv = r() < 0.5 && f.lv > 5 ? Math.max(-0.6, -1 + mv(2)) : -1;
        const iu = r() < 0.5 ? 0.92 : 1;
        add(subRect(f, -iu, iu, pv, 1), 0, wall, lowKind());
        if (form === "gable") pitched(-iu, iu, pv, 1, wall, rise, PART.roof, f.lv > f.lu * 1.2);
        else hipped(-iu, iu, pv, 1, wall, rise, PART.roof);
        if (pv > -1) add(subRect(f, -0.5, 0.2, -1, pv), 2.6, 2.9, PART.white); // porch roof
      } else if (form === "duplex") {
        // two mirrored homes, gables to the street, each with a porch
        const rise = Math.min(4, 2 + f.lu * 0.12), pv = f.lv > 5 ? Math.max(-0.6, -1 + mv(2.2)) : -1;
        [[-1, -0.01, 0], [0.01, 1, 1]].forEach(([a, b, sd]) => {
          const wall = Math.max(3.5, H - rise) * (sd ? 0.92 + r() * 0.08 : 1);
          add(subRect(f, a, b, pv, 1), 0, wall, kOf(sd));
          pitched(a, b, pv, 1, wall, rise, PART.roof, true);
          if (pv > -1) add(subRect(f, sd ? b - (b - a) * 0.45 : a, sd ? b : a + (b - a) * 0.45, -1, pv), 2.6, 2.9, PART.white);
        });
      } else if (form === "canal") {
        // narrow tall houses with stepped gables to the street, each its own colour
        const n = clamp(Math.round((f.lu * 2) / (5 + r() * 3)), 2, 7);
        plots(n).forEach(([u0, u1], i) => {
          const hh = Math.max(6, H * (0.75 + r() * 0.3) - 3);
          add(subRect(f, u0, u1, -1, 0.9), 0, hh, kOf(i));
          const c = (u0 + u1) / 2, w = (u1 - u0) / 2;
          for (let s2 = 0; s2 < 3; s2++) add(subRect(f, c - w * (1 - (s2 + 1) / 4), c + w * (1 - (s2 + 1) / 4), -1, 0.9), hh + s2 * 1.2, hh + (s2 + 1) * 1.2, kOf(i));
        });
      } else if (form === "brownstone") {
        // stone row houses with stoops and a cornice
        const n = clamp(Math.round((f.lu * 2) / (6 + r() * 2)), 2, 7), pv = Math.max(-0.6, -1 + mv(2.5));
        const hh = Math.max(8, H * (0.9 + r() * 0.1));
        plots(n).forEach(([u0, u1], i) => {
          const top = hh - (i % 3 === 2 ? 1.2 : 0);
          add(subRect(f, u0, u1, pv, 1), 0, top, r() < 0.7 ? PART.stone : PART.dark);
          add(subRect(f, u0, u1, Math.max(-1, pv - mv(0.4)), pv + mv(0.6)), top - 0.8, top, PART.band); // cornice
          add(subRect(f, u0 + (u1 - u0) * 0.15, u0 + (u1 - u0) * 0.4, -1, pv), 0, 1.6, PART.stone); // stoop
        });
      } else if (form === "walkup") {
        // three or four storeys of flats with bay windows and a stair tower on the roof
        const bv = Math.min(0.3, mv(1));
        add(subRect(f, -1, 1, -1 + bv, 1), 0, H, lowKind());
        const n = clamp(Math.round((f.lu * 2) / 8), 1, 4);
        plots(n).forEach(([u0, u1], i) => {
          const c = (u0 + u1) / 2, hw = Math.min((u1 - u0) * 0.35, mu(1.6));
          add(subRect(f, c - hw, c + hw, -1, -1 + bv), 1, H - 0.6, i % 2 ? PART.white : PART.glass);
        });
        add(boxAt(f, (r() - 0.5) * 0.5, 0.4, Math.min(0.3, mu(2)), Math.min(0.3, mv(2.5))), H, H + 2.8, PART.dark);
      } else if (form === "cornershop") {
        // a shop with an awning and a flat or two above
        const sv = Math.min(0.3, mv(1.5)), shop = 4.2;
        add(subRect(f, -1, 1, -1 + sv, 1), 0, shop, PART.podium);
        add(subRect(f, -1, 1, -1, -1 + sv), 3, 3.3, PART.accent); // awning
        add(subRect(f, -0.97, 0.97, -1 + sv, 0.96), shop, H, lowKind());
      } else if (form === "cottages") {
        // a cottage court: small gabled houses round a shared lawn
        const nu = clamp(Math.floor((f.lu * 2) / 9), 1, 3), nv = clamp(Math.floor((f.lv * 2) / 10), 1, 2);
        greenRoof(subRect(f, -1, 1, -1, 1), 0);
        const wall = Math.max(3.2, Math.min(H, 8) - 2.2);
        for (let i = 0; i < nu; i++)
          for (let j = 0; j < nv; j++) {
            const u0 = -1 + (2 * i) / nu, u1 = u0 + 2 / nu, v0 = -1 + (2 * j) / nv, v1 = v0 + 2 / nv;
            const iu = (u1 - u0) * 0.15, iv = (v1 - v0) * 0.15;
            add(subRect(f, u0 + iu, u1 - iu, v0 + iv, v1 - iv), 0, wall, kOf(i + j));
            pitched(u0 + iu, u1 - iu, v0 + iv, v1 - iv, wall, 2.2, PART.roof, (i + j) % 2 === 0, 3);
          }
      } else if (form === "sawtooth") {
        // a workshop or studio under a sawtooth roof
        const wall = Math.max(4, H - 3.5);
        add(subRect(f, -1, 1, -1, 1), 0, wall, r() < 0.5 ? PART.stone : PART.dark);
        const n = clamp(Math.round((f.lv * 2) / 7), 2, 6);
        for (let i = 0; i < n; i++) {
          const v0 = -1 + (2 * i) / n, v1 = v0 + 2 / n;
          for (let s2 = 0; s2 < 3; s2++) add(subRect(f, -0.97, 0.97, v0 + ((v1 - v0) * s2) / 3, v1), wall + (3.5 * s2) / 3, wall + (3.5 * (s2 + 1)) / 3, s2 === 2 ? PART.glass : PART.roof);
        }
      } else if (form === "splitlevel") {
        // two offset volumes, the low one with a roof terrace
        const sp = -0.2 + r() * 0.4, h1 = Math.max(3.5, H * (0.55 + r() * 0.15));
        add(subRect(f, -1, sp, -1, 0.6), 0, h1, kOf(0));
        add(subRect(f, sp, 1, -0.6, 1), 0, H, kOf(2));
        if (r() < 0.6) greenRoof(subRect(f, -0.95, sp - 0.05, -0.95, 0.55), h1);
      } else if (form === "livework") {
        // a glass workshop floor with homes above and a roof deck
        add(subRect(f, -0.95, 0.95, Math.max(-0.85, -1 + mv(1.2)), 1), 0, 4.5, PART.glass);
        add(subRect(f, -1, 1, -1, 1), 4.5, H, kOf(1));
        add(subRect(f, -0.6, 0.6, 0.2, 0.9), H, H + 2.6, PART.dark);
      } else if (form === "tripledecker") {
        // narrow three-flat houses with stacked front porches
        const n = clamp(Math.round((f.lu * 2) / 9), 1, 4), pv = Math.max(-0.55, -1 + mv(2.4));
        const floors = clamp(Math.round((H - 1.5) / 3.1), 2, 4);
        plots(n).forEach(([u0, u1], i) => {
          add(subRect(f, u0, u1, pv, 1), 0, H - 1.5, kOf(i));
          add(subRect(f, u0, u1, pv, 1), H - 1.5, H, PART.band);
          for (let fl = 0; fl < floors; fl++) add(subRect(f, u0 + (u1 - u0) * 0.45, u1 - (u1 - u0) * 0.05, -1, pv), fl * 3.1 + 2.6, fl * 3.1 + 2.95, PART.white);
        });
      } else if (form === "mansardrow") {
        // row houses with slate mansard roofs
        const n = clamp(Math.round((f.lu * 2) / (6 + r() * 3)), 2, 6), hh = Math.max(5, H - 3.4);
        const ku = Math.min(0.25, mu(0.4)), kv = Math.min(0.2, mv(0.8)), kv2 = Math.min(0.3, mv(1.8));
        plots(n).forEach(([u0, u1], i) => {
          add(subRect(f, u0, u1, -1, 1), 0, hh - (i % 2 ? 0.6 : 0), i % 3 ? PART.stone : kOf(i));
          add(subRect(f, u0 + ku / n, u1 - ku / n, -1 + kv, 1 - kv), hh - (i % 2 ? 0.6 : 0), hh + 2.4, PART.dark);
          add(subRect(f, u0 + (2 * ku) / n, u1 - (2 * ku) / n, -1 + kv2, 1 - kv2), hh + 2.4, hh + 3.4, PART.dark);
        });
      } else if (form === "atriumhouse") {
        // low homes round a private courtyard
        const iu = 1 - Math.min(0.7, mu(4)), iv = 1 - Math.min(0.7, mv(4));
        add(subRect(f, -1, 1, -1, 1), 0, Math.min(H, 7 + r() * 4), lowKind(), [subRect(f, -iu, iu, -iv, iv).reverse()]);
        greenRoof(subRect(f, -iu, iu, -iv, iv), 0);
      } else if (form === "stackedflats") {
        // an upper box slid over a lower one, with a terrace on the step
        const h1 = H * (0.45 + r() * 0.15);
        add(subRect(f, -1, 0.7, -1, 0.7), 0, h1, kOf(0));
        add(subRect(f, -0.7, 1, -0.7, 1), h1, H, kOf(3));
        add(subRect(f, 0.7, 1, -0.7, 1), 0, h1, PART.glass);
        greenRoof(subRect(f, -1, -0.72, -1, 0.68), h1);
      } else if (form === "porchrow") {
        // gabled row houses, each with a front porch
        const n = clamp(Math.round((f.lu * 2) / 7), 2, 6), pv = Math.max(-0.55, -1 + mv(2.5));
        plots(n).forEach(([u0, u1], i) => {
          const wall = Math.max(4, H * (0.85 + r() * 0.15) - 2.4);
          add(subRect(f, u0, u1, pv, 1), 0, wall, kOf(i % 3));
          pitched(u0, u1, pv, 1, wall, 2.4, PART.roof, true, 3);
          add(subRect(f, u0 + 0.02 / n, u1 - 0.02 / n, -1, pv), 2.6, 2.9, PART.white);
        });
      } else if (form === "perimeter") {
        // a European perimeter block: separate houses of different heights round a garden courtyard
        const du = Math.min(0.42, mu(12)), dv = Math.min(0.42, mv(12));
        [[-1, -1 + 2 * dv, 0], [1 - 2 * dv, 1, 2]].forEach(([v0, v1, ko]) => {
          const m = clamp(Math.round((f.lu * 2) / (16 + r() * 12)), 2, 6);
          plots(m).forEach(([u0, u1], i) => add(subRect(f, u0, u1, v0, v1), 0, H * (0.82 + r() * 0.18), kOf(i + ko)));
        });
        add(subRect(f, -1, -1 + 2 * du, -1 + 2 * dv, 1 - 2 * dv), 0, H * 0.9, kOf(4));
        add(subRect(f, 1 - 2 * du, 1, -1 + 2 * dv, 1 - 2 * dv), 0, H * 0.93, kOf(5));
        greenRoof(subRect(f, -1 + 2 * du, 1 - 2 * du, -1 + 2 * dv, 1 - 2 * dv), 0);
        const cs = r() < 0.5;
        add(subRect(f, cs ? -1 : 1 - 2 * du, cs ? -1 + 2 * du : 1, -1, -1 + 2 * dv), 0, H + 3.2, kOf(6)); // a taller corner
      } else if (form === "chamfered") {
        // a Barcelona block: cut corners, a courtyard, a set-back top floor
        const cut = Math.min(f.lu, f.lv) * 0.35, iu = 1 - Math.min(0.6, mu(13)), iv = 1 - Math.min(0.6, mv(13));
        const hole = () => [chamferAt(f, 0, 0, iu, iv, cut * 0.5).reverse()];
        add(chamferAt(f, 0, 0, 1, 1, cut), 0, H - 3.2, r() < 0.6 ? PART.stone : body, hole());
        add(chamferAt(f, 0, 0, 0.97, 0.96, cut * 0.95), H - 3.2, H, PART.dark, hole());
        greenRoof(chamferAt(f, 0, 0, iu, iv, cut * 0.5), 0);
      } else if (form === "stepback") {
        // a street wall, then upper floors set back behind a planted terrace
        const wallH = Math.min(H - 3.2, Math.max(12, H * 0.72)), sv = -1 + Math.min(0.5, mv(4));
        add(subRect(f, -1, 1, -1, 1), 0, wallH, body);
        greenRoof(subRect(f, -0.98, 0.98, -0.98, sv), wallH);
        if (H - wallH > 7) {
          const mid = wallH + (H - wallH) / 2, sv2 = sv + Math.min(0.3, mv(3));
          add(subRect(f, -0.96, 0.96, sv, 0.97), wallH, mid, PART.white);
          add(subRect(f, -0.85, 0.85, sv2, 0.92), mid, H, PART.glass);
        } else add(subRect(f, -0.96, 0.96, sv, 0.97), wallH, H, PART.glass);
      } else if (form === "mansard") {
        // Paris style: a stone front with balcony lines and a slate mansard with chimneys
        const wall = Math.max(10, H - 4.6), fv = Math.min(0.2, mv(0.6));
        add(subRect(f, -1, 1, -1 + fv, 1), 0, wall, PART.stone);
        for (const bh of [7.5, wall - 0.6]) add(subRect(f, -1, 1, -1, -1 + fv), bh - 0.3, bh, PART.dark);
        add(subRect(f, -0.98, 0.98, -1 + Math.min(0.35, mv(1.6)), 1 - Math.min(0.3, mv(1))), wall, wall + 3, PART.dark);
        add(subRect(f, -0.94, 0.94, -1 + Math.min(0.5, mv(2.6)), 1 - Math.min(0.45, mv(2))), wall + 3, wall + 4.6, PART.dark);
        if (f.lu > 8) for (let i = 0; i < 3; i++) add(boxAt(f, -0.7 + 0.7 * i, 0.2, Math.min(0.2, mu(0.8)), Math.min(0.25, mv(1.5))), wall + 3, wall + 6, PART.stone);
      } else if (form === "bays") {
        // flats with a row of bay windows over a shopfront
        const bv = Math.min(0.35, mv(1.2)), n = clamp(Math.round((f.lu * 2) / 7), 1, 10);
        add(subRect(f, -1, 1, -1 + bv, 1), 0, H, body);
        add(subRect(f, -1, 1, -1, -1 + bv), 0, 4.2, PART.podium);
        plots(n).forEach(([u0, u1], i) => {
          const c = (u0 + u1) / 2, hw = Math.min((u1 - u0) * 0.4, mu(1.7));
          add(subRect(f, c - hw, c + hw, -1, -1 + bv), 4.2, H - 1, i % 2 ? PART.glass : PART.white);
        });
      } else if (form === "balconies") {
        // continuous balconies on every floor or every other one
        const bv = Math.min(0.3, mv(1.4)), bu = Math.min(0.1, mu(0.6)), step = 3.2 * (r() < 0.5 ? 1 : 2);
        add(subRect(f, -1 + bu, 1 - bu, -1 + bv, 1), 0, H, body);
        for (let hb = step, i = 0; hb < H - 1 && i < 10; hb += step, i++) add(subRect(f, -1, 1, -1, -1 + bv), hb - 0.3, hb, PART.white);
      } else if (form === "loft") {
        // an old brick warehouse turned into flats: a glass rooftop addition and a water tank
        const wall = Math.max(10, H - 3.6);
        for (let b = 0, i = 0; b < wall - 0.5 && i < 8; i++) {
          const t2 = wall - b < 7.8 ? wall : b + 7.2;
          add(subRect(f, -1, 1, -1, 1), b, t2 - (t2 < wall ? 0.6 : 0), PART.stone);
          if (t2 < wall) add(subRect(f, -1, 1, -1, 1), t2 - 0.6, t2, PART.band);
          b = t2;
        }
        add(subRect(f, -0.8, 0.5, -0.6, 0.85), wall, H, PART.glass);
        const tr = Math.min(2.2, 0.28 * f.lu, 0.4 * f.lv);
        if (tr > 1) {
          add(boxAt(f, 0.7, 0.55, mu(tr * 0.6), mv(tr * 0.6)), wall, wall + 2.5, PART.dark);
          add(roundAt(f, 0.7, 0.55, tr, 10), wall + 2.5, wall + 6, PART.wood);
        }
      } else if (form === "bars") {
        // parallel slabs at right angles to the street with gardens between
        const n = clamp(Math.floor((f.lu * 2 + 10) / 22), 2, 5), bw = Math.min(mu(6), 0.9 / n);
        for (let i = 0; i < n; i++) {
          const c = -1 + (2 * (i + 0.5)) / n;
          add(subRect(f, c - bw, c + bw, -0.95, 0.95), 0, H * (0.85 + r() * 0.15), kOf(i));
          if (i < n - 1) greenRoof(subRect(f, c + bw, c + 2 / n - bw, -0.9, 0.9), 0);
        }
      } else if (form === "podiumbars") {
        // two slabs on a shop podium with a garden deck between
        const pod = 4.5 + r() * 1.5, dv = Math.min(0.42, mv(9));
        add(subRect(f, -1, 1, -1, 1), 0, pod, PART.podium);
        add(subRect(f, -0.97, 0.97, -1, -1 + 2 * dv), pod, H, kOf(0));
        add(subRect(f, -0.97, 0.97, 1 - 2 * dv, 1), pod, H * (0.8 + r() * 0.15), kOf(3));
        greenRoof(subRect(f, -0.95, 0.95, -1 + 2 * dv, 1 - 2 * dv), pod);
      } else if (form === "hybrid") {
        // a lower block with a taller point block at one end
        const lowH = Math.max(10, H * 0.6), pw = Math.min(0.45, mu(11)), left = r() < 0.5;
        add(subRect(f, -1, 1, -1, 1), 0, lowH, kOf(0));
        add(left ? subRect(f, -1, -1 + 2 * pw, -1, 1) : subRect(f, 1 - 2 * pw, 1, -1, 1), lowH, H + 3.2, kOf(2));
        greenRoof(left ? subRect(f, -1 + 2 * pw + 0.03, 0.95, -0.9, 0.9) : subRect(f, -0.95, 1 - 2 * pw - 0.03, -0.9, 0.9), lowH);
      } else if (form === "twocourt") {
        // a long block wrapped round two courtyards
        const dv = Math.min(0.4, mv(11)), du = Math.min(0.25, mu(11));
        const h1 = subRect(f, -1 + 2 * du, -du, -1 + 2 * dv, 1 - 2 * dv), h2 = subRect(f, du, 1 - 2 * du, -1 + 2 * dv, 1 - 2 * dv);
        add(subRect(f, -1, 1, -1, 1), 0, H, body, [h1.slice().reverse(), h2.slice().reverse()]);
        greenRoof(h1, 0);
        greenRoof(h2, 0);
      } else if (form === "arcade") {
        // upper floors carried over a colonnade along the street
        const av = Math.min(0.35, mv(3.5)), cw = Math.min(0.05, mu(0.4)), cd = Math.min(av / 2, mv(0.4));
        add(subRect(f, -1, 1, -1 + av, 1), 0, 4.5, PART.glass);
        add(subRect(f, -1, 1, -1, 1), 4.5, H, body);
        const n = clamp(Math.round((f.lu * 2) / 5), 2, 14);
        for (let i = 0; i <= n; i++) add(boxAt(f, -1 + cw + (i * (2 - 2 * cw)) / n, -1 + cd, cw, cd), 0, 4.5, PART.stone);
      } else if (form === "fins") {
        // a mid-rise office in glass behind closely spaced vertical fins
        const fv = Math.min(0.2, mv(0.8)), n = clamp(Math.round((f.lu * 2) / 3.5), 3, 18), fw = Math.min(mu(0.25), 0.3 / n);
        add(subRect(f, -1, 1, -1 + fv, 1), 0, H, PART.glass);
        for (let i = 0; i < n; i++) {
          const c = -1 + fw + (i * (2 - 2 * fw)) / (n - 1);
          add(subRect(f, c - fw, c + fw, -1, -1 + fv), 0, H, PART.dark);
        }
        add(subRect(f, -1, 1, -1 + fv, 1), H, H + 1.2, PART.dark);
      } else if (form === "pixel") {
        // a stack of boxes in different colours and heights, Dutch style
        const nu = clamp(Math.round((f.lu * 2) / 12), 2, 5), nv = f.lv > 12 ? 2 : 1;
        for (let i = 0; i < nu; i++)
          for (let j = 0; j < nv; j++) {
            const hh = H * (0.55 + r() * 0.45), u0 = -1 + (2 * i) / nu, v0 = -1 + (2 * j) / nv;
            add(subRect(f, u0, u0 + 2 / nu, v0, v0 + 2 / nv), 0, hh, kOf(i * 2 + j));
            if (r() < 0.35) greenRoof(subRect(f, u0 + 0.2 / nu, u0 + 1.8 / nu, v0 + 0.2 / nv, v0 + 1.8 / nv), hh);
          }
      } else if (form === "townbase") {
        // townhouses along the street with flats rising behind
        const tv = Math.min(0.5, mv(9)), n = clamp(Math.round((f.lu * 2) / 6), 2, 10);
        plots(n).forEach(([u0, u1], i) => add(subRect(f, u0, u1, -1, -1 + tv), 0, Math.min(H, 9 + (i % 2)), kOf(i % 3)));
        add(subRect(f, -1, 1, -1 + tv, 1), 0, H, body);
      } else if (form === "lowfront") {
        // a courtyard block open to the sun: the street side stays low under a planted roof
        const du = Math.min(0.42, mu(12)), dv = Math.min(0.42, mv(12)), lowH = Math.max(7, H * 0.35);
        add(subRect(f, -1, 1, 1 - 2 * dv, 1), 0, H, body);
        add(subRect(f, -1, -1 + 2 * du, -1, 1 - 2 * dv), 0, H * 0.9, kOf(1));
        add(subRect(f, 1 - 2 * du, 1, -1, 1 - 2 * dv), 0, H * 0.9, kOf(2));
        add(subRect(f, -1 + 2 * du, 1 - 2 * du, -1, -1 + 2 * dv), 0, lowH, kOf(3));
        greenRoof(subRect(f, -1 + 2 * du, 1 - 2 * du, -1, -1 + 2 * dv), lowH);
        greenRoof(subRect(f, -1 + 2 * du, 1 - 2 * du, -1 + 2 * dv, 1 - 2 * dv), 0);
      } else if (form === "pilotis") {
        // a block lifted on columns over an open ground floor, roof garden on top
        const lift = 4.5, nu = clamp(Math.round((f.lu * 2) / 7), 2, 8), cw = Math.min(0.05, mu(0.5)), cd = Math.min(0.08, mv(0.5));
        for (let i = 0; i < nu; i++) for (const cv of [-0.85, 0.85]) add(boxAt(f, -0.9 + (1.8 * i) / (nu - 1), cv, cw, cd), 0, lift, PART.white);
        const iu = 1 - Math.min(0.35, mu(3)), iv = 1 - Math.min(0.45, mv(3)); // the ground floor, set back behind the columns
        add(subRect(f, -iu, iu, -iv, iv), 0, lift, PART.glass);
        add(subRect(f, -1, 1, -1, 1), lift, H, kOf(0));
        greenRoof(subRect(f, -0.9, 0.9, -0.85, 0.85), H);
      } else if (form === "rounded") {
        // streamline: rounded corners and ribbon windows
        const rad = Math.min(f.lu, f.lv) * (0.35 + r() * 0.3);
        const outer = polyM(f, 0, 0, stadiumM(f.lu * 0.98, f.lv * 0.98, rad, 4)), inner = polyM(f, 0, 0, stadiumM(f.lu * 0.95, f.lv * 0.95, rad * 0.95, 4));
        const step = Math.max(3.2, H / 9);
        for (let b = 0; b < H - 0.5; b += step) {
          const t2 = Math.min(H, b + step);
          add(outer, b, b + (t2 - b) * 0.55, PART.white);
          add(inner, b + (t2 - b) * 0.55, t2, PART.glass);
        }
      } else if (form === "cascade") {
        // steps down along the street, every step a planted terrace
        const n = 3 + Math.floor(r() * 2);
        for (let i = 0; i < n; i++) {
          const hh = H * (1 - (i * 0.5) / n), u0 = -1 + (2 * i) / n;
          add(subRect(f, u0, u0 + 2 / n, -1, 1), 0, hh, i % 2 ? PART.white : body);
          if (i) greenRoof(subRect(f, u0 + 0.1 / n, u0 + 1.9 / n, -0.92, 0.92), hh);
        }
      } else if (form === "turret") {
        // a corner block with a round turret and a cap
        const rad = Math.min(5, f.lu * 0.3, f.lv * 0.3), cu = r() < 0.5 ? -1 + rad / f.lu : 1 - rad / f.lu, cv = -1 + rad / f.lv;
        add(subRect(f, -1, 1, -1, 1), 0, H, r() < 0.6 ? PART.stone : body);
        add(roundAt(f, cu, cv, rad, 14), 0, H + 3, kOf(1));
        add(roundAt(f, cu, cv, rad * 0.7, 12), H + 3, H + 5, PART.roof);
        add(roundAt(f, cu, cv, rad * 0.35, 8), H + 5, H + 6.5, PART.roof);
      } else if (form === "bridged") {
        // a front and a back block joined by a glass bridge over the courtyard
        const dv = Math.min(0.4, mv(9)), bw = Math.min(0.25, mu(5)), bc = (r() - 0.5) * 0.8;
        add(subRect(f, -1, 1, -1, -1 + 2 * dv), 0, H, kOf(0));
        add(subRect(f, -1, 1, 1 - 2 * dv, 1), 0, H * (0.86 + r() * 0.14), kOf(2));
        add(subRect(f, bc - bw, bc + bw, -1 + 2 * dv, 1 - 2 * dv), H * 0.55, H * 0.8, PART.glass);
        greenRoof(subRect(f, -1, 1, -1 + 2 * dv, 1 - 2 * dv), 0);
      } else if (form === "deckaccess") {
        // a slab reached by open walkways along the back, stair towers at the ends
        const gv = Math.min(0.3, mv(1.5)), sw = Math.min(0.15, mu(2.5));
        add(subRect(f, -1, 1, -1, 1 - gv), 0, H, body);
        for (let hb = 3.2, i = 0; hb < H - 1 && i < 10; hb += 3.2, i++) add(subRect(f, -1 + sw, 1 - sw, 1 - gv, 1), hb - 0.25, hb + 0.85, PART.white);
        add(subRect(f, -1, -1 + sw, 1 - gv, 1), 0, H + 1.5, PART.dark);
        add(subRect(f, 1 - sw, 1, 1 - gv, 1), 0, H + 1.5, PART.dark);
      } else add(subRect(f, -1, 1, -1, 1), 0, H, body);
      parts.form = form;
      if (r() < 0.4 && !NO_ROOF_BOX.has(form)) {
        const ru = (r() - 0.5) * 0.8, rv = (r() - 0.5) * 0.6, rs = 0.15 + r() * 0.1;
        // smaller where the wings are narrow; no box at all if no roof has room for it
        const tall = parts.map((p) => {
          let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
          for (const q of p.ring) (x0 = Math.min(x0, q[0])), (x1 = Math.max(x1, q[0])), (y0 = Math.min(y0, q[1])), (y1 = Math.max(y1, q[1]));
          return { p, x0, x1, y0, y1 };
        }).sort((a, b) => b.p.top - a.p.top);
        find: for (const k of [1, 0.5, 0.3])
          for (const [a, b] of [[ru, rv], [ru, 0.55], [ru, 0.75], [-0.75, rv], [0.75, rv], [-0.5, 0], [0.5, 0]]) {
            const base = roofUnder(a, b, rs * k, tall);
            if (base != null) { roofBox(a, b, base, rs * k); break find; }
          }
      }
      return parts;
    }

    // towers on a podium that fills the lot
    // the landmark at a zone's height limit stands on its whole lot, no podium
    const hasPod = r() < 0.55 && !lm;
    const pod = hasPod ? Math.min(H * 0.18, 6 + r() * 10) : 0;
    if (hasPod) {
      add(subRect(f, -1, 1, -1, 1), 0, pod, PART.podium);
      if (r() < 0.5) greenRoof(subRect(f, -0.95, 0.95, -0.92, 0.92), pod); // podium roof garden
    }
    const fill = hasPod ? 0.75 + r() * 0.2 : 0.9 + r() * 0.1;
    // about a third of towers are broad: big floorplates that can fill most of the lot
    const broad = r() < 0.32;
    const sizeM = Math.min(f.lv * fill, broad ? 60 : 36); // tower half-depth in metres
    let hu0 = Math.min(0.97, Math.min(f.lu * fill, broad ? 80 : 46, broad ? f.lu : sizeM * (1 + r() * 0.8)) / f.lu), hv0 = Math.min(0.97, sizeM / f.lv);
    let cu = (r() - 0.5) * (1 - hu0), cv = (r() - 0.5) * (1 - hv0);
    if (H > 250 && !lm) {
      // a supertall is never slimmer than 1:8 where its lot allows
      const half = H / 16;
      (hu0 = Math.max(hu0, Math.min(0.93, half / f.lu))), (hv0 = Math.max(hv0, Math.min(0.93, half / f.lv)));
      (cu = clamp(cu, -(1 - hu0) / 2, (1 - hu0) / 2)), (cv = clamp(cv, -(1 - hv0) / 2, (1 - hv0) / 2));
    }
    if (lm) {
      // fills its lot, but never wider than about 1:5 for its height (the long side of a slab may run further)
      const half = Math.max(16, H / 10);
      (hu0 = Math.min(0.97, (half * (f.lu > f.lv * 1.3 ? 2.4 : 1)) / f.lu)), (hv0 = Math.min(0.97, half / f.lv)), (cu = 0), (cv = 0);
    }
    let HU = hu0 * f.lu, HV = hv0 * f.lv, R = Math.min(HU, HV); // the same in metres
    // most towers are plain boxes in a few modern variants; the unusual shapes are rare
    let form = chooseForm([
      ["glassbox", 14], ["slab", 8], ["point", 8], ["stepped", 6], ["crownbox", 6], ["banded", 6], ["finned", 5], ["twotone", 5], ["annex", 4], ["frame", 4],
      ["recess", 4], ["shiftstack", 4], ["pinwheel", 2.5], ["stagger", 4], ["towerblock", 4], ["crossslab", 2.5], ["bundle3", 3], ["bundle4", 2.5],
      ["midbreak", 3.5], ["carved", 3], ["penthouse", 4], ["flushstep", 4],
      ["pyramidtop", 3], ["hiptop", 2.5], ["chiseltop", 2.5], ["lanterntop", 3], ["notchtop", 3], ["decolantern", H > 80 ? 2 : 0], ["flutecrown", H > 70 ? 2 : 0],
      ["spikecrown", H > 90 ? 1 : 0],
      // supertall designs: wide tops, crowns and facade detail
      ["crowntaper", H > 250 ? 1.2 : 0], ["prism", H > 250 ? 1.2 : 0], ["pinnacles", H > 250 ? 1 : 0], ["splitslab", H > 250 && HU > HV * 1.3 ? 1.2 : 0], ["bandedround", H > 250 ? 1 : 0],
      ["fincrown", H > 250 ? 1.2 : 0], ["ledges", H > 250 ? 1.2 : 0], ["pinstripe", H > 250 ? 1 : 0], ["cluster", H > 300 ? 1 : 0], ["softsteps", H > 250 ? 1.2 : 0],
      ["gridframe", H > 250 ? 1 : 0], ["stonecore", H > 250 ? 1 : 0], ["offsetpair", H > 250 ? 1 : 0], ["skygardens", H > 250 ? 1 : 0], ["bevel", H > 250 ? 1 : 0], ["stonepiers", H > 250 ? 1 : 0], ["nudgestack", H > 250 ? 1 : 0], ["glasslantern", H > 250 ? 1 : 0], ["wrapcorner", H > 250 ? 1 : 0], ["cornersteps", H > 250 ? 1 : 0],
      ["domeround", H > 60 ? 1.5 : 0], ["domelantern", H > 80 ? 1.2 : 0], ["drumdome", H > 80 ? 1.2 : 0], ["eggtop", H > 80 ? 1.3 : 0], ["vault", 1.6], ["softdome", H > 60 ? 1.5 : 0],
      ["twindome", f.lu > 30 && H > 80 ? 0.7 : 0],
      ["widebox", broad ? 6 : 1], ["megaslab", f.lu > 40 ? (broad ? 5 : 1.5) : 0], ["atrium", broad && R > 22 ? 3 : 0], ["widepair", broad && f.lu > 40 ? 3 : 0], ["plinthslab", broad ? 3 : 0.5],
      ["chamfer", 1.5], ["twin", f.lu > 28 ? 2 : 0], ["blade", 1.5], ["notched", 1.5], ["taper", 1.5], ["ell", 1.5],
      ["deco", 0.8], ["round", 0.8], ["offset", 0.8], ["slot", 0.8], ["terraced", 0.8], ["sawtooth", 0.8], ["capsule", 0.8], ["skygarden", H > 90 ? 0.8 : 0],
      ["twist", H > 90 ? 0.5 : 0], ["jenga", H > 70 ? 0.6 : 0], ["skybridge", f.lu > 30 && H > 80 ? 0.6 : 0], ["wedge", 0.5], ["ytower", H > 120 && R > 16 ? 0.4 : 0],
      ["cross", R > 14 ? 0.5 : 0], ["bullet", H > 70 ? 1.2 : 0], ["cantilever", H > 70 ? 0.6 : 0], ["hex", 0.5], ["cluster", R > 12 ? 0.6 : 0],
      ["hourglass", H > 80 ? 0.4 : 0], ["arch", H > 90 && f.lu > 24 ? 0.35 : 0], ["shard", H > 90 ? 0.4 : 0], ["diamond", 0.4], ["stackround", H > 60 ? 0.4 : 0], ["splay", H > 80 ? 0.4 : 0],
    ]);
    if (lm) form = chooseForm([["spikecrown", 1.5], ["crowntaper", 1], ["prism", 1], ["pinnacles", 1], ["splitslab", HU > HV * 1.25 ? 2.5 : 0.4], ["bandedround", 1], ["fincrown", 1], ["ledges", 1], ["pinstripe", 1], ["cluster", 1], ["softsteps", 1], ["gridframe", 1], ["stonecore", 1], ["offsetpair", 1], ["skygardens", 1], ["bevel", 1], ["stonepiers", 1], ["nudgestack", 1], ["glasslantern", 1], ["wrapcorner", 1], ["cornersteps", 1]]);
    if (!depth && sizedOv(ov)) {
      // the player's size: the design is picked as before, then drawn as big as the lot
      (hu0 = hv0 = hasPod ? fill : 0.97), (cu = cv = 0);
      (HU = hu0 * f.lu), (HV = hv0 * f.lv), (R = Math.min(HU, HV));
    }
    const top = H;
    const crown = (rg, t, k = PART.dark) => add(rg, t, t + 1.2 + r() * 2.5, k);
    // supertall helpers: shapes in metres round the tower's centre, smooth tapers in thin slices,
    // piers standing proud of a face, open rings and a mast in three pieces
    // details that would poke past the lot edge are pulled back onto it
    // the supertall designs are drawn on a square of side 2R; on a long or deep lot they stretch to fill it
    const stretchable = new Set(["crowntaper", "prism", "pinnacles", "bandedround", "fincrown", "ledges", "pinstripe", "cluster", "softsteps", "gridframe", "stonecore", "offsetpair", "skygardens", "bevel", "stonepiers", "nudgestack", "glasslantern", "wrapcorner", "cornersteps"]).has(form);
    const SX = stretchable ? Math.min(2.4, HU / R) : 1, SY = stretchable ? Math.min(2.4, HV / R) : 1;
    const toLot = (pts) => ringOf(f, pts.map(([x, y]) => [clamp(cu + (x * SX) / f.lu, -0.995, 0.995), clamp(cv + (y * SY) / f.lv, -0.995, 0.995)]));
    const SP = (pts, b, t, k) => add(toLot(pts), b, t, k);
    const rot = (pts, a) => { const c = Math.cos(a), s = Math.sin(a); return pts.map(([x, y]) => [x * c - y * s, x * s + y * c]); };
    const shift = (pts, dx, dy) => pts.map(([x, y]) => [x + dx, y + dy]);
    const scale = (pts, k) => pts.map(([x, y]) => [x * k, y * k]);
    const smoothN = Math.max(24, Math.min(56, Math.round((top - pod) / 10)));
    const sliced = (n, b0, t0, shapeAt, k = PART.glass) => { for (let i = 0; i < n; i++) SP(shapeAt((i + 0.5) / n), b0 + ((t0 - b0) * i) / n, b0 + ((t0 - b0) * (i + 1)) / n, k); };
    const post = (x, y, w, b, t, k) => SP(shift(rectM(w, w), x, y), b, t, k);
    const ring2 = (outer, inner, b, t, k) => add(toLot(outer), b, t, k, [toLot(inner).reverse()]);
    const cross = (w, k) => [[-w + k, -w], [w - k, -w], [w - k, -w + k], [w, -w + k], [w, w - k], [w - k, w - k], [w - k, w], [-w + k, w], [-w + k, w - k], [-w, w - k], [-w, -w + k], [-w + k, -w + k]];
    const perim = (pts, m) => {
      const segs = []; let tot = 0;
      for (let i = 0; i < pts.length; i++) { const a = pts[i], b = pts[(i + 1) % pts.length], d = Math.hypot(b[0] - a[0], b[1] - a[1]); segs.push([a, b, d]); tot += d; }
      const out = [];
      for (let j = 0; j < m; j++) { let s = (j / m) * tot; for (const [a, b, d] of segs) { if (s <= d) { out.push([a[0] + ((b[0] - a[0]) * s) / d, a[1] + ((b[1] - a[1]) * s) / d]); break; } s -= d; } }
      return out;
    };
    const ribs = (hx, hy, b, t, n, w, d, k, faces = 4, span = 0.9) => {
      for (let i = 0; i < n; i++) {
        const x = hx * span * (-1 + (2 * (i + 0.5)) / n), y = hy * span * (-1 + (2 * (i + 0.5)) / n);
        SP(shift(rectM(w / 2, d / 2), x, -hy - d / 2 + 0.3), b, t, k);
        if (faces > 1) SP(shift(rectM(w / 2, d / 2), x, hy + d / 2 - 0.3), b, t, k);
        if (faces > 2) { SP(shift(rectM(d / 2, w / 2), -hx - d / 2 + 0.3, y), b, t, k); SP(shift(rectM(d / 2, w / 2), hx + d / 2 - 0.3, y), b, t, k); }
      }
    };
    const spire = (b, h, rM) => {
      let z = b;
      [0.45, 0.33, 0.22].forEach((q, i) => {
        const rr = Math.max(0.5, rM * (1 - i * 0.32));
        SP(ngonM(rr, 8), z, z + h * q, PART.spire);
        if (i < 2) SP(ngonM(rr * 1.6, 8), z + h * q - 1.2, z + h * q, PART.white);
        z += h * q;
      });
    };
    if (form === "glassbox") {
      add(boxAt(f, cu, cv, hu0, hv0), pod, top, PART.glass);
      if (r() < 0.6) crown(boxAt(f, cu, cv, hu0 * 0.97, hv0 * 0.97), top);
    } else if (form === "crowntaper") {
      // a rounded square easing in a little as it rises, light bands, and a crown of fins round the roof
      // edge, taller at the corners, round a glass lantern
      const W = R * 0.95, s1 = top * 0.9, wAt = (tt) => W * (1 - 0.18 * tt), shp = (tt) => { const w = wAt(tt); return stadiumM(w, w, w * 0.25, 3); };
      sliced(smoothN, pod, s1, shp);
      for (let i = 1; i < 8; i++) { const tt = i / 8, z = pod + (s1 - pod) * tt; SP(scale(shp(tt), 1.012), z - 0.6, z + 0.6, PART.white); }
      const wc = wAt(1);
      ring2(shp(1), stadiumM(wc * 0.9, wc * 0.9, wc * 0.2, 3), s1, s1 + 2, PART.white);
      SP(stadiumM(wc * 0.62, wc * 0.62, wc * 0.15, 3), s1, s1 + (top - s1) * 0.7, PART.glass);
      for (const [x, y] of perim(shp(1), 32)) {
        const c = Math.abs(x * y) / (wc * wc); // 1 at the corners, 0 mid-face
        post(x * 0.97, y * 0.97, 0.7, s1, s1 + (top - s1) * (0.45 + 0.55 * Math.min(1, c * 1.6)), PART.white);
      }
    } else if (form === "prism") {
      // a square with its corners cut, a white rib up each cut corner, small setbacks with dark ledges
      // near the top and a broad glass lantern
      const W = R * 0.95, c = W * 0.22, s1 = top * 0.84, s2 = top * 0.91;
      const oct = (w) => [[w - c, -w], [w, -w + c], [w, w - c], [w - c, w], [-w + c, w], [-w, w - c], [-w, -w + c], [-w + c, -w]];
      SP(oct(W), pod, s1, PART.glass);
      for (const [sx, sy] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) post(sx * (W - c / 2 + 0.3), sy * (W - c / 2 + 0.3), 1.6, pod, s1 + 6, PART.white);
      SP(oct(W * 1.01), s1 - 1.5, s1, PART.dark);
      SP(oct(W * 0.92), s1, s2, PART.glass);
      SP(oct(W * 0.93), s2 - 1.5, s2, PART.dark);
      SP(oct(W * 0.8), s2, top - 2, PART.glass);
      SP(oct(W * 0.82), top - 2, top, PART.white);
    } else if (form === "pinnacles") {
      // a square shaft with two setbacks; stepped pinnacles stand on the corners at each setback and a
      // ring of them round the roof
      const W = R * 0.95, cuts = [[0.55, 1], [0.8, 0.86], [0.94, 0.74]], k = anyOf([PART.glass, PART.dark, PART.glass]);
      const pin = (x, y, b, h, w) => [1, 0.6, 0.3].forEach((sc, j) => post(x, y, w * sc, b + (h * j) / 3, b + (h * (j + 1)) / 3, j === 2 ? PART.top : k));
      let b = pod;
      cuts.forEach(([c, s], i) => {
        const t2 = pod + (top - pod) * c, w = W * s;
        SP(rectM(w, w), b, t2, k);
        if (i < 2) { const nw = W * cuts[i + 1][1]; for (const [sx, sy] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) pin(sx * (w - 3.5), sy * (w - 3.5), t2, top * 0.07, 3.5); }
        b = t2;
      });
      const wt = W * 0.74;
      SP(rectM(wt, wt), b, top, k);
      for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) { const t = -0.85 + (1.7 * j) / 3; const pts = [[t * wt, -wt * 0.9], [wt * 0.9, t * wt], [-t * wt, wt * 0.9], [-wt * 0.9, -t * wt]]; pin(pts[i][0], pts[i][1], top, top * (j === 0 || j === 3 ? 0.05 : 0.035), 3); }
    } else if (form === "splitslab") {
      // two slabs side by side with a dark slot between, one a little taller, each with a fin screen
      // running past its roof
      const hx = Math.min(HU * 0.95, R * 2.4), hy = Math.min(HV * 0.92, R * 0.85), g = 1.6, hi = r() < 0.5 ? 1 : -1;
      SP([[-g, -hy * 0.85], [g, -hy * 0.85], [g, hy * 0.85], [-g, hy * 0.85]], pod, top * 0.9, PART.dark);
      for (const sx of [-1, 1]) {
        const t2 = sx === hi ? top : top * 0.92, x0 = sx * g, x1 = sx * hx;
        SP([[Math.min(x0, x1), -hy], [Math.max(x0, x1), -hy], [Math.max(x0, x1), hy], [Math.min(x0, x1), hy]], pod, t2, PART.glass);
        for (let i = 0; i < 7; i++) { const x = x0 + (x1 - x0) * ((i + 0.5) / 7); post(x, -hy - 0.5, 0.5, pod, t2 + 8, PART.white); post(x, hy + 0.5, 0.5, pod, t2 + 8, PART.white); }
        SP([[Math.min(x0, x1), -hy - 1], [Math.max(x0, x1), -hy - 1], [Math.max(x0, x1), -hy], [Math.min(x0, x1), -hy]], t2 + 6.5, t2 + 8, PART.white);
        SP([[Math.min(x0, x1), hy], [Math.max(x0, x1), hy], [Math.max(x0, x1), hy + 1], [Math.min(x0, x1), hy + 1]], t2 + 6.5, t2 + 8, PART.white);
      }
    } else if (form === "bandedround") {
      // a rounded tower that keeps its full width, a light band every few floors, and an open frame of
      // slim posts round the top floors
      const W = R * 0.95, D = W * (0.8 + r() * 0.2), s1 = top * 0.9, shp = stadiumM(W, D, D * 0.55, 5), n = 14;
      SP(shp, pod, s1, PART.glass);
      for (let i = 1; i < n; i++) { const z = pod + ((s1 - pod) * i) / n; SP(scale(shp, 1.006), z - 0.5, z + 0.5, PART.white); }
      SP(scale(shp, 0.8), s1, top - 3, PART.glass);
      for (const [x, y] of perim(shp, 30)) post(x * 0.98, y * 0.98, 0.5, s1, top, PART.white);
      ring2(shp, scale(shp, 0.9), top - 1.5, top, PART.white);
    } else if (form === "fincrown") {
      // notched corners all the way up; the crown is a row of fins on every face, highest mid-face,
      // round a dark lantern
      const W = R * 0.95, nk = W * 0.14, s1 = top * 0.88;
      SP(cross(W, nk), pod, s1, PART.glass);
      SP(cross(W * 1.01, nk), s1 - 1.5, s1, PART.white);
      SP(rectM(W * 0.6, W * 0.6), s1, s1 + (top - s1) * 0.6, PART.dark);
      for (let q = 0; q < 4; q++) for (let i = 0; i < 7; i++) {
        const s = -1 + (2 * (i + 0.5)) / 7, x = s * (W - nk) * 0.95, h = 0.5 + 0.5 * (1 - Math.abs(s));
        SP(rot(shift(rectM(0.7, 1.4), x, -W + 1.4), (q * Math.PI) / 2), s1, s1 + (top - s1) * h, PART.white);
      }
    } else if (form === "ledges") {
      // four tiers stepping in a little each time, white ribs up every tier, a light ledge at each setback
      // and short posts at the corners of the roof
      const W = R * 0.95, cuts = [[0.4, 1], [0.66, 0.9], [0.86, 0.81], [1, 0.73]];
      let b = pod;
      cuts.forEach(([c, s], i) => {
        const t2 = pod + (top - pod) * c, w = W * s;
        SP(rectM(w, w), b, t2, PART.glass);
        ribs(w, w, b, t2, 6, 0.8, 1.2, PART.white, 4, 0.8);
        if (i < 3) SP(rectM(w * 1.01, w * 1.01), t2 - 1.2, t2, PART.white);
        b = t2;
      });
      const wt = W * 0.73;
      SP(rectM(wt, wt), top, top + 2, PART.white);
      for (const [sx, sy] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) post(sx * wt * 0.92, sy * wt * 0.92, 1.5, top, top + 10, PART.white);
    } else if (form === "pinstripe") {
      // a plain box behind close-set fins on every face; near the top one face leans back gently
      const W = R * 0.94, s1 = top * 0.88, n = 8, dir = r() < 0.5 ? 1 : -1;
      SP(rectM(W, W), pod, s1, PART.glass);
      ribs(W, W, pod, s1, 14, 0.6, 1.2, PART.white, 4, 0.94);
      for (let i = 0; i < n; i++) {
        const e = W - 2 * W * 0.35 * ((i + 1) / n);
        SP(dir > 0 ? [[-W, -W], [W, -W], [W, e], [-W, e]] : [[-W, -e], [W, -e], [W, W], [-W, W]], s1 + ((top - s1) * i) / n, s1 + ((top - s1) * (i + 1)) / n, i === n - 1 ? PART.white : PART.glass);
      }
    } else if (form === "cluster") {
      // four square towers bundled together, ending at different heights, each with a light cap
      const W = R * 0.95, g = 0.8, q = W / 2 - g / 2, hs = [1, 0.96, 0.9, 0.83].sort(() => r() - 0.5);
      SP(rectM(g * 2, g * 2), pod, top * 0.8, PART.dark);
      [[1, 1], [1, -1], [-1, 1], [-1, -1]].forEach(([sx, sy], i) => {
        const x = sx * (g / 2 + q), y = sy * (g / 2 + q), t2 = top * hs[i];
        SP(shift(rectM(q, q), x, y), pod, t2 - 2, PART.glass);
        SP(shift(rectM(q * 1.01, q * 1.01), x, y), t2 - 2, t2, PART.white);
        ribs(q, q, pod, t2 - 2, 4, 0.6, 1, PART.white, 1, 0.8);
      });
    } else if (form === "softsteps") {
      // a rounded square with three setbacks that each ease in over a few floors instead of a ledge,
      // and a wide glass crown with a light rim
      const W = R * 0.95, wAt = (z) => { const tt = (z - pod) / (top - pod); let s = 1; for (const [c, d] of [[0.42, 0.1], [0.68, 0.08], [0.86, 0.08]]) s -= d * Math.min(1, Math.max(0, (tt - c) / 0.04)); return W * s; };
      const n = Math.max(smoothN, 48), s1 = top * 0.95;
      for (let i = 0; i < n; i++) { const b = pod + ((s1 - pod) * i) / n, t2 = pod + ((s1 - pod) * (i + 1)) / n, w = wAt((b + t2) / 2); SP(stadiumM(w, w, w * 0.3, 3), b, t2, PART.glass); }
      const wt = wAt(s1);
      ring2(stadiumM(wt, wt, wt * 0.3, 3), stadiumM(wt * 0.9, wt * 0.9, wt * 0.25, 3), s1, top, PART.white);
      SP(stadiumM(wt * 0.7, wt * 0.7, wt * 0.2, 3), s1, top - 2, PART.glass);
    } else if (form === "gridframe") {
      // a glass box behind a white structural grid; the grid carries on past the roof as an open frame
      const W = R * 0.95, s1 = top * 0.94, nb = Math.max(8, Math.round((s1 - pod) / 28)), nc = 5;
      SP(rectM(W * 0.97, W * 0.97), pod, s1, PART.glass);
      for (let i = 0; i <= nc; i++) { const x = -W + (2 * W * i) / nc; for (const [a, b] of [[x, -W], [x, W], [-W, x], [W, x]]) post(a, b, 0.8, pod, top, PART.white); }
      for (let j = 1; j <= nb; j++) { const z = pod + ((s1 - pod) * j) / nb; ring2(rectM(W + 0.4, W + 0.4), rectM(W - 0.8, W - 0.8), z - 1, z, PART.white); }
      ring2(rectM(W + 0.4, W + 0.4), rectM(W - 0.8, W - 0.8), top - 1.5, top, PART.white);
    } else if (form === "stonecore") {
      // a stone core rising out of glass wings on all four sides, with dark slots up each face of the core
      const W = R * 0.95, c = W * 0.7, s1 = top * 0.86;
      SP(rectM(W * 0.93, W * 0.93), pod, top * 0.6, PART.glass);
      SP(rectM(W, c * 0.86), pod, s1, PART.glass);
      SP(rectM(c * 0.86, W), pod, s1, PART.glass);
      SP(rectM(W * 1.005, c * 0.87), s1 - 1.2, s1, PART.white);
      SP(rectM(c * 0.87, W * 1.005), s1 - 1.2, s1, PART.white);
      SP(rectM(c, c), pod, top - 2, PART.stone);
      for (let q = 0; q < 4; q++) for (const x of [-0.45, 0, 0.45]) SP(rot(shift(rectM(c * 0.06, 0.5), x * c, -c - 0.3), (q * Math.PI) / 2), s1, top - 4, PART.dark);
      SP(rectM(c * 1.01, c * 1.01), top - 2, top, PART.white);
    } else if (form === "offsetpair") {
      // two square towers set corner to corner and overlapping, one a little taller, light caps and mullions
      const W = R * 0.95, a = W * 0.64, o = W - a, q0 = Math.floor(r() * 4);
      [[1, 1, 1], [-1, -1, 0.92]].forEach(([sx, sy, h]) => {
        const t2 = top * h, sh = (pts) => rot(shift(pts, sx * o, sy * o), (q0 * Math.PI) / 2);
        SP(sh(rectM(a, a)), pod, t2 - 1.5, PART.glass);
        SP(sh(rectM(a * 1.01, a * 1.01)), t2 - 1.5, t2, PART.white);
        for (let i = 0; i < 6; i++) { const s = -0.85 + (1.7 * i) / 5; SP(sh(shift(rectM(0.35, 0.5), s * a, sy * (a + 0.3))), pod, t2 - 1.5, PART.white); SP(sh(shift(rectM(0.5, 0.35), sx * (a + 0.3), s * a)), pod, t2 - 1.5, PART.white); }
      });
    } else if (form === "skygardens") {
      // a glass box opened up by three double-height sky gardens, each with planting round a dark core,
      // and a green roof behind a glass parapet
      const W = R * 0.95, gh = Math.max(8, top * 0.022);
      let b = pod;
      for (const g of [0.3, 0.55, 0.78, 1]) {
        const t2 = g === 1 ? top : pod + (top - pod) * g;
        SP(rectM(W, W), b, t2, PART.glass);
        if (g < 1) {
          SP(rectM(W * 1.01, W * 1.01), t2 - 1, t2, PART.white);
          SP(rectM(W * 0.55, W * 0.55), t2, t2 + gh, PART.dark);
          ring2(rectM(W * 0.97, W * 0.97), rectM(W * 0.8, W * 0.8), t2, t2 + 1.2, PART.green);
          for (const s of [-0.93, 0, 0.93]) for (const u of [-0.93, 0.93]) { post(s * W, u * W, 1, t2, t2 + gh, PART.white); post(u * W, s * W, 1, t2, t2 + gh, PART.white); }
          b = t2 + gh;
        }
      }
      SP(rectM(W * 0.92, W * 0.92), top, top + 1, PART.green);
      ring2(rectM(W, W), rectM(W * 0.97, W * 0.97), top, top + 3, PART.white);
    } else if (form === "bevel") {
      // a ribbed square shaft whose top floors bevel in on all four sides to a broad flat roof
      const W = R * 0.95, s1 = top * 0.86;
      SP(rectM(W, W), pod, s1, PART.glass);
      ribs(W, W, pod, s1, 8, 0.5, 1, PART.white, 4, 0.9);
      SP(rectM(W * 1.01, W * 1.01), s1 - 1.2, s1, PART.white);
      sliced(12, s1, top - 2, (tt) => rectM(W * (1 - 0.24 * tt), W * (1 - 0.24 * tt)));
      SP(rectM(W * 0.76, W * 0.76), top - 2, top, PART.white);
    } else if (form === "stonepiers") {
      // stone piers up every face over dark glass, two gentle setbacks with stone ledges, a stone parapet
      const W = R * 0.95;
      let b = pod;
      [[0.55, 1], [0.8, 0.92], [1, 0.84]].forEach(([c, s], i) => {
        const t2 = pod + (top - pod) * c, w = W * s;
        SP(rectM(w * 0.97, w * 0.97), b, t2, PART.dark);
        ribs(w, w, b, t2, 7, 2.2, 1.6, PART.stone, 4, 0.88);
        if (i < 2) SP(rectM(w * 1.02, w * 1.02), t2 - 2, t2, PART.stone);
        b = t2;
      });
      const wt = W * 0.84;
      ring2(rectM(wt * 1.02, wt * 1.02), rectM(wt * 0.9, wt * 0.9), top, top + 4, PART.stone);
    } else if (form === "nudgestack") {
      // five stacked glass blocks, each nudged a little off the one below, with a dark recessed floor between
      const W = R * 0.9, n = 5, d = R * 0.05, s0 = r() < 0.5 ? 1 : -1;
      for (let i = 0; i < n; i++) {
        const b0 = pod + ((top - pod) * i) / n, t2 = pod + ((top - pod) * (i + 1)) / n, x = (i % 2 ? d : -d) * s0;
        if (i) SP(rectM(W * 0.9, W * 0.9), b0, b0 + 2.5, PART.dark);
        SP(shift(rectM(W, W), x, 0), b0 + (i ? 2.5 : 0), t2 - 1, PART.glass);
        SP(shift(rectM(W * 1.005, W * 1.005), x, 0), t2 - 1, t2, PART.white);
      }
    } else if (form === "glasslantern") {
      // a stone shaft with tall dark window slots, finished by a full-width glass lantern in a white frame
      const W = R * 0.95, s1 = top * 0.8;
      SP(rectM(W, W), pod, s1, PART.stone);
      ribs(W, W, pod + 6, s1 - 4, 10, 1.6, 0.6, PART.dark, 4, 0.9);
      SP(rectM(W * 1.01, W * 1.01), s1 - 2, s1, PART.white);
      SP(rectM(W * 0.96, W * 0.96), s1, top - 2, PART.glass);
      for (let i = 0; i <= 8; i++) { const x = -W + (2 * W * i) / 8; for (const [a, b] of [[x, -W], [x, W], [-W, x], [W, x]]) post(a * 0.99, b * 0.99, 0.5, s1, top, PART.white); }
      ring2(rectM(W, W), rectM(W * 0.9, W * 0.9), top - 2, top, PART.white);
    } else if (form === "wrapcorner") {
      // a glass tower with a solid white screen wrapped round one corner, running a few metres past the roof
      const W = R * 0.95, q = Math.floor(r() * 4), t = 0.7, L = W * 1.1;
      SP(rectM(W * 0.98, W * 0.98), pod, top - 1, PART.glass);
      SP(rectM(W, W), top - 1, top, PART.white);
      SP(rot(shift(rectM(L / 2, t), W - L / 2 + t, -W - t), (q * Math.PI) / 2), pod, top + 6, PART.white);
      SP(rot(shift(rectM(t, L / 2), W + t, -W + L / 2 - t), (q * Math.PI) / 2), pod, top + 6, PART.white);
      for (let j = 1; j < 10; j++) { const z = pod + ((top - pod) * j) / 10; ring2(rectM(W + 0.3, W + 0.3), rectM(W - 0.5, W - 0.5), z - 0.6, z, PART.white); }
    } else if (form === "cornersteps") {
      // one corner steps down in three terraces with planting; the rest of the tower runs full height
      const W = R * 0.95, q = Math.floor(r() * 4), R4 = (pts) => rot(pts, (q * Math.PI) / 2), h = W * 0.42;
      SP(R4([[-W, -W], [W, -W], [W, W - 2 * h], [W - 2 * h, W - 2 * h], [W - 2 * h, W], [-W, W]]), pod, top, PART.glass);
      SP(R4(shift(rectM(h, h), W - h, W - h)), pod, top * 0.58, PART.glass);
      SP(R4([[W - 2 * h, W - 2 * h], [W, W - 2 * h], [W, W - h], [W - h, W - h], [W - h, W], [W - 2 * h, W]]), top * 0.58, top * 0.76, PART.glass);
      SP(R4(shift(rectM(h / 2, h / 2), W - 1.5 * h, W - 1.5 * h)), top * 0.76, top * 0.9, PART.glass);
      for (const [x, y, z] of [[W - 0.5 * h, W - 0.5 * h, top * 0.58], [W - 0.5 * h, W - 1.5 * h, top * 0.76], [W - 1.5 * h, W - 0.5 * h, top * 0.76], [W - 1.5 * h, W - 1.5 * h, top * 0.9]]) SP(R4(shift(rectM(h * 0.4, h * 0.4), x, y)), z, z + 1, PART.green);
      SP(R4([[-W, -W], [W, -W], [W, W - 2 * h], [W - 2 * h, W - 2 * h], [W - 2 * h, W], [-W, W]]), top, top + 1.5, PART.white);
    } else if (form === "slab") {
      const hu = Math.min(0.95, hu0 * 1.5), hv = hv0 * 0.55;
      shaft(boxAt(f, 0, cv, hu, hv), pod, top, body);
      roofBox(0, cv, top, 0.12);
    } else if (form === "point") {
      shaft(boxAt(f, cu, cv, hu0 * 0.8, hv0 * 0.8), pod, top, body);
      roofBox(cu, cv, top, 0.18);
    } else if (form === "deco") {
      const set1 = top * (0.65 + r() * 0.15), s = 0.72;
      shaft(boxAt(f, cu, cv, hu0, hv0), pod, set1, body);
      const set2 = set1 + (top - set1) * 0.55;
      add(boxAt(f, cu, cv, hu0 * s, hv0 * s), set1, set2, PART.top);
      add(boxAt(f, cu, cv, hu0 * s * 0.7, hv0 * s * 0.7), set2, top, PART.top);
      if (top > 160 && r() < 0.6) add(boxAt(f, cu, cv, 0.05, 0.05), top, top + 15 + r() * 25, PART.spire);
    } else if (form === "taper") {
      const n = 3 + Math.floor(r() * 3);
      let b = pod;
      for (let i = 0; i < n; i++) {
        const s = 1 - (i / n) * 0.55, t = pod + (top - pod) * ((i + 1) / n);
        add(boxAt(f, cu, cv, hu0 * s, hv0 * s), b, t, i === n - 1 ? PART.top : body);
        b = t;
      }
    } else if (form === "round") {
      add(polyM(f, cu, cv, ngonM(R * 0.97, 20)), pod, top, r() < 0.5 ? PART.glass : body);
      add(polyM(f, cu, cv, ngonM(R * 0.68, 14)), top, top + 3, PART.top);
    } else if (form === "chamfer") {
      add(chamferAt(f, cu, cv, hu0, hv0, sizeM * 0.35), pod, top * 0.92, body);
      add(chamferAt(f, cu, cv, hu0 * 0.8, hv0 * 0.8, sizeM * 0.28), top * 0.92, top, PART.top);
    } else if (form === "twin" || form === "skybridge") {
      const hu = Math.min(0.42, hu0 * 0.75), hv = hv0 * 0.8;
      const t2 = top * (0.75 + r() * 0.2);
      const k = form === "skybridge" ? PART.glass : body;
      shaft(boxAt(f, -0.5, cv, hu, hv), pod, top, k);
      shaft(boxAt(f, 0.5, cv, hu, hv), pod, t2, k);
      if (form === "skybridge") {
        // one or two bridges between the towers, the top one often a sky lounge
        const nb = top > 180 && r() < 0.5 ? 2 : 1;
        for (let i = 0; i < nb; i++) {
          const bh = pod + (t2 - pod) * (nb === 2 ? [0.45, 0.85][i] : 0.65 + r() * 0.25);
          add(subRect(f, -0.5 + hu * 0.9, 0.5 - hu * 0.9, cv - hv * 0.55, cv + hv * 0.55), bh, bh + 7 + r() * 5, PART.dark);
        }
      } else roofBox(-0.5, cv, top, 0.1);
    } else if (form === "offset") {
      const n = 3 + Math.floor(r() * 2);
      let b = pod;
      for (let i = 0; i < n; i++) {
        const t = pod + (top - pod) * ((i + 1) / n);
        const du = (r() - 0.5) * (1 - hu0) * 1.4, dv = (r() - 0.5) * (1 - hv0) * 1.4;
        add(boxAt(f, clamp(cu + du, -1 + hu0 * 0.85, 1 - hu0 * 0.85), clamp(cv + dv, -1 + hv0 * 0.85, 1 - hv0 * 0.85), hu0 * 0.85, hv0 * 0.85), b, t, i % 2 ? PART.glass : body);
        b = t;
      }
    } else if (form === "ell") {
      add(boxAt(f, cu - hu0 * 0.35, cv, hu0 * 0.65, hv0), pod, top, body);
      add(boxAt(f, cu + hu0 * 0.4, cv - hv0 * 0.4, hu0 * 0.6, hv0 * 0.6), pod, top * (0.55 + r() * 0.25), PART.glass);
    } else if (form === "twist") {
      // each floor plate turned a little more than the one below
      const n = clamp(Math.round((top - pod) / 6), 12, 40);
      const turn = (Math.PI / 2) * (0.4 + r() * 0.6) * (r() < 0.5 ? -1 : 1);
      const a0 = r() * Math.PI;
      const shape = r() < 0.5 ? rectM(R * 0.7, R * 0.7) : stadiumM(R * 0.74, R * 0.52, R * 0.3);
      for (let i = 0; i < n; i++) {
        const s = 1 - (i / n) * (r() < 0.5 ? 0 : 0.15);
        add(polyM(f, cu, cv, shape.map(([x, y]) => [x * s, y * s]), a0 + (turn * i) / n), pod + ((top - pod) * i) / n, pod + ((top - pod) * (i + 1)) / n, PART.glass);
      }
    } else if (form === "jenga") {
      // stacked boxes of a few floors each, every one shifted and resized
      const n = clamp(Math.round((top - pod) / (12 + r() * 8)), 4, 30);
      let b = pod;
      for (let i = 0; i < n; i++) {
        const t = pod + ((top - pod) * (i + 1)) / n;
        const s = 0.78 + r() * 0.22 - (i / n) * 0.15;
        const hu = hu0 * s, hv = hv0 * s;
        const du = clamp(cu + (r() - 0.5) * (hu0 - hu) * 2.2, -1 + hu, 1 - hu), dv = clamp(cv + (r() - 0.5) * (hv0 - hv) * 2.2, -1 + hv, 1 - hv);
        add(boxAt(f, du, dv, hu, hv), b, t, r() < 0.3 ? PART.white : PART.glass);
        b = t;
      }
    } else if (form === "skygarden") {
      // glass tower with open planted floors part way up
      const voids = top > 200 ? [0.36, 0.7] : [0.5 + r() * 0.15];
      let b = pod;
      for (const fr of voids) {
        const vb = pod + (top - pod) * fr, vt = vb + 7 + r() * 4;
        add(boxAt(f, cu, cv, hu0, hv0), b, vb, PART.glass);
        greenRoof(boxAt(f, cu, cv, hu0 * 0.98, hv0 * 0.98), vb);
        add(boxAt(f, cu, cv, hu0 * 0.6, hv0 * 0.6), vb, vt, PART.core);
        for (const a of [-0.92, 0, 0.92]) for (const b2 of [-0.92, 0.92]) add(boxAt(f, cu + hu0 * a, cv + hv0 * b2, hu0 * 0.04, hv0 * 0.04), vb, vt, PART.white);
        b = vt;
      }
      add(boxAt(f, cu, cv, hu0, hv0), b, top, PART.glass);
      if (r() < 0.6) greenRoof(boxAt(f, cu, cv, hu0 * 0.85, hv0 * 0.85), top);
    } else if (form === "wedge") {
      // a triangle in plan whose top slopes down in steps
      const sx = r() < 0.5 ? 1 : -1, sy = r() < 0.5 ? 1 : -1;
      const A = [-HU * sx, -HV * sy], B = [HU * sx, -HV * sy], C = [-HU * sx, HV * sy];
      const s1 = top * (0.65 + r() * 0.15);
      add(polyM(f, cu, cv, [A, B, C]), pod, s1, body === PART.wood ? PART.glass : body);
      const n = 5;
      for (let i = 0; i < n; i++) {
        const s = 1 - ((i + 1) / n) * 0.7;
        const sc = (p) => [A[0] + (p[0] - A[0]) * s, A[1] + (p[1] - A[1]) * s];
        add(polyM(f, cu, cv, [A, sc(B), sc(C)]), s1 + ((top - s1) * i) / n, s1 + ((top - s1) * (i + 1)) / n, PART.glass);
      }
    } else if (form === "ytower") {
      // three wings round a core, each stepping back at a different height, like the supertalls
      const L = R * 0.95, w = R * 0.24, a0 = r() * Math.PI;
      const wing = [[0, -w], [L, -w], [L, w], [0, w]];
      const order = [0, 1, 2].sort(() => r() - 0.5);
      order.forEach((k, j) => {
        const t1 = top * (0.5 + 0.12 * j), t2 = top * (0.62 + 0.13 * j);
        add(polyM(f, cu, cv, wing, a0 + (k * Math.PI * 2) / 3), pod, t1, PART.glass);
        add(polyM(f, cu, cv, wing.map(([x, y]) => [x * 0.6, y]), a0 + (k * Math.PI * 2) / 3), t1, t2, PART.glass);
      });
      add(polyM(f, cu, cv, ngonM(w * 1.3, 6, a0)), pod, top, PART.glass);
      add(polyM(f, cu, cv, ngonM(w * 0.8, 6, a0)), top, top + 6, PART.top);
      if (top > 250) add(polyM(f, cu, cv, ngonM(Math.max(1.2, w * 0.25), 6, a0)), top + 6, top + 6 + top * 0.12, PART.spire);
    } else if (form === "cross") {
      const k2 = r() < 0.5 ? PART.glass : body;
      add(polyM(f, cu, cv, rectM(HU * 0.95, R * 0.38)), pod, top, PART.glass);
      add(polyM(f, cu, cv, rectM(R * 0.38, HV * 0.95)), pod, top * (0.85 + r() * 0.15), k2);
    } else if (form === "bullet") {
      // round tower that curves in at the top
      const rad = R * 0.92, n = 18, s1 = top * (0.62 + r() * 0.1);
      add(polyM(f, cu, cv, ngonM(rad, 24)), pod, s1, PART.glass);
      const steps = 7;
      for (let i = 0; i < steps; i++) {
        const t = (i + 1) / steps;
        const rr = rad * Math.max(0.15, Math.sqrt(1 - t * t * 0.92));
        add(polyM(f, cu, cv, ngonM(rr, n)), s1 + ((top - s1) * i) / steps, s1 + ((top - s1) * (i + 1)) / steps, PART.glass);
      }
    } else if (form === "blade") {
      // thin slab with a crown that steps down along its length
      const hu = Math.min(0.96, hu0 * 1.4), hv = hv0 * (0.38 + r() * 0.12), bc = clamp(cu * 0.3, hu - 1, 1 - hu);
      const s1 = top * (0.82 + r() * 0.05);
      add(boxAt(f, bc, cv, hu, hv), pod, s1, r() < 0.5 ? PART.glass : body);
      const n = 4, dir = r() < 0.5 ? 1 : -1;
      for (let i = 0; i < n; i++) {
        const u0 = -hu + (2 * hu * i) / n, u1 = -hu + (2 * hu * (i + 1)) / n;
        const t = s1 + (top - s1) * (dir > 0 ? (i + 1) / n : (n - i) / n);
        add(subRect(f, bc + u0, bc + u1, cv - hv, cv + hv), s1, t, PART.glass);
      }
    } else if (form === "cantilever") {
      // narrow lower shaft with a wider block that overhangs it near the top
      const tc = top * (0.5 + r() * 0.15);
      const side = r() < 0.5 ? -1 : 1;
      const lu = hu0 * 0.6;
      add(boxAt(f, cu - side * (hu0 - lu), cv, lu, hv0 * 0.85), pod, tc, body);
      add(boxAt(f, cu, cv, hu0, hv0), tc, top, PART.glass);
      add(boxAt(f, cu, cv, hu0, hv0), tc - 1.5, tc, PART.dark);
    } else if (form === "notched") {
      // slender tower with notched corners and a dark mechanical crown
      const n = R * 0.2, X = HU * 0.95, Y = HV * 0.95;
      const pts = [[-X + n, -Y], [X - n, -Y], [X - n, -Y + n], [X, -Y + n], [X, Y - n], [X - n, Y - n], [X - n, Y], [-X + n, Y], [-X + n, Y - n], [-X, Y - n], [-X, -Y + n], [-X + n, -Y + n]];
      const gaps = top > 220 ? [0.33, 0.66] : [];
      let b = pod;
      for (const g of gaps) {
        const gb = pod + (top - pod) * g;
        add(polyM(f, cu, cv, pts), b, gb, body);
        add(polyM(f, cu, cv, pts.map(([x, y]) => [x * 0.8, y * 0.8])), gb, gb + 5, PART.dark);
        b = gb + 5;
      }
      add(polyM(f, cu, cv, pts), b, top * 0.95, body);
      add(polyM(f, cu, cv, pts.map(([x, y]) => [x * 0.97, y * 0.97])), top * 0.95, top, PART.dark);
    } else if (form === "slot") {
      // two halves split by a narrow vertical slot, joined at the crown
      const g = Math.min(hu0 * 0.15, 2 / f.lu);
      const ta = top * (0.9 + r() * 0.1), tb = top * (0.82 + r() * 0.1);
      add(subRect(f, cu - hu0, cu - g, cv - hv0, cv + hv0), pod, ta, PART.glass);
      add(subRect(f, cu + g, cu + hu0, cv - hv0, cv + hv0), pod, tb, r() < 0.5 ? PART.glass : body);
      add(boxAt(f, cu, cv, hu0, hv0), Math.min(ta, tb) - 6, Math.min(ta, tb) - 2, PART.dark);
    } else if (form === "hex") {
      const sides = r() < 0.5 ? 6 : 8, a0 = r() * Math.PI;
      add(polyM(f, cu, cv, ngonM(R * 0.98, sides, a0)), pod, top, PART.glass);
      add(polyM(f, cu, cv, ngonM(R * 0.7, sides, a0)), top, top + 3 + r() * 3, PART.top);
    } else if (form === "terraced") {
      // steps back on one face every few floors, each terrace planted
      const n = 4 + Math.floor(r() * 4);
      const side = r() < 0.5 ? -1 : 1;
      for (let i = 0; i < n; i++) {
        const b = pod + ((top - pod) * i) / n, t = pod + ((top - pod) * (i + 1)) / n;
        const cut = ((i / n) * hv0 * 1.1);
        const v0 = side > 0 ? cv - hv0 + cut : cv - hv0, v1 = side > 0 ? cv + hv0 : cv + hv0 - cut;
        add(subRect(f, cu - hu0, cu + hu0, v0, v1), b, t, i % 2 ? PART.white : body);
        const nc = (((i + 1) / n) * hv0 * 1.1);
        if (i < n - 1) greenRoof(side > 0 ? subRect(f, cu - hu0, cu + hu0, cv - hv0 + cut, cv - hv0 + nc) : subRect(f, cu - hu0, cu + hu0, cv + hv0 - nc, cv + hv0 - cut), t);
      }
    } else if (form === "cluster") {
      // a "vertical village": a grid of towers of different heights fused together
      const nu = 3, nv = 2 + (r() < 0.5 ? 1 : 0);
      const tall = Math.floor(r() * nu * nv);
      for (let i = 0; i < nu; i++)
        for (let j = 0; j < nv; j++) {
          const u0 = cu - hu0 + (2 * hu0 * i) / nu, u1 = cu - hu0 + (2 * hu0 * (i + 1)) / nu;
          const v0 = cv - hv0 + (2 * hv0 * j) / nv, v1 = cv - hv0 + (2 * hv0 * (j + 1)) / nv;
          const t = i * nv + j === tall ? top : top * (0.4 + r() * 0.5);
          add(subRect(f, u0, u1, v0, v1), pod, t, (i + j) % 2 ? PART.glass : anyOf([PART.white, PART.dark, body]));
        }
    } else if (form === "sawtooth") {
      // glass box whose crown rises in a series of steps
      const s1 = top * 0.88;
      add(boxAt(f, cu, cv, hu0, hv0), pod, s1, PART.glass);
      const n = 3 + Math.floor(r() * 3), alongU = r() < 0.5;
      for (let i = 0; i < n; i++) {
        const t = s1 + ((top - s1) * (i + 1)) / n;
        const a = -1 + (2 * i) / n, b = -1 + (2 * (i + 1)) / n;
        add(alongU ? subRect(f, cu + a * hu0, cu + b * hu0, cv - hv0, cv + hv0) : subRect(f, cu - hu0, cu + hu0, cv + a * hv0, cv + b * hv0), s1, t, PART.glass);
      }
    } else if (form === "stepped") {
      // a box with one or two shallow setbacks near the top
      const s1 = top * (0.76 + r() * 0.1), s2 = s1 + (top - s1) * 0.5, k = r() < 0.6 ? PART.glass : body;
      add(boxAt(f, cu, cv, hu0, hv0), pod, s1, k);
      add(boxAt(f, cu, cv, hu0 * 0.86, hv0 * 0.86), s1, s2, k);
      add(boxAt(f, cu, cv, hu0 * 0.72, hv0 * 0.72), s2, top, k);
    } else if (form === "crownbox") {
      // a box topped by screened plant floors, now and then a mast
      const k = anyOf([PART.glass, PART.glass, body, PART.dark]);
      add(boxAt(f, cu, cv, hu0, hv0), pod, top * 0.94, k);
      add(boxAt(f, cu, cv, hu0 * 0.96, hv0 * 0.96), top * 0.94, top, PART.dark);
      if (top > 150 && r() < 0.25) add(boxAt(f, cu, cv, Math.max(0.02, 1.2 / f.lu), Math.max(0.02, 1.2 / f.lv)), top, top * 1.08, PART.spire);
    } else if (form === "banded") {
      // glass floors with light spandrel bands, the common condo look
      const rg = boxAt(f, cu, cv, hu0, hv0), kb = r() < 0.6 ? PART.white : PART.stone;
      const step = Math.max(3.5 * (1 + Math.floor(r() * 2)), (top - pod) / 18);
      let b = pod;
      while (top - b > step) {
        add(rg, b, b + step - 1, PART.glass);
        add(rg, b + step - 1, b + step, kb);
        b += step;
      }
      add(rg, b, top, PART.glass);
    } else if (form === "finned") {
      // Vancouver-style point tower: glass set back behind light corner piers and a thin roof
      const cw = hu0 * 0.12, cd = hv0 * 0.12;
      add(boxAt(f, cu, cv, hu0 * 0.93, hv0 * 0.93), pod, top - 0.8, PART.glass);
      for (const [su, sv] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) add(boxAt(f, cu + su * (hu0 - cw), cv + sv * (hv0 - cd), cw, cd), pod, top - 0.8, PART.white);
      add(boxAt(f, cu, cv, hu0, hv0), top - 0.8, top, PART.white);
    } else if (form === "twotone") {
      // a box in two materials, one part a little lower
      const a = cu - hu0 + 2 * hu0 * (0.35 + r() * 0.25);
      add(subRect(f, cu - hu0, a, cv - hv0, cv + hv0), pod, top, PART.glass);
      add(subRect(f, a, cu + hu0, cv - hv0, cv + hv0), pod, top * (0.9 + r() * 0.1), anyOf([PART.white, PART.dark, PART.stone, body]));
    } else if (form === "annex") {
      // a box with a lower block beside it
      const side = r() < 0.5 ? -1 : 1, mw = hu0 * 0.68;
      add(boxAt(f, cu - side * (hu0 - mw), cv, mw, hv0), pod, top, r() < 0.6 ? PART.glass : body);
      add(subRect(f, side > 0 ? cu + hu0 - 2 * (hu0 - mw) : cu - hu0, side > 0 ? cu + hu0 : cu - hu0 + 2 * (hu0 - mw), cv - hv0 * 0.9, cv + hv0 * 0.9), pod, Math.max(pod + 8, top * (0.2 + r() * 0.2)), anyOf([PART.white, PART.dark, body]));
    } else if (form === "frame") {
      // glass box inside a light frame with a rooftop ring
      const cw = hu0 * 0.07, cd = hv0 * 0.07;
      add(boxAt(f, cu, cv, hu0 * 0.95, hv0 * 0.95), pod, top - 3, PART.glass);
      for (const [su, sv] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) add(boxAt(f, cu + su * (hu0 - cw), cv + sv * (hv0 - cd), cw, cd), pod, top, PART.white);
      add(boxAt(f, cu, cv, hu0, hv0), top - 3, top, PART.white, [boxAt(f, cu, cv, hu0 * 0.86, hv0 * 0.86).reverse()]);
    } else if (["pyramidtop", "hiptop", "chiseltop", "lanterntop", "notchtop", "decolantern", "flutecrown", "spikecrown"].includes(form)) {
      // ordinary boxes for most of the way up; the interest is all in the top
      const kb = form === "decolantern" || form === "flutecrown" ? anyOf([PART.stone, PART.stone, PART.white, PART.dark]) : r() < 0.6 ? PART.glass : body;
      const B = (a, b = a) => boxAt(f, cu, cv, hu0 * a, hv0 * b);
      const L = (a0, a1, b0, b1) => subRect(f, cu + a0 * hu0, cu + a1 * hu0, cv + b0 * hv0, cv + b1 * hv0);
      const slice = (i, n, s1) => [s1 + ((top - s1) * i) / n, s1 + ((top - s1) * (i + 1)) / n];
      if (form === "pyramidtop" || form === "hiptop" || form === "chiseltop") {
        const s1 = top * (0.74 + r() * 0.1), n = 7, alongU = r() < 0.5, dir = r() < 0.5 ? 1 : -1;
        add(B(1), pod, s1, kb);
        for (let i = 0; i < n; i++) {
          const s = 1 - ((i + 1) / n) * 0.78, [b, t] = slice(i, n, s1);
          const rg = form === "pyramidtop" ? B(s) : form === "hiptop" ? (alongU ? B(1, s) : B(s, 1)) : dir > 0 ? L(-1, 1, -1, 1 - 1.75 * ((i + 1) / n)) : L(-1, 1, -1 + 1.75 * ((i + 1) / n), 1);
          add(rg, b, t, i >= n - 2 ? PART.top : kb);
        }
      } else if (form === "lanterntop") {
        // a dark band, then a glass lantern under a thin cap
        const s1 = top * (0.82 + r() * 0.06), ls = 0.55 + r() * 0.2;
        add(B(1), pod, s1, kb);
        add(B(0.98), s1, s1 + 2.5, PART.dark);
        add(B(ls), s1 + 2.5, top - 2.5, PART.glass);
        add(B(ls + 0.06), top - 2.5, top, PART.white);
      } else if (form === "notchtop") {
        // corners cut deeper and deeper over the top floors
        const s1 = top * (0.78 + r() * 0.06), n = 3, X = HU, Y = HV;
        add(B(1), pod, s1, kb);
        for (let i = 0; i < n; i++) {
          const nn = R * (0.18 + 0.16 * i), [b, t] = slice(i, n, s1);
          const sc = 1 - i * 0.08;
          const pts = [[-X + nn, -Y], [X - nn, -Y], [X - nn, -Y + nn], [X, -Y + nn], [X, Y - nn], [X - nn, Y - nn], [X - nn, Y], [-X + nn, Y], [-X + nn, Y - nn], [-X, Y - nn], [-X, -Y + nn], [-X + nn, -Y + nn]].map(([x, y]) => [x * sc, y * sc]);
          add(polyM(f, cu, cv, pts), b, t, i === n - 1 ? PART.top : kb);
        }
      } else if (form === "decolantern") {
        // a stone shaft, a setback, then a narrow lantern with a pointed tip
        const s1 = top * (0.66 + r() * 0.08), s2 = top * 0.86, s3 = top * 0.95;
        add(B(1), pod, s1, kb);
        add(B(0.72), s1, s2, kb);
        add(B(0.46), s2, s3, PART.top);
        add(B(0.22), s3, top, PART.accent);
      } else if (form === "flutecrown") {
        // a stone box whose crown is a ring of fins of different heights
        const s1 = top * (0.84 + r() * 0.04), m = 4 + Math.floor(r() * 3);
        add(B(1), pod, s1, kb);
        add(B(0.84), s1, top * 0.97, kb);
        const fu = 1 / m;
        for (let i = 0; i < m; i++) {
          const mid = 1 - Math.abs((i + 0.5) / m - 0.5) * 2; // tallest in the middle of each face
          const t = s1 + (top - s1) * (0.45 + 0.55 * mid);
          const a0 = -1 + 2 * i * fu, a1 = a0 + 2 * fu * 0.8;
          add(L(a0, a1, -1, -0.86), s1, t, kb);
          add(L(a0, a1, 0.86, 1), s1, t, kb);
          add(L(-1, -0.86, a0, a1), s1, t, kb);
          add(L(0.86, 1, a0, a1), s1, t, kb);
        }
      } else {
        // pinnacles round the roof edge stepping to points, the tallest in the middle
        const s1 = top * (0.82 + r() * 0.04), kk = anyOf([PART.glass, PART.dark, PART.glass]);
        add(B(1), pod, s1, kk);
        const pu = Math.min(0.14, 4.5 / f.lu), pv = Math.min(0.14, 4.5 / f.lv);
        const spots = [];
        const per = 2 + Math.floor(r() * 3);
        for (const sv of [-1, 1]) for (let i = 0; i <= per; i++) spots.push([-1 + pu + (2 - 2 * pu) * (i / per), sv * (1 - pv), i === 0 || i === per ? 1 : 0.55]);
        for (const su of [-1, 1]) for (let i = 1; i < per; i++) spots.push([su * (1 - pu), -1 + pv + (2 - 2 * pv) * (i / per), 0.55]);
        const pin = (a, b, hgt, w) => {
          const st = [1, 0.6, 0.3];
          st.forEach((sc, j) => add(boxAt(f, cu + a * hu0, cv + b * hv0, pu * w * sc, pv * w * sc), s1 + hgt * (j / 3), s1 + hgt * ((j + 1) / 3), j === 2 ? PART.top : kk));
        };
        for (const [a, b, wt] of spots) pin(a, b, (top - s1) * wt, 1);
        pin(0, 0, (top - s1) * 1.35, 2.2);
      }
    } else if (form === "flarebase") {
      // wide at the street, narrowing over the lower floors, then a plain box
      const s1 = pod + (top - pod) * (0.35 + r() * 0.1), n = 7, k = r() < 0.6 ? PART.glass : body;
      for (let i = 0; i < n; i++) {
        const s = 1 - (i / (n - 1)) * 0.3;
        add(boxAt(f, cu, cv, hu0 * s, hv0 * s), pod + ((s1 - pod) * i) / n, pod + ((s1 - pod) * (i + 1)) / n, k);
      }
      add(boxAt(f, cu, cv, hu0 * 0.7, hv0 * 0.7), s1, top, PART.glass);
    } else if (form === "kinked") {
      // stacked segments, each turned and shifted a little
      const n = 5 + Math.floor(r() * 3), amax = Math.min(0.12, (0.15 * Math.min(HU, HV)) / Math.max(HU, HV));
      for (let i = 0; i < n; i++) {
        const a = (i % 2 ? 1 : -1) * amax * (0.4 + r() * 0.6);
        add(polyM(f, cu, cv, rectM(HU * 0.84, HV * 0.84), a), pod + ((top - pod) * i) / n, pod + ((top - pod) * (i + 1)) / n, i % 2 ? PART.glass : anyOf([PART.white, PART.glass, body]));
      }
    } else if (form === "twistmid") {
      // a plain box that twists through its middle floors and straightens again
      const a = 0.35, b = 0.75, n = 10, amp = Math.min(0.16, (0.18 * Math.min(HU, HV)) / Math.max(HU, HV)) * (r() < 0.5 ? 1 : -1);
      const rect = rectM(HU * 0.8, HV * 0.8);
      add(polyM(f, cu, cv, rect), pod, pod + (top - pod) * a, PART.glass);
      for (let i = 0; i < n; i++) {
        const t = (i + 0.5) / n;
        add(polyM(f, cu, cv, rect, amp * Math.sin(Math.PI * t)), pod + (top - pod) * (a + ((b - a) * i) / n), pod + (top - pod) * (a + ((b - a) * (i + 1)) / n), PART.glass);
      }
      add(polyM(f, cu, cv, rect), pod + (top - pod) * b, top, PART.glass);
    } else if (["domeround", "domelantern", "drumdome", "eggtop", "vault", "softdome", "twindome"].includes(form)) {
      // domed tops: a plain shaft that rounds over at the top
      const dome = (cu2, cv2, shape, s1, t, k, n = 7, low = 0.92) => {
        for (let i = 0; i < n; i++) {
          const q = (i + 1) / n, sc = Math.max(0.12, Math.sqrt(1 - q * q * low));
          add(polyM(f, cu2, cv2, shape.map(([x, y]) => [x * sc, y * sc])), s1 + ((t - s1) * i) / n, s1 + ((t - s1) * (i + 1)) / n, k);
        }
      };
      const k = r() < 0.7 ? PART.glass : body;
      if (form === "domeround") {
        // a cylinder under a low dome
        const c = ngonM(R * 0.96, 24), s1 = top * (0.86 + r() * 0.04);
        add(polyM(f, cu, cv, c), pod, s1, k);
        dome(cu, cv, c, s1, top, PART.top, 5, 0.85);
      } else if (form === "domelantern") {
        // dome with a small lantern and spike on top
        const c = r() < 0.5 ? ngonM(R * 0.96, 24) : stadiumM(HU * 0.95, HV * 0.95, R * 0.7, 5), s1 = top * 0.8, d = top * 0.93;
        add(polyM(f, cu, cv, c), pod, s1, k);
        dome(cu, cv, c, s1, d, PART.top, 6, 0.8);
        add(polyM(f, cu, cv, ngonM(R * 0.16, 10)), d, top * 0.97, PART.glass);
        add(polyM(f, cu, cv, ngonM(Math.max(0.8, R * 0.05), 6)), top * 0.97, top * 1.04, PART.spire);
      } else if (form === "drumdome") {
        // a box, then a round drum, then the dome
        const s1 = top * (0.6 + r() * 0.08), s2 = top * 0.82, c = ngonM(R * 0.78, 24);
        add(boxAt(f, cu, cv, hu0, hv0), pod, s1, r() < 0.5 ? PART.stone : k);
        add(polyM(f, cu, cv, c), s1, s2, PART.glass);
        dome(cu, cv, c, s2, top, PART.top, 6);
      } else if (form === "eggtop") {
        // an oval that starts rounding off low down, like an egg
        const c = stadiumM(HU * 0.95, HV * 0.95, R * 0.9, 6), s1 = top * (0.5 + r() * 0.1);
        add(polyM(f, cu, cv, c), pod, s1, PART.glass);
        dome(cu, cv, c, s1, top, PART.glass, 10, 0.94);
      } else if (form === "vault") {
        // a box with a barrel-vaulted roof running one way
        const s1 = top * (0.88 + r() * 0.04), n = 6, alongU = r() < 0.5;
        add(boxAt(f, cu, cv, hu0, hv0), pod, s1, k);
        for (let i = 0; i < n; i++) {
          const q = (i + 1) / n, sc = Math.max(0.12, Math.sqrt(1 - q * q * 0.95));
          add(alongU ? boxAt(f, cu, cv, hu0, hv0 * sc) : boxAt(f, cu, cv, hu0 * sc, hv0), s1 + ((top - s1) * i) / n, s1 + ((top - s1) * (i + 1)) / n, i >= n - 2 ? PART.top : k);
        }
      } else if (form === "softdome") {
        // a rounded-corner box that domes over
        const c = stadiumM(HU * 0.97, HV * 0.97, R * (0.3 + r() * 0.25), 4), s1 = top * (0.8 + r() * 0.06);
        add(polyM(f, cu, cv, c), pod, s1, k);
        dome(cu, cv, c, s1, top, PART.glass, 7);
      } else {
        // two domed cylinders side by side, one taller
        const rr = Math.min(HV * 0.95, hu0 * f.lu * 0.42), c = ngonM(rr, 20), t2 = top * (0.75 + r() * 0.15);
        const offU = (hu0 * f.lu - rr) / f.lu;
        add(polyM(f, cu - offU, cv, c), pod, top * 0.82, PART.glass);
        dome(cu - offU, cv, c, top * 0.82, top, PART.glass, 6);
        add(polyM(f, cu + offU, cv, c), pod, t2 * 0.82, PART.glass);
        dome(cu + offU, cv, c, t2 * 0.82, t2, PART.glass, 6);
      }
    } else if (form === "ovaldome") {
      // an oval tower that rounds over into a dome
      const shape = stadiumM(HU * 0.95, HV * 0.95, R * 0.6, 5), s1 = top * (0.7 + r() * 0.08), n = 7;
      add(polyM(f, cu, cv, shape), pod, s1, PART.glass);
      for (let i = 0; i < n; i++) {
        const t = (i + 1) / n, sc = Math.max(0.15, Math.sqrt(1 - t * t * 0.92));
        add(polyM(f, cu, cv, shape.map(([x, y]) => [x * sc, y * sc])), s1 + ((top - s1) * i) / n, s1 + ((top - s1) * (i + 1)) / n, PART.glass);
      }
    } else if (form === "recess") {
      // a box with a deep vertical recess down one face
      const k = r() < 0.6 ? PART.glass : body, w = hu0 * (0.12 + r() * 0.1), at = cu + (r() - 0.5) * hu0;
      add(subRect(f, cu - hu0, at - w, cv - hv0, cv + hv0), pod, top, k);
      add(subRect(f, at + w, cu + hu0, cv - hv0, cv + hv0), pod, top * (0.94 + r() * 0.06), k);
      add(subRect(f, at - w, at + w, cv - hv0 * 0.5, cv + hv0), pod, top * 0.97, PART.dark);
    } else if (form === "shiftstack") {
      // two to four big boxes, each sliding the same way as they stack
      const n = 2 + Math.floor(r() * 3), su = r() < 0.5 ? -1 : 1, sv = (r() - 0.5) * 0.6;
      const hu = hu0 * (0.72 + r() * 0.1), hv = hv0 * 0.85, alt = anyOf([PART.white, PART.dark, body]);
      let b = pod;
      for (let i = 0; i < n; i++) {
        const t = pod + ((top - pod) * (i + 1)) / n, x = (2 * i) / (n - 1) - 1;
        add(boxAt(f, cu + su * (hu0 - hu) * x, cv + sv * (hv0 - hv) * x, hu, hv), b, t, i % 2 ? alt : PART.glass);
        b = t;
      }
    } else if (form === "pinwheel") {
      // four blocks turning round a core, each its own height
      const L = (a0, a1, b0, b1) => subRect(f, cu + a0 * hu0, cu + a1 * hu0, cv + b0 * hv0, cv + b1 * hv0);
      const hs = [1, 0.9, 0.82, 0.95].sort(() => r() - 0.5);
      [[-1, 0.2, -1, -0.1], [0.1, 1, -1, 0.2], [-0.2, 1, 0.1, 1], [-1, -0.1, -0.2, 1]].forEach((q, i) => add(L(...q), pod, top * hs[i], i % 2 ? PART.glass : body));
      add(L(-0.3, 0.3, -0.3, 0.3), pod, top * 0.8, PART.dark);
    } else if (form === "stagger") {
      // two overlapping bars, one pushed forward and lower
      const L = (a0, a1, b0, b1) => subRect(f, cu + a0 * hu0, cu + a1 * hu0, cv + b0 * hv0, cv + b1 * hv0);
      add(L(-1, 0.1, -1, 0.6), pod, top, PART.glass);
      add(L(-0.1, 1, -0.6, 1), pod, top * (0.72 + r() * 0.18), anyOf([PART.white, PART.dark, body, PART.glass]));
    } else if (form === "towerblock" || form === "plinthslab") {
      // a slim box rising from a wide mid-rise block (or, plinthslab, a long slab on a big base)
      const bt = pod + Math.max(12, top * (0.15 + r() * 0.15));
      add(boxAt(f, cu, cv, hu0, hv0), pod, bt, anyOf([PART.white, PART.stone, body]));
      if (form === "plinthslab") add(boxAt(f, cu, cv + (r() - 0.5) * hv0 * 0.5, hu0 * 0.92, hv0 * 0.4), bt, top, PART.glass);
      else add(boxAt(f, cu + (r() - 0.5) * hu0 * 0.6, cv + (r() - 0.5) * hv0 * 0.4, hu0 * 0.6, hv0 * 0.7), bt, top, PART.glass);
      if (r() < 0.5) greenRoof(boxAt(f, cu, cv, hu0 * 0.96, hv0 * 0.96), bt);
    } else if (form === "crossslab") {
      // a long slab with a second slab across it on top
      const t1 = top * (0.5 + r() * 0.1);
      add(subRect(f, cu - hu0, cu + hu0, cv - hv0 * 0.45, cv + hv0 * 0.45), pod, t1, body);
      add(subRect(f, cu - hu0 * 0.45, cu + hu0 * 0.45, cv - hv0, cv + hv0), pod, top, PART.glass);
    } else if (form === "bundle3" || form === "bundle4") {
      // bundled boxes of different heights
      const cells = form === "bundle3" ? [[-1, -1 / 3, -1, 1], [-1 / 3, 1 / 3, -1, 1], [1 / 3, 1, -1, 1]] : [[-1, 0, -1, 0], [0, 1, -1, 0], [-1, 0, 0, 1], [0, 1, 0, 1]];
      const hs = (form === "bundle3" ? [1, 0.84, 0.68] : [1, 0.86, 0.72, 0.58]).sort(() => r() - 0.5);
      cells.forEach((q, i) => add(subRect(f, cu + q[0] * hu0, cu + q[1] * hu0, cv + q[2] * hv0, cv + q[3] * hv0), pod, top * hs[i], i % 2 ? PART.glass : body));
    } else if (form === "midbreak") {
      // a box broken by recessed plant floors
      const k = r() < 0.6 ? PART.glass : body, breaks = top > 180 ? [0.34, 0.67] : [0.5];
      let b = pod;
      for (const fr of breaks) {
        const bb = pod + (top - pod) * fr;
        add(boxAt(f, cu, cv, hu0, hv0), b, bb, k);
        add(boxAt(f, cu, cv, hu0 * 0.9, hv0 * 0.9), bb, bb + 4.5, PART.dark);
        b = bb + 4.5;
      }
      add(boxAt(f, cu, cv, hu0, hv0), b, top, k);
    } else if (form === "carved") {
      // a box with corners cut away as it nears the top
      const L = (a0, a1, b0, b1) => subRect(f, cu + a0 * hu0, cu + a1 * hu0, cv + b0 * hv0, cv + b1 * hv0);
      const s1 = top * (0.72 + r() * 0.1), s2 = s1 + (top - s1) * 0.5, k = r() < 0.6 ? PART.glass : body;
      add(L(-1, 1, -1, 1), pod, s1, k);
      add(L(-1, 0.4, -1, 1), s1, s2, k);
      add(L(0.4, 1, -1, 0.3), s1, s2, k);
      add(L(-1, 0.4, -1, 0.4), s2, top, k);
    } else if (form === "penthouse") {
      // a box with a smaller box set flush to one corner on top
      const s1 = top * (0.88 + r() * 0.05), k = r() < 0.6 ? PART.glass : body;
      add(boxAt(f, cu, cv, hu0, hv0), pod, s1, k);
      const su = r() < 0.5 ? -1 : 1, sv = r() < 0.5 ? -1 : 1, pu = hu0 * (0.45 + r() * 0.2), pv = hv0 * (0.5 + r() * 0.2);
      add(boxAt(f, cu + su * (hu0 - pu), cv + sv * (hv0 - pv), pu, pv), s1, top, anyOf([PART.dark, PART.white, PART.glass]));
      if (r() < 0.5) greenRoof(boxAt(f, cu - su * (hu0 - pu) * 0.5, cv, hu0 * 0.4, hv0 * 0.8), s1);
    } else if (form === "flushstep") {
      // setbacks only at the back, so the street face rises sheer
      const sv = r() < 0.5 ? -1 : 1, k = r() < 0.6 ? PART.glass : body;
      const L = (b0, b1) => subRect(f, cu - hu0, cu + hu0, cv + Math.min(sv * b0, sv * b1) * hv0, cv + Math.max(sv * b0, sv * b1) * hv0);
      const s1 = top * (0.55 + r() * 0.1), s2 = s1 + (top - s1) * (0.5 + r() * 0.2);
      add(L(-1, 1), pod, s1, k);
      add(L(-1, 0.4), s1, s2, k);
      add(L(-1, -0.2), s2, top, k);
    } else if (form === "widebox") {
      // a big-floorplate office box filling the lot, with a dark crown
      const k = anyOf([PART.glass, PART.glass, PART.dark, body, PART.stone]);
      add(boxAt(f, cu, cv, hu0, hv0), pod, top * 0.96, k);
      add(boxAt(f, cu, cv, hu0 * 0.97, hv0 * 0.97), top * 0.96, top, PART.dark);
    } else if (form === "megaslab") {
      // a long full-width slab whose ends step down
      const hv = hv0 * (0.5 + r() * 0.25), k = r() < 0.6 ? PART.glass : body;
      add(subRect(f, cu - hu0 * 0.6, cu + hu0 * 0.6, cv - hv, cv + hv), pod, top, k);
      add(subRect(f, cu - hu0, cu - hu0 * 0.6, cv - hv, cv + hv), pod, top * (0.75 + r() * 0.15), k);
      add(subRect(f, cu + hu0 * 0.6, cu + hu0, cv - hv, cv + hv), pod, top * (0.6 + r() * 0.2), k);
    } else if (form === "atrium") {
      // a wide block round a glass-roofed atrium
      const outer = boxAt(f, cu, cv, hu0, hv0), inner = boxAt(f, cu, cv, hu0 * 0.45, hv0 * 0.45);
      add(outer, pod, top, anyOf([PART.glass, body, PART.white]), [inner.slice().reverse()]);
      add(inner, pod, top * 0.25, PART.glass);
    } else if (form === "widepair") {
      // two broad boxes side by side, one taller, joined low down
      const g = Math.min(0.1, 4 / f.lu);
      add(subRect(f, cu - hu0, cu - g, cv - hv0, cv + hv0), pod, top, PART.glass);
      add(subRect(f, cu + g, cu + hu0, cv - hv0 * 0.85, cv + hv0 * 0.85), pod, top * (0.7 + r() * 0.2), anyOf([PART.white, PART.dark, body]));
      add(boxAt(f, cu, cv, hu0, hv0 * 0.6), pod, pod + Math.max(10, top * 0.12), PART.dark);
    } else if (form === "hourglass") {
      // narrows to a waist halfway up, then widens again
      const n = 9;
      for (let i = 0; i < n; i++) {
        const t = (i + 0.5) / n, s = 0.7 + 0.3 * Math.abs(2 * t - 1);
        add(boxAt(f, cu, cv, hu0 * s, hv0 * s), pod + ((top - pod) * i) / n, pod + ((top - pod) * (i + 1)) / n, PART.glass);
      }
    } else if (form === "arch") {
      // two legs joined by a block across the top
      const t1 = top * (0.72 + r() * 0.1);
      add(subRect(f, cu - hu0, cu - hu0 * 0.3, cv - hv0, cv + hv0), pod, t1, PART.glass);
      add(subRect(f, cu + hu0 * 0.3, cu + hu0, cv - hv0, cv + hv0), pod, t1, PART.glass);
      add(boxAt(f, cu, cv, hu0, hv0), t1, top, PART.dark);
    } else if (form === "shard") {
      // facets that lean in as it rises to a sharp top
      const sides = 5 + Math.floor(r() * 3), a0 = r() * Math.PI, n = 9;
      let dx = 0, dy = 0;
      for (let i = 0; i < n; i++) {
        const s = 1 - (i / n) * 0.85;
        dx = clamp(dx + (r() - 0.5) * R * 0.08, -R * (1 - s) * 0.5, R * (1 - s) * 0.5);
        dy = clamp(dy + (r() - 0.5) * R * 0.08, -R * (1 - s) * 0.5, R * (1 - s) * 0.5);
        add(polyM(f, cu, cv, ngonM(R * 0.95 * s, sides, a0).map(([x, y]) => [x + dx, y + dy])), pod + ((top - pod) * i) / n, pod + ((top - pod) * (i + 1)) / n, PART.glass);
      }
    } else if (form === "diamond") {
      // a square turned 45 degrees to the street, stepping in at the top
      const shape = rectM(R * 0.69, R * 0.69), a = Math.PI / 4;
      const s1 = top * 0.85;
      add(polyM(f, cu, cv, shape, a), pod, s1, r() < 0.6 ? PART.glass : body);
      add(polyM(f, cu, cv, shape.map(([x, y]) => [x * 0.8, y * 0.8]), a), s1, s1 + (top - s1) * 0.6, PART.glass);
      add(polyM(f, cu, cv, shape.map(([x, y]) => [x * 0.55, y * 0.55]), a), s1 + (top - s1) * 0.6, top, PART.top);
    } else if (form === "stackround") {
      // drums of alternating width
      const n = 3 + Math.floor(r() * 3);
      for (let i = 0; i < n; i++) add(polyM(f, cu, cv, ngonM(R * (i % 2 ? 0.78 : 0.96), 20)), pod + ((top - pod) * i) / n, pod + ((top - pod) * (i + 1)) / n, i % 2 ? PART.dark : PART.glass);
    } else if (form === "splay") {
      // narrow at the base, widening floor by floor
      const n = 8;
      for (let i = 0; i < n; i++) {
        const s = 0.7 + (0.3 * i) / (n - 1);
        add(boxAt(f, cu, cv, hu0 * s, hv0 * s), pod + ((top - pod) * i) / n, pod + ((top - pod) * (i + 1)) / n, PART.glass);
      }
    } else {
      // rounded-rectangle tower that slims as it rises, with an open crown
      const n = 4;
      let b = pod;
      const crownAt = top * 0.93;
      for (let i = 0; i < n; i++) {
        const s = 1 - (i / n) * 0.18, t = pod + ((crownAt - pod) * (i + 1)) / n;
        add(polyM(f, cu, cv, stadiumM(HU * s, HV * s, R * 0.45)), b, t, PART.glass);
        b = t;
      }
      const s = 1 - 0.18 * ((n - 1) / n);
      const outer = polyM(f, cu, cv, stadiumM(HU * s, HV * s, R * 0.45));
      const hole = polyM(f, cu, cv, stadiumM(HU * s * 0.85, HV * s * 0.85, R * 0.38)).reverse();
      add(outer, crownAt, top, PART.top, [hole]);
    }
    parts.form = form;
    return parts;
  }
  // A tower under construction: the finished floors in concrete, plus a tower crane.
  function constructionMassing(ring, H, cur, lm, ov) {
    const out = [];
    for (const p of towerMassing(ring, H, 0, lm, ov)) {
      if (p.base >= cur - 0.3 || p.k === PART.spire || p.k === PART.roof || p.k === PART.green) continue;
      out.push({ ring: p.ring, holes: p.holes, base: p.base, top: Math.min(p.top, cur), k: PART.core });
    }
    if (H < 20) return out;
    const f = ringFrame(ring);
    const r0 = (hashRing(ring) % 1000) / 1000;
    const mastTop = Math.min(H, cur) + 12;
    const mu = 0.55 - r0 * 0.3, mv = -0.5 + r0 * 0.4;
    out.push({ ring: boxAt(f, mu, mv, 1.2 / f.lu, 1.2 / f.lv), base: 0, top: mastTop, k: PART.crane });
    const jib = 40 / f.lu, w = 0.6 / f.lv;
    out.push({ ring: r0 < 0.5 ? subRect(f, mu - jib * 0.3, mu + jib, mv - w, mv + w) : subRect(f, mu - 0.6 / f.lu, mu + 0.6 / f.lu, mv - (40 / f.lv) * 0.3, mv + 40 / f.lv), base: mastTop - 1.6, top: mastTop, k: PART.jib });
    return out;
  }
  const BUILDING_STYLES = {
    blend: { label: "Normal", colors: ["#2a4670", "#33547f", "#4a6d99", "#3c6091", "#26405f", "#8fb3e0", "#7f8a99", "#f2b705", "#f2b705", "#3b6ba6", "#4a5c7e", "#22395c", "#2f5a4f", "#5a5466", "#6d8cba", "#1d3150"] },
    highlight: { label: "Highlight", colors: ["#7c6bc4", "#9b8ae0", "#c4b8f5", "#a996eb", "#6d5fb0", "#e4dcff", "#a8a29e", "#f2b705", "#f2b705", "#b5a6f2", "#8c80b8", "#6a5aa8", "#86c49a", "#c9a27e", "#f4f0ff", "#574a9e"] },
  };
  BUILDING_STYLES.palette = { label: "Match Map", colors: null }; // shades of the map palette's building colour
  const CLASSIC_ROAD = "#3d6aa6";
  const hexOk = (c) => (typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c.trim()) ? c.trim() : null);
  // f < 0 darkens toward black, f > 0 lightens toward white
  function shade(hex, f) {
    const n = parseInt(hex.slice(1), 16);
    const ch = [n >> 16, (n >> 8) & 255, n & 255].map((v) => Math.round(f < 0 ? v * (1 + f) : v + (255 - v) * f));
    return "#" + ch.map((v) => clamp(v, 0, 255).toString(16).padStart(2, "0")).join("");
  }
  const PALETTE_STEPS = [-0.3, -0.18, 0, -0.1, -0.4, 0.4, 0.12, 0.6, 0.6, -0.05, 0.08, -0.5, -0.22, 0.04, 0.25, -0.55];
  function buildingColors() {
    const st = BUILDING_STYLES[state.settings.buildingStyle] || BUILDING_STYLES.blend;
    if (st.colors) return st.colors;
    const base = hexOk(mapColors().buildings) || BUILDING_STYLES.blend.colors[2];
    return PALETTE_STEPS.map((f) => shade(base, f));
  }
  function buildingColorExpr() {
    const colors = buildingColors();
    const expr = ["match", ["get", "k"]];
    colors.forEach((c, i) => expr.push(i, c));
    expr.push(colors[1]);
    return expr;
  }
  function roadColorNow() {
    const s = state.settings;
    if (s.roadStyle === "custom") return hexOk(s.roadColor) || CLASSIC_ROAD;
    if (s.roadStyle === "classic") return CLASSIC_ROAD;
    const c = mapColors();
    return hexOk(c.roads) || hexOk(c.road) || hexOk(c.street) || CLASSIC_ROAD;
  }
  // Repaint the mod's buildings and streets when a colour setting or the game's palette changes.
  let colorKey = "";
  function applyColors(force) {
    const map = getMap();
    if (!map) return;
    const key = buildingColors().join() + "|" + roadColorNow() + "|" + landColor();
    if (!force && key === colorKey) return;
    colorKey = key;
    safe(() => map.getLayer(LYR.buildings) && map.setPaintProperty(LYR.buildings, "fill-extrusion-color", buildingColorExpr()), null);
    safe(() => map.getLayer(LYR.closed) && map.setPaintProperty(LYR.closed, "line-color", closedColor()), null);
    for (const id of [LYR.streets, LYR.streetsOver]) safe(() => map.getLayer(id) && map.setPaintProperty(id, "line-color", roadColorNow()), null);
  }
  // Streets you draw and protected areas belong to the city (L.userStreets, L.protected: {pts, t}),
  // drawn anywhere, before or after a zone exists. Each zone uses the ones that touch it.
  let cityVer = 0; // bumped whenever either list changes
  const touchCache = new Map();
  function lineTouches(l, poly) {
    const pb = ringBox(poly);
    const lb = ringBox(l);
    if (lb[2] < pb[0] || pb[2] < lb[0] || lb[3] < pb[1] || pb[3] < lb[1]) return false;
    for (let i = 1; i < l.length; i++) {
      const a = l[i - 1], b = l[i];
      const n = Math.max(1, Math.ceil(distM(a, b) / 10));
      for (let k = 0; k <= n; k++) if (pointInPolygon([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n], poly)) return true;
    }
    return l.length === 1 && pointInPolygon(l[0], poly);
  }
  function cityList(name) {
    const L = state.ledger;
    return (L && L[name]) || [];
  }
  function touching(z, name) {
    const key = z.id + ":" + name;
    const hit = touchCache.get(key);
    const sig = cityVer + ":" + z.polygon.length + ":" + z.polygon[0][0];
    if (hit && hit.sig === sig) return hit.list;
    const list = cityList(name)
      .map((x) => x.pts)
      .filter((pts) => (name === "protected" ? ringsOverlap(pts, z.polygon) : lineTouches(pts, z.polygon)));
    touchCache.set(key, { sig, list });
    return list;
  }
  const zoneUserStreets = (z) => touching(z, "userStreets");
  const zoneProtected = (z) => touching(z, "protected");
  function cityChanged() {
    cityVer++;
    touchCache.clear();
    weightCache.clear();
  }
  // saves made before 1.0 kept these on each zone: move them to the city once
  function migrateCityLists(L) {
    L.userStreets = L.userStreets || [];
    L.protected = L.protected || [];
    const seen = new Set(L.userStreets.concat(L.protected).map((x) => JSON.stringify(x.pts)));
    for (const z of Object.values(L.zones)) {
      for (const [field, name] of [["userStreets", "userStreets"], ["protected", "protected"]]) {
        for (const pts of z[field] || []) {
          const k = JSON.stringify(pts);
          if (pts && pts.length >= (name === "protected" ? 3 : 2) && !seen.has(k)) {
            seen.add(k);
            L[name].push({ pts, t: z.createdT || 0 });
          }
        }
        delete z[field];
      }
    }
    cityChanged();
  }

  // Protected areas (parks, historic blocks): kept as they are. No new lots or
  // generated streets go there, the zone adds no bubbles there and its growth skips bubbles inside.
  function inProtected(z, q) {
    for (const a of zoneProtected(z)) if (pointInPolygon(q, a)) return true;
    return false;
  }
  function lotTouchesProtected(z, ring) {
    const P = zoneProtected(z);
    if (!P.length) return false;
    const rb = ringBox(ring);
    return P.some((a) => ringsOverlap(ring, a, rb, ringBox(a)));
  }
  function clipLines(z, lines) {
    // drop the pieces of each line that run through a protected area (checked every ~10 m)
    return zoneProtected(z).length ? cutLines(lines, (q) => inProtected(z, q)) : lines;
  }
  function cutLines(lines, off) {
    const out = [];
    for (const l of lines || []) {
      const pts = [l[0]];
      for (let i = 1; i < l.length; i++) {
        const a = l[i - 1], b = l[i];
        const n = Math.max(1, Math.ceil(distM(a, b) / 10));
        for (let k = 1; k <= n; k++) pts.push(k === n ? b : [a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]);
      }
      let run = [];
      for (const q of pts) {
        if (off(q)) {
          if (run.length >= 2) out.push(run);
          run = [];
        } else run.push(q);
      }
      if (run.length >= 2) out.push(run);
    }
    return out.map(simplifyLine);
  }
  function simplifyLine(l) {
    // the clip adds a point every 10 m; keep only the ones where the line turns
    if (l.length <= 2) return l;
    const out = [l[0]];
    for (let i = 1; i < l.length - 1; i++) {
      const a = out[out.length - 1], b = l[i], c = l[i + 1];
      const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
      if (Math.abs(cross) > 1e-12) out.push(b);
    }
    out.push(l[l.length - 1]);
    return out;
  }
  function protectedFrac(z, areas) {
    // share of the zone's effective (station-weighted) land inside the given areas
    if (!areas || !areas.length) return 0;
    const bb = ringBox(z.polygon);
    const N = 48;
    let all = 0, cut = 0;
    for (let i = 0; i < N; i++)
      for (let j = 0; j < N; j++) {
        const q = [bb[0] + ((i + 0.5) * (bb[2] - bb[0])) / N, bb[1] + ((j + 0.5) * (bb[3] - bb[1])) / N];
        if (!pointInPolygon(q, z.polygon)) continue;
        const tr = tierOf(stationDist(z, q));
        const w = tr < 0 ? 0 : TIERS[tr].weight;
        all += w;
        if (areas.some((a) => pointInPolygon(q, a))) cut += w;
      }
    return all > 0 ? cut / all : 0;
  }
  function zoneFootprints(z) {
    if (!z.towers) {
      if (z.wave && z.wave.grow) delete z.wave; // its lots are gone
      const placed = placeTowers(z, pinnedLots(z));
      if (zoneProtected(z).length) z.streets = clipLines(z, z.streets);
      z.towers = redevelopOrder(z, placed.filter((t) => !lotTouchesProtected(z, t.ring)));
      if (z.rise > 1) for (const x of risingLots(z, z.rise - 1, z.stationPts)) x.fp.height = x.h1; // a new layout keeps what earlier rounds added
      remapEdits(z);
      stampEdits(z);
      covered.delete(z.id);
      scheduleScan(300);
    }
    return z.towers;
  }

  // Merged Districts redevelop gradually. The buildings that stood in the old zones stay (z.legacy);
  // the District's own lots go up on open land first, and an old building comes down only when a
  // new lot over it breaks ground. New lots count growth since the merge (z.legacyFrom).
  function ringBox(r) {
    let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
    for (const q of r) { a = Math.min(a, q[0]); c = Math.max(c, q[0]); b = Math.min(b, q[1]); d = Math.max(d, q[1]); }
    return [a, b, c, d];
  }
  function ringsOverlap(A, B, ba, bb) {
    ba = ba || ringBox(A); bb = bb || ringBox(B);
    if (ba[2] < bb[0] || bb[2] < ba[0] || ba[3] < bb[1] || bb[3] < ba[1]) return false;
    const mid = (r) => { let x = 0, y = 0; for (const q of r) { x += q[0]; y += q[1]; } return [x / r.length, y / r.length]; };
    return A.some((q) => pointInPolygon(q, B)) || B.some((q) => pointInPolygon(q, A)) || pointInPolygon(mid(A), B) || pointInPolygon(mid(B), A);
  }
  function legacyHits(z, towers) {
    // for each old building, the index of the first new lot over it (Infinity: none, it stays)
    // (both where they stand now, if the player moved or resized them; a removed one is in nobody's way)
    const lr = (z.legacy || []).map((o) => lotRing(z, o)), tr = towers.map((t) => (lotGone(z, t) ? null : lotRing(z, t)));
    const lb = lr.map(ringBox), tb = tr.map((r) => r && ringBox(r));
    return lr.map((r, j) => {
      for (let i = 0; i < towers.length; i++) if (tr[i] && ringsOverlap(r, tr[i], lb[j], tb[i])) return i;
      return Infinity;
    });
  }
  function redevelopOrder(z, towers) {
    if (!z.legacy || !z.legacy.length) return towers;
    const lb = z.legacy.map((o) => ringBox(o.ring));
    const busy = towers.map((t) => { const b = ringBox(t.ring); return z.legacy.some((o, j) => ringsOverlap(t.ring, o.ring, b, lb[j])); });
    const open = towers.filter((t, i) => !busy[i]), redo = towers.filter((t, i) => busy[i]);
    return open.concat(redo);
  }
  function newLotFrac(z, t) {
    // share of the zone's own lots that are under way: 0..1
    if (!z.capacity || z.wave) return 1; // in a new round every lot was already built (see lotStages)
    const from = z.legacy && z.legacy.length ? z.legacyFrom || 0 : 0;
    if (z.capacity <= from) return 1;
    return clamp((zoneBuiltNow(z, t) - from) / (z.capacity - from), 0, 1);
  }
  function lotStage(p, i, n) {
    return clamp((p - (i / Math.max(1, n)) * 0.85) / 0.15, 0, 1);
  }
  // How far each lot is, as stage(fp, i): 0 not started, 1 finished. In a new round (z.wave) every lot has
  // a building already; the chosen ones (fp.wi: their order) keep the old one (h0) until their turn, then
  // go up again at their new height (h1). On land added to a zone nothing stood before (h0 is 0), and a
  // building already under way when the outline changed carries on from there (s0).
  function lotStages(z, t) {
    const towers = zoneFootprints(z), n = towers.length;
    if (!z.wave) {
      const p = newLotFrac(z, t);
      return (fp, i) => lotStage(p, i, n);
    }
    const p = waveFrac(z, t);
    const stage = (fp) => (fp.wi == null ? 1 : Math.max(fp.s0 || 0, lotStage(p, fp.wi, z.wave.n)));
    for (const fp of towers) if (fp.wi != null) fp.height = stage(fp) > 0 || !fp.h0 ? fp.h1 : fp.h0;
    return (fp) => stage(fp) || (fp.h0 === 0 ? 0 : 1); // not its turn yet: the old building stands, if there was one
  }
  const waveFrac = (z, t) => (z.capacity <= z.wave.from ? 1 : clamp((zoneBuiltNow(z, t) - z.wave.from) / (z.capacity - z.wave.from), 0, 1));
  const waveWaiting = (z, fp, t) => !!z.wave && fp.wi != null && !(fp.s0 > 0) && lotStage(waveFrac(z, t), fp.wi, z.wave.n) <= 0;
  const leaveWave = (fp) => { delete fp.wi; delete fp.h0; delete fp.h1; delete fp.s0; };
  const legacyHitCache = new WeakMap(); // keyed by the zone's lot list, so a new layout recomputes it (never saved)
  function standingLegacy(z, t) {
    if (!z.legacy || !z.legacy.length) return [];
    const towers = zoneFootprints(z);
    let hit = legacyHitCache.get(towers);
    if (!hit || hit.length !== z.legacy.length) legacyHitCache.set(towers, (hit = legacyHits(z, towers)));
    const stage = lotStages(z, t);
    return z.legacy.filter((o, j) => hit[j] === Infinity || stage(towers[hit[j]], hit[j]) <= 0);
  }
  function standingBuildings(z, t) {
    // finished buildings now on the ground: kept old ones plus the zone's own completed lots
    const out = [];
    const add = (fp) => {
      if (lotGone(z, fp)) return;
      const o = lotOv(z, fp) || {}, seed = o.seed || (o.ws || o.wd || o.mv ? hashRing(fp.ring) : 0);
      out.push({ ring: lotRing(z, fp), height: lotH(z, fp), lm: fp.lm, ov: o.form || seed || o.w ? Object.assign({}, o.form ? { form: o.form } : null, seed ? { seed } : null, o.w ? { w: o.w } : null, sizedOv(o) ? { fit: 1 } : null) : null });
    };
    standingLegacy(z, t).forEach(add);
    const stage = lotStages(z, t);
    zoneFootprints(z).forEach((fp, i) => { if ((z.wave && fp.h0 !== 0) || stage(fp, i) >= 1) add(fp); });
    return out;
  }

  // ---------------------------------------------------------------- ledger
  // Every rent payment as [time, amount], for the totals in the panel and the game's Financial Terminal.
  // Rent paid before this log existed goes in as one entry at time 0.
  function rentLog(L) {
    if (!Array.isArray(L.rent)) {
      const before = Object.values(L.zones || {}).reduce((x, z) => x + (z.earned || 0), 0);
      L.rent = before > 0 ? [[0, Math.round(before)]] : [];
    }
    return L.rent;
  }
  function rentSince(L, from) {
    let sum = 0;
    const log = rentLog(L);
    for (let i = log.length - 1; i >= 0 && log[i][0] > from; i--) sum += log[i][1];
    return sum;
  }
  // What the latest day brought, in total and per zone: {r, j, moved} (a skipped-ahead zone's growth counts too).
  let dayCache = null;
  function lastDay(L) {
    const n = L.batches.length;
    if (dayCache && dayCache.L === L && dayCache.n === n && dayCache.t === L.lastCycleT) return dayCache.out;
    const out = { r: 0, j: 0, moved: 0, zones: {} };
    const add = (zid, kind, size) => {
      out[kind] += size;
      const z = zid && activeZone(L, zid);
      if (z) (out.zones[z.id] = out.zones[z.id] || { r: 0, j: 0 })[kind] += size;
    };
    for (let i = n - 1; i >= 0 && L.batches[i].t > L.lastCycleT - DAY / 2; i--) {
      for (const [home, job, size, zid, kind] of L.batches[i].pops) {
        if (zid) add(zid, kind === "j" ? "j" : "r", size);
        else if (state.settings.organic) {
          if (siteIdOf(home)) add(null, "r", size);
          if (siteIdOf(job)) add(null, "j", size);
        }
      }
      for (const [, end, , size, zid] of L.batches[i].moves || []) {
        out.moved += size;
        add(zid, end === "j" ? "j" : "r", size);
      }
    }
    dayCache = { L, n, t: L.lastCycleT, out };
    return out;
  }

  function newLedger(sid) {
    return { v: 3, sessionId: sid, sites: {}, zones: {}, batches: [], lastCycleT: nowT(), zonePool: 0, otherPool: 0, createdAt: Date.now() };
  }

  function activeZone(L, zid) {
    let z = L.zones[zid];
    for (let k = 0; z && z.mergedInto && k < 20; k++) z = L.zones[z.mergedInto];
    return z;
  }
  const liveZones = (L) => Object.values(L.zones).filter((z) => !z.mergedInto);
  function recomputeTotals(L) {
    for (const s of Object.values(L.sites)) {
      s.residents = 0;
      s.jobs = 0;
    }
    for (const z of Object.values(L.zones)) {
      z.occR = 0;
      z.occJ = 0;
    }
    L.cityAdded = 0;
    L.moved = 0;
    L.todAdded = 0; // people TOD brought to the city (new arrivals for zones, not relocations)
    for (const b of L.batches) {
      for (const e of b.pops) {
        const [home, job, size, zid, kind] = e;
        if (zid) L.todAdded += size;
        if (zid) {
          const z = activeZone(L, zid);
          if (z) {
            if (kind === "j") z.occJ += size;
            else z.occR += size;
          }
          continue;
        }
        const hs = L.sites[siteIdOf(home)];
        const js = L.sites[siteIdOf(job)];
        if (hs) hs.residents += size;
        if (js) js.jobs += size;
        if (!hs && !js) L.cityAdded += size;
      }
      for (const m of b.moves || []) {
        const [, end, , size, zid] = m;
        L.moved += size;
        const z = activeZone(L, zid);
        if (!z) continue;
        if (end === "j") z.occJ += size;
        else z.occR += size;
      }
    }
  }

  let saveChain = Promise.resolve();
  // Routine growth saves are batched: at fast game speeds a day passes every few seconds, and each
  // save rewrites the mod's whole storage file. Player actions still save straight away.
  let saveTimer = null;
  function saveLedgerSoon() {
    if (!saveTimer) saveTimer = setTimeout(() => {
      saveTimer = null;
      saveLedger();
    }, 4000);
  }
  function saveLedger() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    const L = state.ledger;
    if (!L) return saveChain;
    L.updatedAt = Date.now();
    const snapshot = JSON.parse(JSON.stringify(L));
    saveChain = saveChain
      .then(async () => {
        await store.set(LEDGER_PREFIX + snapshot.sessionId, snapshot);
        const idx = (await store.get(LEDGER_INDEX_KEY, {})) || {};
        idx[snapshot.sessionId] = snapshot.updatedAt;
        const ids = Object.keys(idx).sort((a, b) => idx[b] - idx[a]);
        for (const old of ids.slice(MAX_LEDGERS)) {
          delete idx[old];
          await store.delete(LEDGER_PREFIX + old);
        }
        await store.set(LEDGER_INDEX_KEY, idx);
      })
      .catch((e) => console.warn(TAG + " could not save TOD ledger", e));
    return saveChain;
  }

  function markerId() {
    return MARKER_PREFIX + String(state.sessionId || "x").replace(/[^A-Za-z0-9]/g, "").slice(0, 12);
  }
  function ensureMarker(demand) {
    const id = markerId();
    if (demand && demand.points.has(id)) return;
    const st = allStations()[0];
    const first = demand && demand.points.size ? demand.points.values().next().value : null;
    const loc = st ? st.coords : first ? first.location : null;
    if (!loc) return;
    demandApi.addDemandPoint({ id, location: [loc[0], loc[1]] });
  }

  // What this session has applied to the game's demand, so it can be taken back out
  // (the ledger itself is replayed on every load, so this covers everything that is live).
  const applied = { popIds: [], moves: new Map() }; // moves: "popId|end" -> the point it came from
  // Each pop entry keeps the game's id for its group at e[5] ([home, job, size, zone, kind, id]),
  // so a zone knows exactly which groups are its own, across saves.
  function tagEntries(entries, ids) {
    if (!ids) return;
    entries.forEach((e, i) => {
      if (!ids[i]) return;
      if (e[3] === undefined) e[3] = null;
      if (e[4] === undefined) e[4] = null;
      e[5] = ids[i];
    });
  }
  function trackMoves(moves, popsMap) {
    for (const m of moves) {
      const key = m.id + "|" + (m.jobId ? "j" : "r");
      if (applied.moves.has(key)) continue;
      const pop = popsMap && popsMap.get(m.id);
      if (pop) applied.moves.set(key, m.jobId ? pop.jobId : pop.residenceId);
    }
  }
  // Re-adds recorded changes to a freshly loaded demand set.
  function replayLedger(L, demand) {
    applied.popIds = [];
    applied.moves = new Map();
    const points = demand.points;
    const created = new Set();
    const addPoint = (pid, location) => {
      if (created.has(pid) || points.has(pid)) return true;
      const res = demandApi.addDemandPoint({ id: pid, location });
      if (res && res.success) {
        created.add(pid);
        return true;
      }
      if (isBlocked(res)) state.blocked = true;
      else console.warn(TAG + " replay: could not add point " + pid, res && res.error);
      return false;
    };
    const wantedSites = new Set();
    for (const b of L.batches)
      for (const e of b.pops) {
        if (siteIdOf(e[0])) wantedSites.add(e[0]);
        if (siteIdOf(e[1])) wantedSites.add(e[1]);
      }
    for (const pid of wantedSites) {
      const site = L.sites[siteIdOf(pid)];
      if (site && !addPoint(pid, site.location) && state.blocked) return { pops: 0, moves: 0 };
    }
    for (const z of Object.values(L.zones))
      for (const x of z.extraPoints || []) if (!addPoint(x.id, x.location) && state.blocked) return { pops: 0, moves: 0 };

    const exists = (id) => created.has(id) || points.has(id);
    const pops = [];
    const popEntries = [];
    const moves = [];
    let skipped = 0;
    for (const b of L.batches) {
      for (const e of b.pops) {
        const [home, job, size] = e;
        if (exists(home) && exists(job)) (pops.push({ residenceId: home, jobId: job, size }), popEntries.push(e));
        else skipped++;
      }
      for (const [popId, end, pid] of b.moves || []) {
        if (demand.popsMap.has(popId) && exists(pid)) moves.push(end === "j" ? { id: popId, jobId: pid } : { id: popId, residenceId: pid });
        else skipped++;
      }
    }
    for (let i = 0; i < pops.length; i += 20000) {
      const res = demandApi.addPops(pops.slice(i, i + 20000));
      if (!res || !res.success) {
        if (isBlocked(res)) state.blocked = true;
        console.warn(TAG + " replay: addPops failed", res && res.error);
        break;
      }
      if (res.popIds) applied.popIds.push(...res.popIds);
      tagEntries(popEntries.slice(i, i + 20000), res.popIds);
    }
    if (moves.length) {
      trackMoves(moves, demand.popsMap);
      const res = demandApi.updatePops(moves);
      if (!res || !res.success) console.warn(TAG + " replay: updatePops failed", res && res.error);
    }
    if (skipped) console.warn(TAG + " replay: skipped " + skipped + " entries whose points or groups no longer exist");
    return { pops: pops.length, moves: moves.length };
  }

  // A save that already holds this mod's changes (the game keeps them since 1.8): work out which
  // live groups are ours by matching them to the ledger, so deleting and wiping can take them out.
  // Groups the mod made that the ledger no longer has (left by older versions' Delete Zone, or added
  // twice) are removed: they're the mod's size, carry the game's "mod-pop" ids, and match nothing.
  function adoptApplied(L, demand) {
    applied.popIds = [];
    applied.moves = new Map();
    const byKey = new Map();
    for (const p of demand.popsMap.values()) {
      if (typeof p.id !== "string" || !p.id.startsWith("mod-pop")) continue;
      const k = p.residenceId + "|" + p.jobId + "|" + p.size;
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push(p.id);
    }
    let matched = 0;
    const claim = (k, id) => {
      const ids = byKey.get(k);
      const i = ids ? ids.indexOf(id) : -1;
      if (i < 0) return false;
      ids.splice(i, 1);
      return true;
    };
    const untagged = [];
    for (const b of L.batches)
      for (const e of b.pops) {
        const k = e[0] + "|" + e[1] + "|" + e[2];
        if (e[5] && claim(k, e[5])) (applied.popIds.push(e[5]), matched++);
        else untagged.push([e, k]);
      }
    for (const [e, k] of untagged) {
      const ids = byKey.get(k);
      if (ids && ids.length) {
        const id = ids.pop();
        tagEntries([e], [id]);
        applied.popIds.push(id);
        matched++;
      }
    }
    for (const b of L.batches)
      for (const m of b.moves || []) {
        const [popId, end, pid, , , orig] = m;
        const key = popId + "|" + end;
        const p = demand.popsMap.get(popId);
        if (!p || applied.moves.has(key) || !orig) continue;
        if ((end === "j" ? p.jobId : p.residenceId) === pid || b.moves.some((n) => n !== m && n[0] === popId && n[1] === end)) applied.moves.set(key, orig);
      }
    const stray = [];
    for (const [k, ids] of byKey) if (k.endsWith("|" + TUNING.POP_CHUNK)) stray.push(...ids);
    if (stray.length) {
      for (let i = 0; i < stray.length; i += 20000) safe(() => demandApi.removePops(stray.slice(i, i + 20000)), null);
      console.log(TAG + " removed " + stray.length + " leftover groups the ledger no longer has");
      notify("Ultimate TOD cleaned up " + fmt(stray.length * TUNING.POP_CHUNK) + " leftover people from deleted zones. Save to keep it.");
    }
    return { matched, stray: stray.length };
  }

  // Older versions' Delete Zone dropped the records of people a zone had moved in, so they stayed put.
  // Compare the game's own groups with the city's original data and send back anyone the ledger
  // can't account for. Runs only on saves that hold this mod's changes.
  async function repairMoves(L, gen) {
    const code = cityCode();
    if (!code || !L) return 0;
    let base = null;
    for (const u of await dataUrls(code, "demand_data", ".json")) {
      try {
        const r = await fetch(u);
        if (!r.ok) continue;
        base = JSON.parse(await readMaybeGzip(r));
        if (base && Array.isArray(base.pops)) break;
      } catch (e) {}
      base = null;
    }
    if (!base || gen !== loadGen || state.ledger !== L) return 0;
    const demand = safe(() => api.gameState.getDemandData(), null);
    if (!demand) return 0;
    const known = new Set();
    for (const b of L.batches) for (const m of b.moves || []) known.add(m[0] + "|" + m[1]);
    const back = [];
    let people = 0;
    for (const bp of base.pops) {
      const id = String(bp.id);
      const p = demand.popsMap.get(id);
      if (!p) continue;
      const u = { id };
      if (p.residenceId !== bp.residenceId && !known.has(id + "|r") && demand.points.has(bp.residenceId)) u.residenceId = bp.residenceId;
      if (p.jobId !== bp.jobId && !known.has(id + "|j") && demand.points.has(bp.jobId)) u.jobId = bp.jobId;
      if (u.residenceId || u.jobId) (back.push(u), (people += p.size || 0));
    }
    if (!back.length) return 0;
    const res = safe(() => demandApi.updatePops(back), null);
    if (!res || !res.success) return console.warn(TAG + " could not send relocated people back", res && res.error), 0;
    console.log(TAG + " sent " + back.length + " relocated groups back home (no record of their move)");
    notify("Ultimate TOD sent " + fmt(people) + " people back to their original homes and jobs (moved by zones that were deleted). Save to keep it.");
    return back.length;
  }

  async function loadSession(reason) {
    if (saveTimer && state.ledger) saveLedger(); // finish writing the game we're leaving
    const sid = safe(() => api.gameState.getGameSessionId(), null);
    if (!sid) return;
    const gen = ++loadGen;
    state.ready = false;
    state.blocked = false;
    state.sessionId = sid;
    let L = null;
    try {
      L = await store.get(LEDGER_PREFIX + sid, null);
    } catch (e) {
      console.warn(TAG + " could not read ledger", e);
    }
    if (gen !== loadGen || safe(() => api.gameState.getGameSessionId(), null) !== sid) return;

    const t = nowT();
    let fresh = false;
    if (!L || !L.sites || !Array.isArray(L.batches) || ![1, 2, 3].includes(L.v) || (L.v === 1 && L.batches.length === 0)) {
      L = newLedger(sid);
      fresh = true;
    }
    L.v = 3;
    L.zones = L.zones || {};
    // growth not yet placed: zones' share and everyone else's (replaces cityCarry)
    L.zonePool = L.zonePool || 0;
    L.otherPool = (L.otherPool || 0) + (L.cityCarry || 0);
    delete L.cityCarry;

    // Drop anything recorded after this save's time (an abandoned future of the same playthrough).
    const before = L.batches.length;
    L.batches = L.batches.filter((b) => b.t <= t + 1);
    L.rent = rentLog(L).filter((x) => x[0] <= t + 1);
    for (const id of Object.keys(L.sites)) if (L.sites[id].openedT > t + 1) delete L.sites[id];
    // undo merges made after this save (latest first), then drop zones created after it
    for (let again = true; again; ) {
      again = false;
      for (const z of Object.values(L.zones)) {
        if (!z.premerge || z.premerge.t <= t + 1) continue;
        const pm = z.premerge;
        for (const k of Object.keys(z)) delete z[k];
        Object.assign(z, pm.snapshot);
        for (const id of pm.members) if (L.zones[id]) {
          delete L.zones[id].mergedInto;
          delete L.zones[id].mergedT;
        }
        again = true;
      }
    }
    // same for new rounds and changed outlines, latest first
    for (const z of Object.values(L.zones))
      for (;;) {
        const w = z.prewave && z.prewave.t > t + 1 ? z.prewave.t : -1, o = z.preshape && z.preshape.t > t + 1 ? z.preshape.t : -1;
        if (w < 0 && o < 0) break;
        if (w > o) undoRound(z);
        else {
          const was = z.preshape.snapshot, merged = [z.mergedInto, z.mergedT];
          for (const k of Object.keys(z)) delete z[k];
          Object.assign(z, was);
          if (merged[0]) (z.mergedInto = merged[0]), (z.mergedT = merged[1]);
        }
      }
    for (const id of Object.keys(L.zones)) if (L.zones[id].createdT > t + 1) delete L.zones[id];
    for (const z of Object.values(L.zones))
      if (z.extraPoints && z.extraPoints.some((x) => x.t > t + 1)) {
        z.extraPoints = z.extraPoints.filter((x) => !(x.t > t + 1));
        z.gapFill = 0; // look again later
      }
    for (const z of Object.values(L.zones)) if (z.mergedInto && !L.zones[z.mergedInto]) delete z.mergedInto;
    for (const z of Object.values(L.zones)) {
      if (z.fundedT && z.fundedT > t + 1) {
        z.model = "rezone";
        z.fundedT = null;
        z.buildStartT = null;
        z.buildFrom = 0;
      }
      let snap = null;
      let snapT = z.createdT;
      for (const b of L.batches)
        if (b.zs && b.zs[z.id]) {
          snap = b.zs[z.id];
          snapT = b.t;
        }
      if (z.model !== "build") z.built = snap ? snap[0] : 0;
      z.lastT = snapT;
      if (L.batches.length !== before) z.carry = 0;
    }
    if (L.batches.length !== before) for (const s of Object.values(L.sites)) s.carry = 0;
    if (L.lastCycleT > t) L.lastCycleT = L.batches.length ? L.batches[L.batches.length - 1].t : t;
    recomputeTotals(L);
    migrateCityLists(L);
    const later = (x) => x.t > t + 1;
    state.rewound = { streets: L.userStreets.filter(later).map((x) => x.pts), roads: (L.closedRoads || []).filter(later) };
    L.userStreets = L.userStreets.filter((x) => !later(x));
    if (L.closedRoads) L.closedRoads = L.closedRoads.filter((x) => !later(x));
    L.protected = L.protected.filter((x) => !(x.t > t + 1));
    if (L.wiped) L.wiped = L.wiped.filter((x) => !later(x));
    state.ledger = L;

    const demand = safe(() => api.gameState.getDemandData(), null);
    if (demand) {
      let present = demand.points.has(markerId());
      if (!present)
        for (const k of demand.points.keys())
          if (k.startsWith(POINT_PREFIX) || k.startsWith(ZONE_POINT_PREFIX)) {
            present = true;
            break;
          }
      if (!present && (L.batches.length || Object.keys(L.zones).length)) {
        const r = replayLedger(L, demand);
        console.log(TAG + " replayed " + r.pops + " commuter groups and " + r.moves + " relocations for this save");
      } else if (present) {
        adoptApplied(L, demand);
        if (nativePersistence) repairMoves(L, gen).catch((e) => console.warn(TAG + " move repair failed", e));
      }
      if (!state.blocked) ensureMarker(demand);
      migrateZones(L, demand);
    }
    syncSites(operatingStations(), t);
    if (fresh && t > 3 * DAY) {
      const established = t - (TUNING.PLANNING_DAYS + TUNING.RAMP_DAYS) * DAY;
      for (const site of Object.values(L.sites)) site.openedT = Math.min(site.openedT, established);
      L.lastCycleT = t - state.settings.cycleDays * DAY;
    }
    state.ready = true;
    Promise.all([loadRoads(), loadRunways()]).then(([ok, rw]) => {
      if (ok) safe(rewindStreets);
      if (ok || rw) relayoutZones();
      if (rw) refreshMap(true);
      fillOldZoneGaps();
    });
    console.log(TAG + " session ready (" + reason + "): " + Object.keys(L.sites).length + " sites, " + Object.keys(L.zones).length + " zones, " + L.batches.length + " batches");
    emit();
    refreshMap(true);
    saveLedger();
  }

  // Zones made before 2.4 used a flat 40,000 people/km², which was far too dense. Resize them with the
  // high-rise share of the city (never below the people already moved in) and refund unbuilt funded capacity.
  function migrateZones(L, demand) {
    const cityPeople = cityPeopleOf(demand);
    const t = nowT();
    for (const z of Object.values(L.zones)) {
      if (z.density || z.mergedInto) continue;
      z.density = "high";
      const oldCap = z.capacity;
      const builtNow = zoneBuiltNow(z, t);
      const cap = Math.max(Math.ceil((z.occR + z.occJ) / 100) * 100, zoneCapacity("high", z.areaM2, 1, cityPeople));
      if (cap >= oldCap) continue;
      z.capacity = cap;
      z.buildFrom = Math.min(z.buildFrom || 0, cap);
      z.built = Math.min(z.built || 0, cap);
      z.towers = null;
      let refund = 0;
      if (z.model === "build") refund = Math.max(0, (oldCap - Math.max(cap, builtNow)) * TUNING.HK_COST_PER_PERSON);
      if (refund > 0) {
        safe(() => api.actions.addMoney(Math.round(refund)));
        z.spent = Math.max(0, (z.spent || 0) - refund);
      }
      notify(z.name + " resized from " + fmt(oldCap) + " to " + fmt(cap) + " people (high-rise)" + (refund > 0 ? ", " + money(refund) + " refunded" : "") + ".");
    }
  }

  function ensureSession(reason) {
    const sid = safe(() => api.gameState.getGameSessionId(), null);
    if (sid && sid !== state.sessionId) loadSession(reason);
  }

  // ---------------------------------------------------------------- organic sites
  function syncSites(stations, t) {
    const L = state.ledger;
    if (!L) return;
    const sites = Object.values(L.sites);
    const byStation = new Map();
    for (const site of sites) for (const sid of site.stationIds) byStation.set(sid, site);
    for (const st of stations) {
      let site = byStation.get(st.id);
      if (!site) site = sites.find((x) => distM(x.anchor, st.coords) <= TUNING.MERGE_RADIUS_M);
      if (site) {
        if (!site.stationIds.includes(st.id)) site.stationIds.push(st.id);
        if (site.stationIds[0] === st.id && st.name) site.name = st.name;
        continue;
      }
      const id = String(st.id).replace(/[^A-Za-z0-9_-]/g, "") || String(hashStr(String(st.id)));
      const brg = ((hashStr(String(st.id)) % 360) * Math.PI) / 180;
      site = {
        id,
        name: st.name || "Station",
        stationIds: [st.id],
        anchor: [st.coords[0], st.coords[1]],
        location: offsetLoc(st.coords, TUNING.SITE_OFFSET_M, brg),
        openedT: t,
        residents: 0,
        jobs: 0,
        carry: 0,
        routes: 1,
      };
      L.sites[id] = site;
      sites.push(site);
      byStation.set(st.id, site);
    }
    const stationById = new Map(stations.map((s) => [s.id, s]));
    for (const site of sites) {
      const routes = new Set();
      let live = false;
      for (const sid of site.stationIds) {
        const st = stationById.get(sid);
        if (!st) continue;
        live = true;
        (st.routeIds || []).forEach((r) => routes.add(r));
      }
      site.live = live;
      if (live) site.routes = Math.max(1, routes.size);
    }
  }

  // ---------------------------------------------------------------- the development cycle
  function buildContext(stations) {
    const demand = safe(() => api.gameState.getDemandData(), null);
    if (!demand || !demand.points || demand.points.size === 0) return null;
    const pts = Array.from(demand.points.values()).filter((p) => p && Array.isArray(p.location));
    const lat0 = pts[0].location[1];
    const stationGrid = makeGrid(TUNING.LOCAL_RADIUS_M, lat0);
    stations.forEach((st) => stationGrid.add(st.coords, st));
    const pointGrid = makeGrid(TUNING.LOCAL_RADIUS_M, lat0);
    pts.forEach((p) => pointGrid.add(p.location, p));
    const served = new Uint8Array(pts.length);
    const servedIds = new Set();
    pts.forEach((p, i) => {
      let hit = false;
      stationGrid.forNear(p.location, (st) => {
        if (!hit && distM(p.location, st.coords) <= TUNING.LOCAL_RADIUS_M) hit = true;
      });
      served[i] = hit ? 1 : 0;
      if (hit) servedIds.add(p.id);
    });
    return { demand, pts, pointGrid, served, servedIds };
  }

  function planOrganic(ctx, t, live, out, peopleBudget) {
    const maxChunks = Math.floor(Math.max(0, peopleBudget) / TUNING.POP_CHUNK);
    if (maxChunks <= 0) return 0;
    const s = state.settings;
    const rate = Math.min(TUNING.MAX_CYCLE_RATE, TUNING.WEEKLY_RATE * (PACE[s.pace] || 1) * gamePace() * (s.cycleDays / 7));
    const todStations = new Set();
    for (const z of liveZones(state.ledger)) for (const id of stopsNow(z)) todStations.add(id);
    const plans = [];
    for (const site of live) {
      const age = (t - site.openedT) / DAY;
      const ramp = clamp((age - TUNING.PLANNING_DAYS) / TUNING.RAMP_DAYS, 0, 1);
      if (ramp <= 0) continue;
      const potential = sitePotential(site);
      const current = site.residents + site.jobs;
      if (current >= potential) continue;
      let rider = 0;
      for (const sid of site.stationIds) rider += stationRidership(sid);
      const todMul = site.stationIds.some((id) => todStations.has(id)) ? 1 : TUNING.NON_TOD_ORGANIC;
      const growth = Math.min(potential - current, (potential - current) * rate * todMul * ridershipFactor(rider) * ramp + (site.carry || 0));
      const n = Math.floor(growth / TUNING.POP_CHUNK);
      site.carry = growth - n * TUNING.POP_CHUNK;
      if (n <= 0) continue;
      let locR = 0;
      let locJ = 0;
      ctx.pointGrid.forNear(site.location, (p) => {
        if (distM(site.location, p.location) <= TUNING.LOCAL_RADIUS_M) {
          locR += p.residents || 0;
          locJ += p.jobs || 0;
        }
      });
      plans.push({ site, n, resShare: locR + locJ > 0 ? clamp(locJ / (locR + locJ), 0.25, 0.75) : 0.6 });
    }
    const total = plans.reduce((a, p) => a + p.n, 0);
    const budget = Math.min(maxChunks, Math.max(0, TUNING.MAX_POPS_PER_CYCLE - out.pops.length));
    const scale = total > budget ? budget / total : 1;
    // scaled-down shares: whole parts first, then leftover groups to the largest remainders
    plans.forEach((pl) => (pl.alloc = Math.floor(pl.n * scale)));
    let spare = budget - plans.reduce((a, pl) => a + pl.alloc, 0);
    plans
      .slice()
      .sort((a, b) => b.n * scale - b.alloc - (a.n * scale - a.alloc))
      .forEach((pl) => {
        if (spare > 0 && pl.n * scale - pl.alloc > 0) {
          pl.alloc++;
          spare--;
        }
      });
    let usedChunks = 0;
    for (const plan of plans) {
      const site = plan.site;
      const pid = pointId(site.id);
      const n = Math.min(budget - usedChunks, plan.alloc);
      if (n <= 0) continue;
      if (!ctx.demand.points.has(pid) && !out.newPoints.has(pid)) out.newPoints.set(pid, site.location);
      usedChunks += n;
      const nRes = Math.floor(n * plan.resShare + Math.random()); // random rounding so small amounts split fairly
      const smp = buildSamplers(ctx, site.location, null);
      for (let k = 0; k < nRes && smp.pickJob; k++) out.pops.push([pid, smp.pickJob().id, TUNING.POP_CHUNK]);
      for (let k = 0; k < n - nRes && smp.pickHome; k++) out.pops.push([smp.pickHome().id, pid, TUNING.POP_CHUNK]);
    }
    return usedChunks * TUNING.POP_CHUNK;
  }

  // Existing commuter groups that could relocate into a zone (from places without transit).
  function relocationPools(ctx, L, zonePointSet) {
    const moved = new Set();
    for (const b of L.batches) for (const m of b.moves || []) moved.add(m[0]);
    const home = [];
    const job = [];
    for (const [id, p] of ctx.demand.popsMap) {
      if (moved.has(id) || String(id).startsWith("mod-pop") || !(p.size > 0) || p.size > TUNING.MAX_RELOCATE_POP_SIZE) continue;
      if (isModPoint(p.residenceId) || isModPoint(p.jobId)) continue;
      if (!ctx.servedIds.has(p.residenceId) && !zonePointSet.has(p.residenceId)) home.push(p);
      if (!ctx.servedIds.has(p.jobId) && !zonePointSet.has(p.jobId)) job.push(p);
    }
    // how much each place has already lost to TOD (moves recorded since 5.0 note where they came from)
    const out = { r: new Map(), j: new Map() };
    for (const b of L.batches) for (const m of b.moves || []) if (m[5]) out[m[1]].set(m[5], (out[m[1]].get(m[5]) || 0) + m[3]);
    const room = { r: new Map(), j: new Map() };
    // ok(p, end, take): may this group leave its point? take = true books it
    const ok = (p, end, take) => {
      const pid = end === "r" ? p.residenceId : p.jobId;
      let left = room[end].get(pid);
      if (left === undefined) {
        const pt = ctx.demand.points.get(pid);
        const now = pt ? (end === "r" ? pt.residents : pt.jobs) || 0 : 0;
        const gone = out[end].get(pid) || 0;
        left = TUNING.RELOCATE_MAX_SHARE * (now + gone) - gone;
      }
      if (left < p.size) return false;
      if (take) room[end].set(pid, left - p.size);
      else room[end].set(pid, left);
      return true;
    };
    return { home, job, used: new Set(), ok };
  }
  function takeFromPool(pool, used, budget, ok) {
    const picked = [];
    let got = 0;
    let rolled = false;
    for (let tries = 0; tries < 400 && got < budget && pool.length; tries++) {
      const p = pool[Math.floor(Math.random() * pool.length)];
      if (used.has(p.id)) continue;
      if (ok && !ok(p, false)) continue;
      if (got + p.size > budget * 1.25) {
        // a budget smaller than one group still moves one now and then, so it averages out right
        if (got > 0 || rolled) continue;
        rolled = true; // one roll per call
        if (Math.random() >= budget / p.size) continue;
        tries = 400;
      }
      used.add(p.id);
      if (ok) ok(p, true);
      picked.push(p);
      got += p.size;
    }
    return picked;
  }

  // Where a zone's growth lands: every bubble in it gets some, bubbles near a station get most
  // (the same distance bands that set building heights). A spread-out sequence keeps the split
  // close to the weights without random runs; the ledger records the bubble each batch used.
  const RING_WEIGHT = [1, 0.35, 0.12]; // within 400 m, 400-800 m, 800-1,200 m
  const FAR_WEIGHT = 0.05;
  const weightCache = new Map();
  function stationDist(z, loc) {
    let d = Infinity;
    for (const sp of z.stationPts || []) d = Math.min(d, distM(sp, loc));
    return d === Infinity ? distM(z.center, loc) : d;
  }
  function zonePointWeights(z) {
    const ids = (z.pointIds || []).concat((z.extraPoints || []).map((x) => x.id));
    const key = ids.length + ":" + ids[0] + ":" + ids[ids.length - 1] + ":" + (z.stationPts || []).length + ":" + cityVer;
    const hit = weightCache.get(z.id);
    if (hit && hit.key === key) return hit;
    const demand = safe(() => api.gameState.getDemandData(), null);
    const extra = new Map((z.extraPoints || []).map((x) => [x.id, x.location]));
    const w = ids.map((id) => {
      const p = demand && demand.points.get(id);
      const loc = (p && p.location) || extra.get(id);
      if (!loc) return FAR_WEIGHT;
      if (inProtected(z, loc)) return 0; // a park or historic block: left as it is
      if (z.preshape && extra.has(id) && !pointInPolygon(loc, z.polygon)) return 0; // outside since the outline changed
      const tr = tierOf(stationDist(z, loc));
      return tr < 0 ? FAR_WEIGHT : RING_WEIGHT[tr];
    });
    if (!w.some((x) => x > 0)) w.fill(1); // everything protected: nothing better to do
    const cum = [];
    let sum = 0;
    for (const x of w) cum.push((sum += x));
    const out = { key, ids, cum, sum };
    weightCache.set(z.id, out);
    return out;
  }
  function zoneTargetPoint(z) {
    const W = zonePointWeights(z);
    z.rr = (z.rr || 0) + 1;
    const u = ((z.rr * 0.6180339887) % 1) * W.sum;
    let i = 0;
    while (i < W.cum.length - 1 && W.cum[i] <= u) i++; // first bubble whose share covers u: never a zero-weight one
    return W.ids[i];
  }

  // Zones bring their own bubbles to land that has none (a golf course, a rail yard, the blocks
  // right at the station): any building site farther than GAP_M from every bubble gets one, nearest
  // the station first, and the station area always gets one.
  const GAP_M = 300;
  const STATION_BUBBLE_M = 250;
  const MIN_SPACING_M = 120;
  function fillZoneGaps(z) {
    const demand = safe(() => api.gameState.getDemandData(), null);
    const have = [];
    for (const id of z.pointIds || []) {
      const p = demand && demand.points.get(id);
      if (p && p.location) have.push(p.location);
    }
    for (const x of z.extraPoints || []) have.push(x.location);
    const sites = zoneFootprints(z).map((fp) => centroid(fp.ring.slice(0, 4)));
    if (!sites.length) sites.push(z.center);
    sites.sort((a, b) => stationDist(z, a) - stationDist(z, b));
    const nearest = (loc) => have.reduce((m, q) => Math.min(m, distM(q, loc)), Infinity);
    const cap = isDistrict(z) ? 14 : 8;
    const added = [];
    const t = nowT();
    const add = (loc) => {
      let k = (z.extraPoints || []).length;
      let pid = ZONE_POINT_PREFIX + z.id + "-" + k;
      while ((demand && demand.points.has(pid)) || (z.extraPoints || []).some((x) => x.id === pid)) pid = ZONE_POINT_PREFIX + z.id + "-" + ++k;
      const res = demandApi.addDemandPoint({ id: pid, location: [loc[0], loc[1]] });
      if (isBlocked(res)) return "blocked";
      if (!res || !res.success) return false;
      (z.extraPoints = z.extraPoints || []).push({ id: pid, location: [loc[0], loc[1]], t });
      have.push(loc);
      added.push(pid);
      return true;
    };
    // the station area first
    const stationNear = have.some((q) => stationDist(z, q) <= STATION_BUBBLE_M);
    if (!stationNear) {
      const spot = sites.find((q) => stationDist(z, q) <= STATION_BUBBLE_M && nearest(q) >= MIN_SPACING_M);
      if (spot && add(spot) === "blocked") return { blocked: true, added };
    }
    for (const q of sites) {
      if (added.length >= cap) break;
      if (nearest(q) < GAP_M) continue;
      if (add(q) === "blocked") return { blocked: true, added };
    }
    z.gapFill = 1;
    weightCache.delete(z.id);
    return { added };
  }

  // budget.left: people from city growth that zones may take; budget.unlimited for Finish Now.
  function planZones(ctx, t, out, budget, opts) {
    opts = opts || {};
    const take = () => {
      if (budget.unlimited) return true;
      if (budget.left < TUNING.POP_CHUNK) return false;
      budget.left -= TUNING.POP_CHUNK;
      budget.used += TUNING.POP_CHUNK;
      return true;
    };
    const L = state.ledger;
    const s = state.settings;
    const zones = opts.zoneId ? [L.zones[opts.zoneId]].filter((z) => z && !z.mergedInto) : liveZones(L);
    if (!zones.length) return 0;
    const zonePointSet = new Set();
    for (const z of zones) for (const id of z.pointIds || []) zonePointSet.add(id);
    let pools = null;
    out.zs = {};
    for (const z of zones) {
      const dtDays = Math.max(0, (t - (z.lastT || z.createdT)) / DAY);
      z.lastT = t;
      let rider = 0;
      for (const sid of stopsNow(z)) rider += stationRidership(sid);
      // construction
      if (z.model === "build") z.built = hkBuilt(z, t);
      else if ((t - (z.planT || z.createdT)) / DAY >= permitDays(z) && z.built < z.capacity) {
        const growthFactor = clamp(0.6 + 0.2 * s.cityGrowth, 0.6, 1.4);
        const market = ridershipFactor(rider) * growthFactor * hubOf(linesNow(z)).pace;
        // a couple of groups' worth of empty space is just the next tenants on their way: ignore it,
        // or a small zone could never lease its first group and stall
        const empty = z.built > 0 ? Math.max(0, z.built - (z.occR + z.occJ) - 2 * TUNING.POP_CHUNK) / z.built : 0;
        z.brake = clamp(1 - (empty - TUNING.BRAKE_FREE) / TUNING.BRAKE_SPAN, TUNING.BRAKE_MIN, 1);
        z.empty = empty;
        const rate = Math.min(0.5, TUNING.US_WEEKLY_RATE * gamePace() * (dtDays / 7) * market * z.brake);
        z.built = Math.min(z.capacity, z.built + (z.capacity - z.built) * rate);
        if (z.capacity - z.built < 50) z.built = z.capacity;
      }
      // income from people already living/working there
      const income = zoneRentDay(z) * dtDays;
      if (income > 0 && !opts.zoneId) {
        out.income += income;
        z.earned = (z.earned || 0) + income;
      }
      // move-ins
      const vacant = z.built - (z.occR + z.occJ);
      const weak = linesNow(z) <= 1 && z.density === "high" ? 0.6 : 1; // towers far from a hub fill slower
      // how fast space leases depends on the station: riders and how many lines meet there
      z.leaseF = clamp(ridershipFactor(rider) * hubOf(linesNow(z)).pace * weak, 0.4, 2);
      const fill = vacant > 0 ? vacant * (opts.unlimited ? 1 : Math.min(1, TUNING.LEASE_WEEKLY * (z.model === "build" ? TUNING.LEASE_FUNDED : 1) * z.leaseF * gamePace() * (dtDays / 7))) + (z.carry || 0) : 0;
      let n = Math.floor(Math.min(fill, Math.max(0, vacant)) / TUNING.POP_CHUNK);
      z.carry = Math.max(0, fill - n * TUNING.POP_CHUNK);
      n = Math.min(n, Math.max(0, TUNING.MAX_POPS_PER_CYCLE - out.pops.length));
      if (n > 0) {
        const share = (ZONE_TYPES[z.type] || ZONE_TYPES.mixed).res;
        const needR = Math.max(0, z.built * share - z.occR);
        const needJ = Math.max(0, z.built * (1 - share) - z.occJ);
        const nR = needR + needJ > 0 ? Math.round((n * needR) / (needR + needJ)) : Math.round(n * share);
        const nJ = n - nR;
        if (!pools) pools = relocationPools(ctx, L, zonePointSet);
        const smp = buildSamplers(ctx, z.center, zonePointSet);
        // residents: existing residents relocating (up to the relocation share), then newcomers
        let movedIn = 0;
        for (const p of takeFromPool(pools.home, pools.used, nR * TUNING.POP_CHUNK * (s.relocate / 100), (q, tk) => pools.ok(q, "r", tk))) {
          out.moves.push([p.id, "r", zoneTargetPoint(z), p.size, z.id, p.residenceId]);
          movedIn += p.size;
        }
        const newR = Math.max(0, Math.round((nR * TUNING.POP_CHUNK - movedIn) / TUNING.POP_CHUNK));
        for (let k = 0; k < newR && smp.pickJob && take(); k++) out.pops.push([zoneTargetPoint(z), smp.pickJob().id, TUNING.POP_CHUNK, z.id, "r"]);
        // jobs: businesses relocating from places without transit, then new jobs
        let jobsIn = 0;
        for (const p of takeFromPool(pools.job, pools.used, nJ * TUNING.POP_CHUNK * (s.relocate / 100), (q, tk) => pools.ok(q, "j", tk))) {
          out.moves.push([p.id, "j", zoneTargetPoint(z), p.size, z.id, p.jobId]);
          jobsIn += p.size;
        }
        const newJ = Math.max(0, Math.round((nJ * TUNING.POP_CHUNK - jobsIn) / TUNING.POP_CHUNK));
        for (let k = 0; k < newJ && smp.pickHome && take(); k++) out.pops.push([smp.pickHome().id, zoneTargetPoint(z), TUNING.POP_CHUNK, z.id, "j"]);
      }
      out.zs[z.id] = [z.built];
    }
    return budget.used;
  }

  // Spends whole 100-person groups from L.otherPool; the rest waits for the next cycle.
  // Yearly growth rates near stations and away from them (they average out to the city's rate).
  function growthTiers(ctx) {
    const K = state.settings.nearGrowth || TUNING.NEAR_GROWTH_DEFAULT;
    let near = 0, all = 0;
    const inZone = new Set();
    for (const z of liveZones(state.ledger)) for (const id of z.pointIds || []) inZone.add(id);
    ctx.pts.forEach((p, i) => {
      if (isModPoint(p.id) || inZone.has(p.id)) return; // TOD zones grow by leasing, not from this
      all += p.residents || 0;
      if (ctx.served[i]) near += p.residents || 0;
    });
    const sh = all > 0 ? near / all : 0, g = state.settings.cityGrowth, d = sh * K + (1 - sh);
    const cap = state.settings.nearCap || TUNING.NEAR_CAP_DEFAULT;
    // early on only a sliver of the city is near a station; the ceiling stops that sliver taking
    // nearly all the growth, and what it can't take goes back to everyone else
    const nr = Math.min((g * K) / d, g * cap);
    const fr = sh < 1 ? Math.max(0, (g - sh * nr) / (1 - sh)) : 0;
    return { share: sh, near: nr, far: fr, nearPeople: near, farPeople: all - near, capped: (g * K) / d > g * cap };
  }
  function planCityGrowth(ctx, out) {
    const L = state.ledger;
    let n = Math.floor((L.otherPool || 0) / TUNING.POP_CHUNK);
    const room = Math.max(60, TUNING.MAX_POPS_PER_CYCLE - out.pops.length); // city growth always gets some room
    if (n > room) n = room;
    if (n <= 0) return 0;
    const pts = ctx.pts;
    // Growth lands where transit is: each person near a station is K times likelier to get it,
    // up to the near-station ceiling (L.nearCarry, shared with organic growth). With no stations
    // everyone grows at the base rate; the city as a whole always does.
    const K = state.settings.nearGrowth || TUNING.NEAR_GROWTH_DEFAULT;
    const inZone = new Set();
    for (const z of liveZones(L)) for (const id of z.pointIds || []) inZone.add(id);
    const cumN = new Float64Array(pts.length), cumF = new Float64Array(pts.length);
    let tN = 0, tF = 0;
    for (let i = 0; i < pts.length; i++) {
      if (!isModPoint(pts[i].id) && !inZone.has(pts[i].id)) {
        if (ctx.served[i]) tN += pts[i].residents || 0;
        else tF += pts[i].residents || 0;
      }
      cumN[i] = tN;
      cumF[i] = tF;
    }
    if (tN + tF <= 0) return 0;
    const pickNear = tN > 0 ? makePicker(cumN, tN, pts) : null, pickFar = tF > 0 ? makePicker(cumF, tF, pts) : null;
    let added = 0;
    for (let k = 0; k < n; k++) {
      // the allowance already is the near-station rate (natural pull or the ceiling, whichever is lower)
      // while organic sites are still growing, one group of the allowance is kept back for them
      const nearOk = pickNear && (L.nearCarry || 0) >= TUNING.POP_CHUNK * (state.organicWaiting ? 2 : 1);
      const home = nearOk || !pickFar ? pickNear() : pickFar();
      if (nearOk) L.nearCarry -= TUNING.POP_CHUNK;
      const smp = buildSamplers(ctx, home.location, null);
      if (!smp.pickJob) continue;
      out.pops.push([home.id, smp.pickJob().id, TUNING.POP_CHUNK]);
      added += TUNING.POP_CHUNK;
    }
    L.otherPool = Math.max(0, (L.otherPool || 0) - added);
    return added;
  }

  // opts.zoneId: advance just that zone (skip / accelerate): no city or organic growth, no other zones,
  // and no income for the skipped days; the regular cycle schedule is left alone.
  function runCycle(reason, opts) {
    opts = opts || {};
    const L = state.ledger;
    if (!state.ready || !L) return null;
    state.blocked = false; // challenges lock demand edits; try again each cycle
    const s = state.settings;
    const t = nowT();
    const day = safe(() => api.gameState.getCurrentDay(), 0);
    const zoneOnly = !!opts.zoneId;
    const dtDays = zoneOnly ? 0 : Math.max(0, (t - L.lastCycleT) / DAY) || s.cycleDays;
    const stations = operatingStations();
    syncSites(stations, t);
    if (!zoneOnly) L.lastCycleT = t;
    const ctx = buildContext(stations);
    if (!ctx) return null;

    const out = { pops: [], moves: [], newPoints: new Map(), income: 0, zs: null };
    const live = Object.values(L.sites).filter((x) => x.live);

    // Zones lease on their own (their size is already a share of the city, so this can't run away);
    // the city's normal growth all goes to organic growth near stations and the rest of the city.
    let totalRes = 0;
    for (const p of ctx.pts) if (!isModPoint(p.id)) totalRes += p.residents || 0;
    const boostPct = 0;
    const days = zoneOnly ? opts.days || 0 : dtDays;
    const baseNew = totalRes * (s.cityGrowth / 100) * gamePace() * (days / 365);
    // Fractions of a 100-person group wait in otherPool until there's a whole group.
    const budget = { left: 0, used: 0, unlimited: true };
    state.tiers = growthTiers(ctx);
    planZones(ctx, t, out, budget, opts);
    const zoneEnd = out.pops.length;
    let organicUsed = 0;
    let cityAdded = 0;
    if (!zoneOnly) {
      L.otherPool = (L.otherPool || 0) + baseNew + (L.zonePool || 0); // older saves kept a zone share here
      L.zonePool = 0;
      // how much may land near stations this cycle (organic growth and normal growth together)
      const allow = state.tiers.nearPeople * (state.tiers.near / 100) * gamePace() * (days / 365);
      const carryMax = Math.max(allow * 4, TUNING.POP_CHUNK * 4);
      L.nearCarry = L.nearCarry === undefined ? carryMax : Math.min(L.nearCarry + allow, carryMax); // a new save starts with a full allowance
      // organic sites (the visible growth round stations) are first in line for that allowance
      state.organicWaiting = !!(s.organic && live.some((x) => (t - x.openedT) / DAY >= TUNING.PLANNING_DAYS && x.residents + x.jobs < sitePotential(x)));
      if (s.organic && live.length) {
        organicUsed = planOrganic(ctx, t, live, out, Math.min(L.otherPool, L.nearCarry));
        L.otherPool -= organicUsed;
        L.nearCarry -= organicUsed;
      }
    }
    const organicEnd = out.pops.length;
    if (!zoneOnly) cityAdded = planCityGrowth(ctx, out);
    state.boostPct = boostPct;

    // apply
    for (const [pid, location] of out.newPoints) {
      const res = demandApi.addDemandPoint({ id: pid, location });
      if (isBlocked(res)) {
        state.blocked = true;
        emit();
        return null;
      }
    }
    const known = (id) => ctx.demand.points.has(id) || out.newPoints.has(id);
    const pops = out.pops.filter((e) => known(e[0]) && known(e[1]));
    if (pops.length) {
      const res = demandApi.addPops(pops.map((e) => ({ residenceId: e[0], jobId: e[1], size: e[2] })));
      if (!res || !res.success) {
        if (isBlocked(res)) state.blocked = true;
        console.warn(TAG + " addPops failed", res && res.error);
        emit();
        return null;
      }
      if (res.popIds) applied.popIds.push(...res.popIds);
      tagEntries(pops, res.popIds);
    }
    let moves = out.moves;
    if (moves.length) {
      const upd = moves.map((m) => (m[1] === "j" ? { id: m[0], jobId: m[2] } : { id: m[0], residenceId: m[2] }));
      trackMoves(upd, ctx.demand && ctx.demand.popsMap);
      const res = demandApi.updatePops(upd);
      if (!res || !res.success) {
        console.warn(TAG + " updatePops failed", res && res.error);
        moves = [];
      }
    }
    if (out.income > 0) {
      safe(() => api.actions.addMoney(Math.round(out.income)));
      rentLog(L).push([t, Math.round(out.income)]);
    }
    if (pops.length || moves.length || out.zs) L.batches.push({ t, day, pops, moves, zs: out.zs || undefined });
    recomputeTotals(L);

    let orgR = 0, orgJ = 0, zoneR = 0, zoneJ = 0, moved = 0;
    pops.forEach((e, i) => {
      if (e[3]) {
        if (e[4] === "j") zoneJ += e[2];
        else zoneR += e[2];
      } else if (i >= zoneEnd && i < organicEnd) {
        if (siteIdOf(e[0])) orgR += e[2];
        if (siteIdOf(e[1])) orgJ += e[2];
      }
    });
    for (const m of moves) {
      moved += m[3];
      if (m[1] === "j") zoneJ += m[3];
      else zoneR += m[3];
    }
    const summary = { day, residents: orgR + zoneR, jobs: orgJ + zoneJ, moved, city: cityAdded, boostPct, income: out.income, reason };
    if (!summary.residents && !summary.jobs) {
      const planning = live.filter((x) => siteStatus(x, t) === "planning").length;
      const zs = liveZones(L), waiting = zs.filter((z) => ["permits", "demolition"].includes(zoneStage(z, t).key)).length;
      summary.note = zs.length
        ? waiting === zs.length ? "zones are still in permits or demolition" : "people arrive in groups of " + TUNING.POP_CHUNK + ", so some days have none"
        : planning && planning === live.length
        ? "every site is still in planning"
        : "nothing near stations had room to grow";
    }
    state.lastCycle = summary;
    if (reason === "scheduled") saveLedgerSoon();
    else saveLedger();
    emit();
    refreshMap(true);
    if (DEV || window.__TOD_TEST__) console.log(TAG + " day " + day + ": +" + summary.residents + " residents, +" + summary.jobs + " jobs near stations, " + moved + " relocated, +" + cityAdded + " city growth (" + reason + ")");
    // Scheduled cycles are summed into one notification a week; manual runs report right away.
    const msg = (r, j, mv, inc, when) =>
      "+" + fmt(r) + " residents and +" + fmt(j) + " jobs in TOD areas" + when + (mv ? " (" + fmt(mv) + " moved in)" : "") + (inc > 0 ? ", " + money(inc) + " rent" : "");
    if (reason === "scheduled") {
      const acc = state.notifyAcc && state.notifyAcc.sid === state.sessionId ? state.notifyAcc : (state.notifyAcc = { sid: state.sessionId, r: 0, j: 0, m: 0, inc: 0, t0: t - dtDays * DAY });
      acc.r += summary.residents;
      acc.j += summary.jobs;
      acc.m += moved;
      acc.inc += out.income;
      const daily = s.notify === "day";
      if (daily || t - acc.t0 >= 7 * DAY - 60) {
        if (s.notify && (acc.r || acc.j)) notify(msg(acc.r, acc.j, acc.m, acc.inc, daily ? " today" : s.cycleDays < 7 ? " in the last 7 days" : ""));
        state.notifyAcc = { sid: state.sessionId, r: 0, j: 0, m: 0, inc: 0, t0: t };
      }
    } else if (s.notify && (summary.residents || summary.jobs)) notify(msg(summary.residents, summary.jobs, moved, out.income, ""));
    return summary;
  }

  function onDay() {
    ensureSession("day change");
    if (!state.ready || !state.ledger) return;
    const t = nowT();
    if (state.settings.enabled && t - state.ledger.lastCycleT >= state.settings.cycleDays * DAY - 60) runCycle("scheduled");
    else {
      syncSites(operatingStations(), t);
      emit();
      refreshMap(true);
    }
    safe(tellRounds);
  }

  // ---------------------------------------------------------------- creating zones
  function zoneProposal(verts) {
    const out = zoneProposalRaw(verts);
    if (out.error) return out;
    out.protectFrac = Math.min(0.8, proposalProtect(out));
    out.openCap = out.capacity;
    if (out.protectFrac > 0) out.capacity = Math.max(TUNING.ZONE_MIN_CAPACITY, round100(out.capacity * (1 - out.protectFrac)));
    return out;
  }
  function zoneProposalRaw(verts) {
    const demand = safe(() => api.gameState.getDemandData(), null);
    const poly = verts.slice();
    const an = analyzeArea(poly);
    if (an.waterArea > an.area * 0.95) return { error: "That outline is all water." };
    if (!an.stations.length) return { error: "The outline has to reach within 800 m of a station." };
    const inside = [];
    let res = 0;
    let jobs = 0;
    if (demand)
      for (const p of demand.points.values()) {
        if (isModPoint(p.id) || !pointInPolygon(p.location, poly)) continue;
        inside.push(p.id);
        res += p.residents || 0;
        jobs += p.jobs || 0;
      }
    const cityPeople = baseCityPeople(demand);
    const density = "mid";
    return Object.assign(
      { station: an.stations[0], polygon: poly, areaM2: an.area, pointIds: inside, existingR: res, existingJ: jobs, cityPeople, density, type: "mixed", model: "rezone" },
      { water: an.water, waterArea: an.waterArea, waterSure: waterReady(boxOf(poly)) },
      { airportArea: an.airportArea, heightCap: an.heightCap, airports: an.airports, airHist: an.airHist, airW: an.airW, airMin: an.airMin, airMax: an.airMax },
      { effArea: an.effArea, tierArea: an.tierArea, lines: an.lines, stationIds: an.stationIds, stationPts: an.stationPts, stationNames: an.stations.map((st) => st.name || "Station") },
      { capacity: Math.max(TUNING.ZONE_MIN_CAPACITY, round100(zoneCapacity(density, an.effArea, an.lines, cityPeople) * airFactor(an, density, null))) }
    );
  }
  // protected land already drawn there takes its share off a new zone
  function proposalProtect(p) {
    const fake = { id: "proposal", polygon: p.polygon, stationPts: p.stationPts, center: centroid(p.polygon) };
    touchCache.delete("proposal:protected");
    const P = touching(fake, "protected");
    touchCache.delete("proposal:protected");
    return P.length ? protectedFrac(fake, P) : 0;
  }
  function proposalCost(p) {
    const dk = p.density === "district" ? 2 : 1;
    return p.model === "build" ? p.capacity * costPerPerson(p.density, p.lines) + p.areaM2 * TUNING.HK_DEMOLITION_PER_M2 * dk : p.areaM2 * TUNING.REZONE_FEE_PER_M2 * dk;
  }

  function createZone(p) {
    const L = state.ledger;
    if (!L || !state.ready) return { ok: false, error: "No game loaded" };
    const cost = proposalCost(p);
    const budget = safe(() => api.gameState.getBudget(), Infinity);
    if (budget < cost) return { ok: false, error: "Not enough money (" + money(cost) + " needed)" };
    const t = nowT();
    let id = "z" + Math.floor(t) + "-" + (hashStr(JSON.stringify(p.polygon)) % 100000);
    // the same outline drawn again in the same game second (or a point left behind) must not clash
    const pts0 = safe(() => api.gameState.getDemandData().points, null);
    for (let n = 2; L.zones[id] || (pts0 && pts0.has(ZONE_POINT_PREFIX + id + "-0")); n++) id = id.replace(/~\d+$/, "") + "~" + n;
    const z = {
      id,
      name: (p.station.name || "Station") + (p.density === "district" ? " District" : " TOD"),
      stationId: p.station.id,
      stationIds: p.stationIds.slice(),
      stationPts: p.stationPts.slice(),
      heightCap: p.heightCap || null,
      maxHeight: p.maxHeight || null,
      airports: p.airports || [],
      water: p.water || [],
      waterSure: !!p.waterSure,
      airHist: p.airHist || [],
      airW: p.airW || 0,
      lines: p.lines,
      effArea: p.effArea,
      polygon: p.polygon,
      center: centroid(p.polygon),
      areaM2: p.areaM2,
      type: p.density === "district" && p.type === "housing" ? "mixed" : p.type,
      density: p.density || "mid",
      model: p.model,
      capacity: p.capacity,
      protectFrac: p.protectFrac || 0,
      openCap: p.protectFrac ? p.openCap : null,
      pointIds: p.pointIds.slice(),
      extraPoints: [],
      createdT: t,
      lastT: t,
      buildStartT: p.model === "build" ? t : null,
      buildFrom: 0,
      fundedT: p.model === "build" ? t : null,
      built: 0,
      occR: 0,
      occJ: 0,
      carry: 0,
      spent: cost,
      earned: 0,
    };
    // Place the towers now, while the zone is on screen and its streets can be read.
    const fps = zoneFootprints(z);
    // Land with no bubbles (and the station area) gets new ones on the new building sites.
    if (fps && fillZoneGaps(z).blocked) {
      for (const x of z.extraPoints) safe(() => demandApi.removeDemandPoint(x.id));
      return { ok: false, error: "The game blocks population changes during challenges" };
    }
    if (!z.pointIds.length && !z.extraPoints.length) return { ok: false, error: "Could not place the zone" };
    if (cost > 0) safe(() => api.actions.subtractMoney(Math.round(cost)));
    L.zones[id] = z;
    saveLedger();
    emit();
    refreshMap(true);
    notify(
      z.name + ": " + (z.model === "build" ? "demolition starts now, " + money(cost) + " committed." : "area rezoned for " + money(cost) + ". Developers can break ground in " + permitDays(z) + " days."),
      "success"
    );
    openOnly(z.id);
    return { ok: true, zone: z };
  }

  function fundZone(zid) {
    const L = state.ledger;
    const z = L && L.zones[zid];
    if (!z || z.model === "build") return;
    const t = nowT();
    const cost = zoneFundCost(z, t);
    const budget = safe(() => api.gameState.getBudget(), Infinity);
    if (budget < cost) {
      notify("Not enough money to fund " + z.name + " (" + money(cost) + " needed).", "error");
      return;
    }
    safe(() => api.actions.subtractMoney(Math.round(cost)));
    z.model = "build";
    z.fundedT = t;
    z.buildStartT = z.built > 0 ? t - demoDays(z) * DAY : t; // already cleared if developers started
    z.buildFrom = z.built;
    if (!(z.built > 0)) z.towers = null; // nothing built yet: lay it out as a funded zone
    z.spent = (z.spent || 0) + cost;
    saveLedger();
    emit();
    refreshMap(true);
    notify(z.name + " is now publicly funded: " + money(cost) + " committed.", "success");
  }

  // Move a zone's clock forward by `days` (its waits, construction and move-ins), then run a cycle.
  // Used by Accelerate (and by Skip 2 Weeks in the Dev build).
  function advanceZone(zid, days) {
    const L = state.ledger;
    const z = L && L.zones[zid];
    if (!z) return null;
    const d = days * DAY;
    if (z.planT) z.planT -= d;
    z.createdT -= d;
    if (z.buildStartT != null) z.buildStartT -= d;
    if (z.fundedT) z.fundedT -= d;
    z.lastT = (z.lastT || nowT()) - d;
    return runCycle("skip " + days + " days", { zoneId: zid, days });
  }

  // Accelerate (paid): move a rezoned zone two weeks ahead, or any zone through the stage it is in
  // (permits, demolition, construction).
  //   Funded: overtime crews (30% premium on the work pulled forward; half the demolition cost if still demolishing).
  //   Rezoned: expedited permits (75% of the rezoning fee, for the share of the wait still left) or developer incentives (15% of what's pulled forward).
  const ACCEL_DAYS = 14;
  function accelInfo(z, t) {
    const stage = zoneStage(z, t).key;
    if (stage === "complete") return null;
    const dk = isDistrict(z) ? 2 : 1;
    let cost, label, days = ACCEL_DAYS;
    if (z.model === "build") {
      if (stage === "demolition") {
        days = demoDays(z) - (t - z.buildStartT) / DAY;
        cost = z.areaM2 * TUNING.HK_DEMOLITION_PER_M2 * dk * 0.5 * Math.min(1, days / demoDays(z));
        label = "Overtime Demolition";
      } else {
        days = demoDays(z) + conDays(z) - (t - z.buildStartT) / DAY;
        cost = Math.max(0, z.capacity - hkBuilt(z, t)) * costPerPerson(z.density, z.lines || 1) * 0.3;
        label = "Overtime Crews";
      }
    } else if (stage === "permits") {
      days = permitDays(z) - (t - (z.planT || z.createdT)) / DAY;
      cost = z.areaM2 * TUNING.REZONE_FEE_PER_M2 * dk * 0.75 * (z.wave ? 0.5 : 1) * Math.min(1, days / permitDays(z)); // a new round costs half the fee
      label = isDistrict(z) ? "Expedite Master Plan" : "Expedite Permits";
    } else {
      const pulled = (z.capacity - (z.built || 0)) * Math.min(0.5, TUNING.US_WEEKLY_RATE * (ACCEL_DAYS / 7) * hubOf(linesNow(z)).pace);
      cost = pulled * costPerPerson(z.density, z.lines || 1) * 0.15;
      label = "Developer Incentives";
    }
    const n = Math.ceil(days - 1e-6);
    return { cost: Math.max(250000, Math.round(cost)), label, days, shown: n + (n === 1 ? " day" : " days"), permits: stage === "permits" };
  }
  function accelerateZone(zid) {
    const L = state.ledger;
    const z = L && L.zones[zid];
    if (!z) return null;
    const info = accelInfo(z, nowT());
    if (!info) return null;
    if (safe(() => api.gameState.getBudget(), Infinity) < info.cost) {
      notify("Not enough money to accelerate " + z.name + " (" + money(info.cost) + " needed).", "error");
      return null;
    }
    safe(() => api.actions.subtractMoney(info.cost));
    z.spent = (z.spent || 0) + info.cost;
    const r = advanceZone(zid, info.days + 1e-6); // just past the last day of the stage
    notify(z.name + ": " + (info.permits ? (isDistrict(z) ? "master plan" : "permits") + " cleared " + info.shown + " early, building can start" : info.label.toLowerCase() + " moved it " + info.shown + " ahead") + " for " + money(info.cost) + ".", "success");
    return r;
  }

  // @dev-start
  // Testing: finish construction now and fill it completely on this cycle.
  function completeZone(zid) {
    const L = state.ledger;
    const z = L && L.zones[zid];
    if (!z) return null;
    const t = nowT();
    if (z.model === "build") z.buildStartT = Math.min(z.buildStartT, t - (demoDays(z) + conDays(z)) * DAY);
    else {
      z.createdT = Math.min(z.createdT, t - permitDays(z) * DAY);
      if (z.planT) z.planT = Math.min(z.planT, t - permitDays(z) * DAY);
      z.built = z.capacity;
    }
    z.lastT = Math.min(z.lastT || t, t - 30 * DAY); // long enough that every vacancy fills
    return runCycle("complete zone", { zoneId: zid, days: 30, unlimited: true });
  }
  // @dev-end


  // Smallest gap (m) between two outlines; 0 if they overlap.
  function polygonGap(a, b) {
    if (a.some((q) => pointInPolygon(q, b)) || b.some((q) => pointInPolygon(q, a))) return 0;
    const kx = 111320 * Math.cos(a[0][1] * RAD);
    let best = Infinity;
    const scan = (P, Q) => {
      for (const q of P)
        for (let i = 0; i < Q.length; i++) best = Math.min(best, segDistance(q, Q[i], Q[(i + 1) % Q.length], kx, 111320).d);
    };
    scan(a, b);
    scan(b, a);
    return best;
  }
  const mergeSkip = new Set(); // "zone>other": zones the player left out of a merge on that zone's card
  // Zones that overlap or sit within 400 m of this one (and of each other, transitively).
  function mergeGroup(z, all) {
    const L = state.ledger;
    const others = liveZones(L).filter((o) => o.id !== z.id && (all || !mergeSkip.has(z.id + ">" + o.id)));
    const group = [z];
    for (let grew = true; grew; ) {
      grew = false;
      for (const o of others) {
        if (group.includes(o)) continue;
        if (group.some((g) => outlinesOf(g).some((a) => outlinesOf(o).some((b) => polygonGap(a, b) <= 400)))) {
          group.push(o);
          grew = true;
        }
      }
    }
    return group;
  }
  const mergeCache = new Map();
  function mergeInfo(z) {
    const group = mergeGroup(z);
    if (group.length < 2) return null;
    const key = group.map((g) => g.id + ":" + g.capacity + ":" + g.model).sort().join("|") + "@" + state.settings.cityGrowth + "@" + cityVer + "@" + stationSig();
    if (mergeCache.has(key)) return mergeCache.get(key);
    const t = nowT();
    const parts = group.flatMap(outlinesOf), polygon = joinOutlines(parts);
    const an = analyzeArea(polygon, { joined: true, water: group.flatMap((g) => (g.waterSure ? g.water || [] : waterOver(g.polygon))) });
    const cityPeople = baseCityPeople(safe(() => api.gameState.getDemandData(), null));
    let occ = 0, builtNow = 0, areas = 0;
    for (const g of group) {
      occ += g.occR + g.occJ;
      builtNow += zoneBuiltNow(g, t);
      areas += g.areaM2;
    }
    // room before protected areas take their share; a merge never holds fewer people than its zones did
    const openCap = Math.max(round100(zoneCapacity("district", an.effArea, an.lines, cityPeople) * airFactor(an, "district", null)), group.reduce((x, g) => x + (g.openCap || g.capacity), 0));
    const fake = { id: "merge", polygon, stationPts: an.stationPts, center: centroid(parts.flat()) };
    touchCache.delete("merge:protected");
    const protectFrac = protectedFrac(fake, touching(fake, "protected"));
    touchCache.delete("merge:protected");
    const planned = group.reduce((x, g) => x + g.capacity, 0);
    const capacity = Math.max(Math.ceil(occ / 100) * 100, Math.ceil(builtNow / 100) * 100, planned, round100(openCap * (1 - protectFrac)));
    const model = group.some((g) => g.model === "build") ? "build" : "rezone";
    const extraArea = Math.max(0, an.area - areas);
    // funded zones have paid for everything they planned already
    const paidFor = group.reduce((x, g) => x + (g.model === "build" ? g.capacity : zoneBuiltNow(g, t)), 0);
    const cost =
      model === "build"
        ? Math.max(0, capacity - paidFor) * costPerPerson("district", an.lines) + extraArea * TUNING.HK_DEMOLITION_PER_M2 * 2
        : Math.max(0, an.area * TUNING.REZONE_FEE_PER_M2 * 2 - areas * TUNING.REZONE_FEE_PER_M2);
    const info = { group, parts, polygon, center: fake.center, an, planned, openCap, protectFrac, capacity, model, cost, builtNow, ok: an.lines >= 2 && !an.heightCap };
    mergeCache.set(key, info);
    return info;
  }
  function mergeZones(zid) {
    const L = state.ledger;
    const z = L && L.zones[zid];
    if (!z) return { ok: false };
    const info = mergeInfo(z);
    if (!info || !info.ok) return { ok: false, error: "Merging needs 2+ lines within the combined area." };
    const budget = safe(() => api.gameState.getBudget(), Infinity);
    if (budget < info.cost) {
      notify("Not enough money to merge (" + money(info.cost) + " needed).", "error");
      return { ok: false };
    }
    const t = nowT();
    const snapshot = JSON.parse(JSON.stringify(z));
    const members = info.group.filter((g) => g !== z);
    const ptIds = new Set(z.pointIds);
    const extras = (z.extraPoints || []).slice();
    // the buildings already standing in every zone stay up and are redeveloped bit by bit
    const legacy = [];
    for (const g of info.group) for (const b of standingBuildings(g, t)) legacy.push({ ring: b.ring.map((q) => [Math.round(q[0] * 1e6) / 1e6, Math.round(q[1] * 1e6) / 1e6]), height: Math.round(b.height * 10) / 10, lm: b.lm || undefined, ov: b.ov || undefined });
    // edited buildings keep their edits: they pass to the District's new lots on the same spots
    const carried = {};
    let nCarried = 0;
    for (const g of info.group) for (const e of Object.values(g.edits || {})) {
      if (!e.at) continue;
      const c = (carried["m" + nCarried++] = Object.assign({}, e));
      if (!e.lot || e.gone) continue;
      // it keeps its exact place and size in the District
      c.lot = { ring: editRing(e.lot.ring, e).map(round6), height: e.h || e.lot.height, lm: e.lot.lm, ov: Object.assign({ seed: hashRing(e.lot.ring) }, e.lot.ov, e.wd ? { fit: 1 } : null) };
      c.at = round6(lotCenter(c.lot.ring));
      delete c.mv;
      delete c.ws;
      delete c.wd;
    }
    let spent = z.spent || 0, earned = z.earned || 0;
    for (const g of members) {
      g.mergedInto = z.id;
      g.mergedT = t;
      (g.pointIds || []).forEach((id) => ptIds.add(id));
      (g.extraPoints || []).forEach((x) => extras.push(x));
      spent += g.spent || 0;
      earned += g.earned || 0;
    }
    if (info.cost > 0) safe(() => api.actions.subtractMoney(Math.round(info.cost)));
    Object.assign(z, {
      name: ((info.an.stations[0] && info.an.stations[0].name) || "Station") + " District",
      edits: nCarried ? carried : undefined,
      polygon: info.polygon,
      parts: info.parts,
      center: info.center,
      areaM2: info.an.area,
      effArea: info.an.effArea,
      lines: info.an.lines,
      stationIds: info.an.stationIds,
      stationPts: info.an.stationPts,
      heightCap: info.an.heightCap || null,
      maxHeight: null,
      airports: info.an.airports || [],
      water: info.an.water,
      waterSure: info.group.every((g) => g.waterSure),
      airHist: info.an.airHist || [],
      airW: info.an.airW || 0,
      stationId: info.an.stationIds[0],
      density: "district",
      type: z.type === "housing" ? "mixed" : z.type,
      model: info.model,
      capacity: info.capacity,
      pointIds: Array.from(ptIds),
      extraPoints: extras,
      legacy,
      legacyFrom: info.builtNow,
      built: info.builtNow,
      buildFrom: info.builtNow,
      buildStartT: info.model === "build" ? t - (info.builtNow > 0 ? demoDays({ density: "district" }) * DAY : 0) : null,
      fundedT: info.model === "build" ? t : z.fundedT,
      planT: t,
      lastT: t,
      carry: 0,
      spent: spent + info.cost,
      earned,
      towers: null,
      wave: undefined,
      prewave: undefined,
      rise: undefined,
      seen: undefined,
      preshape: undefined,
      premerge: { t, snapshot, members: members.map((g) => g.id) },
    });
    z.protectFrac = info.protectFrac;
    z.openCap = info.protectFrac > 0 ? info.openCap : null;
    recomputeTotals(L);
    zoneFootprints(z);
    fillZoneGaps(z);
    mergeCache.clear();
    saveLedger();
    emit();
    refreshMap(true);
    notify(z.name + " created from " + (members.length + 1) + " zones" + (info.cost > 0 ? " for " + money(info.cost) : "") + ".", "success");
    openOnly(z.id);
    return { ok: true, zone: z };
  }

  // ---- new rounds: a finished zone develops again once it has gained stops or lines
  let sigAt = 0, sigWas = "";
  function stationSig() {
    const now = Date.now();
    if (now - sigAt > 1000 || !sigWas) (sigAt = now), (sigWas = String(hashStr(zoneStationsAll().map((x) => x.id + ":" + (x.routeIds || []).join(",")).sort().join("|"))));
    return sigWas;
  }
  // The stops and lines a zone reaches right now. z.lines and z.stationIds are the ones its room was planned
  // with: they set its size and prices until the next round, while growth and rent follow the live ones.
  const reachCache = new Map();
  function zoneReach(z) {
    const sig = stationSig(), hit = reachCache.get(z.id);
    if (hit && hit.sig === sig && hit.polygon === z.polygon && hit.water === z.water) return hit.an;
    const an = analyzeArea(z.polygon, { joined: !!z.parts, water: z.waterSure ? z.water || [] : null });
    reachCache.set(z.id, { sig, polygon: z.polygon, water: z.water, an });
    return an;
  }
  const isZone = (z) => !!(z && z.id && state.ledger && state.ledger.zones[z.id] === z);
  // never fewer than planned, so a line that is being rebuilt doesn't stall the zone
  const linesNow = (z) => Math.max(z.lines || 1, isZone(z) ? zoneReach(z).lines : 0);
  const stopsNow = (z) => [...new Set((z.stationIds || [z.stationId]).concat(zoneReach(z).stationIds))];
  const ROUND_PER_STOP = 0.1, ROUND_PER_LINE = 0.15; // the least a new stop or line adds
  const ROUND_MAX = 2, RISE_MAX = 3; // one round at most doubles a zone, all of them together triple it
  const roundCache = new Map();
  // the last few people of a rezoned zone take very long, so nearly full counts as finished
  const zoneDone = (z, t) => zoneBuiltNow(z, t) >= z.capacity * (z.model === "build" ? 1 : 0.97);
  // What new transit offers a zone, or null. Compared with the most stops and lines it ever counted, so
  // removing a stop and building it again adds nothing.
  function roundInfo(z) {
    const key = [stationSig(), z.capacity, z.lines, z.model, (z.stationIds || []).length, z.areaM2, state.settings.cityGrowth].join("@");
    const hit = roundCache.get(z.id);
    if (hit && hit.key === key) return hit.info;
    let info = null;
    const an = zoneReach(z);
    const seen = z.seen || { stops: (z.stationIds || [z.stationId]).length, lines: z.lines || 1 };
    const stops = Math.max(0, an.stationIds.length - seen.stops), lines = Math.max(0, an.lines - seen.lines);
    if (stops || lines) {
      const was = zoneShare(z.density, z.effArea || z.areaM2, z.lines || 1), now = zoneShare(z.density, an.effArea, an.lines);
      const grow = Math.min(Math.max(now / was, 1 + ROUND_PER_STOP * stops + ROUND_PER_LINE * lines), ROUND_MAX, RISE_MAX / (z.rise || 1));
      const capacity = round100(z.capacity * grow);
      if (capacity > z.capacity) {
        const cost = z.model === "build" ? (capacity - z.capacity) * costPerPerson(z.density, an.lines) : z.areaM2 * TUNING.REZONE_FEE_PER_M2 * (isDistrict(z) ? 2 : 1) * 0.5;
        info = { an, seen, stops, lines, grow, capacity, cost, what: [stops ? stops + " new stop" + (stops === 1 ? "" : "s") : "", lines ? lines + " new line" + (lines === 1 ? "" : "s") : ""].filter(Boolean).join(" and ") };
      }
    }
    roundCache.set(z.id, { key, info });
    return info;
  }
  // The buildings to replace with taller ones, nearest to pts first, until the zone has `grow` more floor
  // space. Edited buildings and the signature tower stay. [{ fp, h1 }]
  function risingLots(z, grow, pts) {
    const type = ZONE_TYPES[z.type] || ZONE_TYPES.mixed, lots = [];
    let total = 0;
    for (const fp of z.towers) {
      const a = distM(fp.ring[0], fp.ring[1]), b = distM(fp.ring[1], fp.ring[2]), w = Math.min(a, b), H = fp.height;
      total += a * b * H;
      if (fp.lm || lotEdit(z, fp)) continue;
      const c = lotCenter(fp.ring), dmin = stationDist(z, c), tr = tierOf(dmin), tier = tr < 0 ? 2 : tr;
      const u = (Math.imul(hashRing(fp.ring), 2654435761) >>> 0) / 4294967296;
      const air = Math.min(...fp.ring.map((q) => zoneAirAt(z, q)));
      const band = (z.model === "rezone" && TIERS[tier].rezoneCap) || z.density;
      let h1;
      if (z.density === "low" || band === "low") h1 = Math.min(16, Math.max(H * 1.4, 10 + u * 6));
      else if (z.density === "mid" || band === "mid" || w < TOWER_MIN_WIDTH_M) h1 = Math.min(44, Math.max(H * 1.4, 20 + u * 24));
      else h1 = Math.max(H * 1.3, towerHeight(z, dmin, u, type.heightMul, air));
      h1 = Math.floor(Math.min(h1, air, z.maxHeight || Infinity, z.heightCap || Infinity, w * TOWER_MAX_SLENDER, MAX_BUILDING_M));
      if (h1 < H * 1.2 || h1 < H + 3) continue;
      const near = (pts || []).reduce((m, q) => Math.min(m, distM(q, c)), Infinity);
      lots.push({ fp, h1, add: a * b * (h1 - H), order: (near === Infinity ? dmin : near) * (0.6 + 0.8 * ((u * 7919) % 1)) });
    }
    lots.sort((x, y) => x.order - y.order);
    const out = [];
    let left = total * grow;
    for (const x of lots) {
      if (left <= 0 || out.length >= z.towers.length * 0.5) break;
      out.push(x);
      left -= x.add;
    }
    return out;
  }
  const ROUND_KEYS = ["capacity", "openCap", "protectFrac", "stationIds", "stationPts", "lines", "effArea", "seen", "rise", "wave", "prewave", "buildFrom", "buildStartT", "planT", "spent"];
  function startRound(zid) {
    const L = state.ledger, z = L && activeZone(L, zid), t = nowT();
    if (!z || !zoneDone(z, t)) return { ok: false };
    const info = roundInfo(z);
    if (!info) return { ok: false };
    if (safe(() => api.gameState.getBudget(), Infinity) < info.cost) {
      notify("Not enough money for a new round at " + z.name + " (" + money(info.cost) + " needed).", "error");
      return { ok: false };
    }
    const before = {}, an = info.an, oldCap = z.capacity, builtWas = zoneBuiltNow(z, t);
    for (const k of ROUND_KEYS) if (z[k] !== undefined) before[k] = z[k];
    lotStages(z, t); // the last round's buildings are at their final height
    zoneFootprints(z).forEach(leaveWave);
    const had = z.stationPts || [], fresh = an.stationPts.filter((q) => !had.some((o) => distM(o, q) < 1));
    z.lines = Math.max(z.lines || 1, an.lines);
    z.effArea = an.effArea;
    z.stationIds = an.stationIds;
    z.stationPts = an.stationPts;
    z.seen = { stops: Math.max(info.seen.stops, an.stationIds.length), lines: Math.max(info.seen.lines, an.lines) };
    if (z.model === "build") {
      if (!resizeZone(z, info.capacity, t, "start a new round")) {
        for (const k of ROUND_KEYS) if (k in before) z[k] = before[k]; else delete z[k];
        return { ok: false };
      }
    } else {
      safe(() => api.actions.subtractMoney(Math.round(info.cost)));
      z.spent = (z.spent || 0) + info.cost;
      z.capacity = info.capacity;
      z.planT = t;
    }
    if (z.openCap) z.openCap = round100(z.openCap * info.grow);
    const rising = risingLots(z, info.grow - 1, fresh.length ? fresh : an.stationPts), h = {};
    rising.forEach((x, i) => {
      h[editKey(x.fp)] = x.fp.height;
      Object.assign(x.fp, { wi: i, h0: x.fp.height, h1: x.h1 });
    });
    z.wave = { from: builtWas, n: rising.length, t };
    z.rise = (z.rise || 1) * info.grow;
    z.prewave = { t, was: before, h };
    weightCache.delete(z.id);
    z.protectFrac = protectedFrac(z, zoneProtected(z));
    fillZoneGaps(z); // the new stops' own bubbles
    roundCache.delete(z.id);
    saveLedger();
    emit();
    refreshMap(true);
    notify(z.name + ": room for " + fmt(z.capacity) + " people, up from " + fmt(oldCap) + ". " + (z.model === "build" ? "Construction starts now." : "Developers can start in " + permitDays(z) + " days."), "success");
    return { ok: true, zone: z, rising: rising.length };
  }
  // An earlier save was loaded: the zone goes back to how it was before its latest round.
  function undoRound(z) {
    const pw = z.prewave;
    for (const fp of z.towers || []) {
      const h0 = pw.h[editKey(fp)];
      if (h0 != null) fp.height = h0;
      else if (fp.h0 != null) fp.height = fp.h0; // widened or trimmed since
      leaveWave(fp);
    }
    for (const k of ROUND_KEYS) if (k in pw.was) z[k] = pw.was[k]; else delete z[k];
  }
  // One message when finished zones can start a new round, once per change.
  let roundSig = "";
  function tellRounds() {
    const L = state.ledger, t = nowT(), names = [];
    if (roundSig === stationSig() + L.lastCycleT) return;
    roundSig = stationSig() + L.lastCycleT;
    for (const z of liveZones(L)) {
      if (!zoneDone(z, t)) continue;
      const info = roundInfo(z), key = info && info.an.stationIds.length + "/" + info.an.lines;
      if (!info || z.told === key) continue;
      z.told = key;
      names.push(z.name);
    }
    if (!names.length) return;
    saveLedgerSoon();
    notify("New transit at " + names.slice(0, 3).join(", ") + (names.length > 3 ? " and " + (names.length - 3) + " more" : "") + ". Start a new round of building from the zone's card.");
  }

  // ---- changing a zone's outline
  function crossesItself(r) {
    const n = r.length, side = (a, b, c) => Math.sign((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
    for (let i = 0; i < n; i++)
      for (let j = i + 2; j < n; j++) {
        if (i === 0 && j === n - 1) continue;
        const a = r[i], b = r[(i + 1) % n], c = r[j], d = r[(j + 1) % n];
        if (side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0) return true;
      }
    return false;
  }
  // a building goes when its middle or two of its corners are outside
  const lotOutside = (ring, poly) => !pointInPolygon(lotCenter(ring), poly) || ring.slice(0, 4).filter((q) => !pointInPolygon(q, poly)).length >= 2;
  const lotFloor = (z, fp) => { const g = lotRing(z, fp); return distM(g[0], g[1]) * distM(g[1], g[2]) * lotH(z, fp); };
  // What a new outline (one ring, or several for a merged District) does to a zone: { error } or the numbers.
  // Only the difference the outline makes counts, so transit built since still earns its own new round.
  function reshapeInfo(z, rings) {
    if (rings.some((g) => g.length < 3)) return { error: "An outline needs at least three corners." };
    if (rings.some(crossesItself) && !outlinesOf(z).some(crossesItself)) return { error: "The outline crosses itself. Move a corner to untangle it." };
    const parts = rings.length > 1 ? rings.map(roundPts) : null, polygon = parts ? joinOutlines(parts) : roundPts(rings[0]);
    const t = nowT(), old = z.polygon, sure = waterReady(boxOf(polygon));
    const an = analyzeArea(polygon, { joined: !!parts, water: sure ? null : (z.water || []).concat(waterOver(polygon)) });
    const was = analyzeArea(old, { joined: !!z.parts, water: z.waterSure ? z.water || [] : null });
    if (an.area < 5000) return { error: "That zone is too small. Outline at least a city block." };
    if (an.waterArea > an.area * 0.95) return { error: "That outline is all water." };
    if (!an.stations.length) return { error: "The outline has to reach within 800 m of a station." };
    if (isDistrict(z) && an.heightCap && !was.heightCap) return { error: "A District can't reach this close to an airport." };
    const fake = { id: "reshape", polygon, stationPts: an.stationPts, center: centroid(parts ? parts.flat() : polygon) };
    touchCache.delete("reshape:protected");
    const protectFrac = protectedFrac(fake, touching(fake, "protected"));
    touchCache.delete("reshape:protected");
    if (protectFrac > 0.8) return { error: "Almost all of that is protected. Leave at least a fifth of it to build on." };
    // land added and given up, in m2
    const a = ringBox(old), b = ringBox(polygon), x0 = Math.min(a[0], b[0]), y0 = Math.min(a[1], b[1]), x1 = Math.max(a[2], b[2]), y1 = Math.max(a[3], b[3]), N = 90;
    const cell = (((x1 - x0) * 111320 * Math.cos(y0 * RAD)) / N) * (((y1 - y0) * 111320) / N);
    let added = 0, removed = 0;
    for (let i = 0; i < N; i++)
      for (let j = 0; j < N; j++) {
        const q = [x0 + ((i + 0.5) * (x1 - x0)) / N, y0 + ((j + 0.5) * (y1 - y0)) / N], o = pointInPolygon(q, old), n = pointInPolygon(q, polygon);
        if (n && !o) added += cell;
        else if (o && !n) removed += cell;
      }
    // buildings left outside, and how much of the built space stays
    const stage = lotStages(z, t);
    let all = 0, stay = 0, gone = 0, edited = 0;
    const count = (fp, st) => {
      if (st <= 0 || lotGone(z, fp)) return;
      const f = lotFloor(z, fp) * st;
      all += f;
      if (!lotOutside(lotRing(z, fp), polygon)) return void (stay += f);
      gone++;
      if (lotEdit(z, fp)) edited++;
    };
    zoneFootprints(z).forEach((fp, i) => count(fp, stage(fp, i)));
    standingLegacy(z, t).forEach((fp) => count(fp, 1));
    const occ = (z.occR || 0) + (z.occJ || 0), built = zoneBuiltNow(z, t);
    let stays = Math.min(built, Math.max(occ, built * (all > 0 ? stay / all : 1)));
    const share = (x) => zoneShare(z.density, x.effArea, x.lines) * airFactor(x, z.density, z.maxHeight);
    const openCap = round100((z.openCap || z.capacity) * (share(an) / Math.max(1e-12, share(was))));
    let capacity = Math.max(TUNING.ZONE_MIN_CAPACITY, Math.ceil(occ / 100) * 100, round100(openCap * (1 - protectFrac)));
    if (added > 1000) capacity = Math.max(capacity, Math.ceil(stays / 100) * 100 + 100); // new land always has room for someone
    else if (built > 0 && zoneDone(z, t)) stays = capacity; // a finished zone that only gives land up stays finished
    const dk = isDistrict(z) ? 2 : 1, cpp = costPerPerson(z.density, z.lines || 1);
    const fee = added < 50 ? 0 : added * dk * (z.model === "build" ? TUNING.HK_DEMOLITION_PER_M2 : TUNING.REZONE_FEE_PER_M2);
    const paid = z.model === "build" ? Math.max(0, capacity - z.capacity) * cpp : 0;
    const refund = z.model === "build" ? Math.max(0, z.capacity - Math.max(capacity, built)) * cpp : 0;
    return { polygon, parts, center: fake.center, an, was, sure, added, removed, gone, edited, stays, openCap, protectFrac, capacity, fee, cost: fee + paid, refund };
  }
  function reshapeZone(zid, rings) {
    const L = state.ledger, z = L && activeZone(L, zid);
    if (!z || !state.ready) return { ok: false };
    const info = reshapeInfo(z, rings), t = nowT();
    if (info.error) return notify(info.error, "error"), { ok: false, error: info.error };
    if (safe(() => api.gameState.getBudget(), Infinity) < info.cost) {
      notify("Not enough money for the new outline (" + money(info.cost) + " needed).", "error");
      return { ok: false };
    }
    const { an, was, polygon } = info, oldPoly = z.polygon, oldCap = z.capacity, built = zoneBuiltNow(z, t), done = built > 0 && zoneDone(z, t);
    // every building as it is now, so none of them jumps when the plan changes
    const towers = zoneFootprints(z), stage = lotStages(z, t), now = new Map();
    towers.forEach((fp, i) => now.set(editKey(fp), { s: stage(fp, i), waiting: waveWaiting(z, fp, t) }));
    stampEdits(z);
    const snapshot = JSON.parse(JSON.stringify(z)), older = snapshot.preshape && snapshot.preshape.snapshot;
    if (older) (delete older.towers), delete older.streets; // laid out again if a save that old is ever loaded
    const legacy = standingLegacy(z, t);
    if (!resizeZone(z, info.capacity, t, "change the outline", info.stays)) return { ok: false };
    if (info.fee > 0) safe(() => api.actions.subtractMoney(Math.round(info.fee)));
    z.spent = (z.spent || 0) + info.fee;
    const seen = z.seen || { stops: (z.stationIds || [z.stationId]).length, lines: z.lines || 1 };
    const demand = safe(() => api.gameState.getDemandData(), null);
    Object.assign(z, {
      polygon,
      parts: info.parts || undefined,
      center: info.center,
      areaM2: an.area,
      effArea: Math.max(1, (z.effArea || was.effArea) + an.effArea - was.effArea),
      lines: Math.max(1, (z.lines || 1) + an.lines - was.lines),
      seen: { stops: Math.max(1, seen.stops + an.stationIds.length - was.stationIds.length), lines: Math.max(1, seen.lines + an.lines - was.lines) },
      stationIds: an.stationIds,
      stationPts: an.stationPts,
      stationId: an.stationIds.includes(z.stationId) ? z.stationId : an.stationIds[0],
      heightCap: an.heightCap || null,
      airports: an.airports || [],
      airHist: an.airHist || [],
      airW: an.airW || 0,
      water: an.water,
      waterSure: info.sure,
      protectFrac: info.protectFrac,
      openCap: info.protectFrac > 0 ? info.openCap : null,
      prewave: undefined, // kept in the snapshot
      preshape: { t, snapshot },
    });
    if (demand) z.pointIds = [...demand.points.values()].filter((p) => !isModPoint(p.id) && pointInPolygon(p.location, polygon)).map((p) => p.id);
    cityChanged();
    const top = towers.find((fp) => fp.lm);
    const stands = (fp) => {
      if (!lotOutside(lotRing(z, fp), polygon)) return true;
      if (z.edits) delete z.edits[editKey(fp)];
      return false;
    };
    if (z.legacy) z.legacy = legacy.filter(stands);
    z.wave = undefined;
    if (!(built > 0)) z.towers = null, zoneFootprints(z); // nothing built yet: lay it out afresh
    else {
      z.towers = towers.filter(stands);
      z.streets = cutLines(z.streets || [], (q) => !pointInPolygon(q, polygon));
      reflowZone(z, zoneUserStreets(z), (q) => pointInPolygon(q, polygon) && !pointInPolygon(q, oldPoly), null, top);
      if (z.towers.some((fp) => now.has(editKey(fp)))) {
        // what stands stays; what was under way or planned, and the new lots, go up as the zone fills
        const pend = z.towers.filter((fp) => { const n = now.get(editKey(fp)); return !n || n.waiting || n.s < 1; });
        for (const fp of z.towers) if (!pend.includes(fp)) leaveWave(fp);
        pend.forEach((fp, i) => {
          const n = now.get(editKey(fp));
          if (!n || !n.waiting || fp.h0 === 0) {
            (fp.h0 = 0), (fp.h1 = fp.height);
            if (n && n.s > 0) fp.s0 = Math.round(n.s * 1000) / 1000;
            else delete fp.s0;
          }
          fp.wi = i;
        });
        if (pend.length || zoneBuiltNow(z, t) < z.capacity) z.wave = { from: zoneBuiltNow(z, t), n: pend.length, t, grow: 1 };
      }
    }
    if (done && z.model !== "build" && info.added > 1000) z.planT = t; // finished before: the new land needs its own permits
    fillZoneGaps(z);
    weightCache.delete(z.id);
    roundCache.delete(z.id);
    mergeCache.clear();
    covered.delete(z.id);
    scheduleScan(300);
    saveLedger();
    emit();
    refreshMap(true);
    notify(z.name + ": outline saved" + (info.cost > 0 ? " for " + money(info.cost) : "") + ". Room for " + fmt(z.capacity) + " people" + (z.capacity !== oldCap ? ", " + (z.capacity > oldCap ? "up" : "down") + " from " + fmt(oldCap) : "") + "." + (info.refund > 0 ? " " + money(info.refund) + " back." : ""), "success");
    return { ok: true, zone: z, info };
  }

  function stopZone(zid) {
    const L = state.ledger;
    const z = L && L.zones[zid];
    if (!z) return;
    // Stop further development; people who already moved in stay.
    const t = nowT();
    if (z.wave) {
      z.towers = (z.towers || []).filter((fp) => !(fp.h0 === 0 && waveWaiting(z, fp, t))); // never started on added land
      for (const fp of z.towers) if (waveWaiting(z, fp, t)) leaveWave(fp);
    }
    z.capacity = Math.max(100, Math.round(Math.max(z.occR + z.occJ, zoneBuiltNow(z, t))));
    if (z.model === "build") {
      z.buildFrom = z.capacity;
      z.buildStartT = t - (demoDays(z) + conDays(z)) * DAY;
    }
    z.built = z.capacity;
    saveLedger();
    emit();
    refreshMap(true);
  }

  // drawing on the map
  let asking = null; // the Ask button waiting for its confirmation
  let airWasShown = false;
  function setDraw(patch) {
    state.draw = Object.assign({}, state.draw, patch);
    asking = null;
    emit();
    refreshDrawLayer();
    if (airShown() !== airWasShown) {
      airWasShown = airShown();
      refreshAir();
    }
    const map = getMap();
    if (map) {
      const drawing = state.draw.phase === "pickDelete" || state.draw.phase === "pickBuilding" || state.draw.phase === "wipe" || state.draw.phase === "pickShape" || state.draw.phase === "station" || state.draw.phase === "shape" || state.draw.phase === "streets" || state.draw.phase === "protect";
      safe(() => (map.getCanvas().style.cursor = drawing ? "crosshair" : ""));
      safe(() => (drawing || state.draw.phase === "reshape" ? map.doubleClickZoom.disable() : map.doubleClickZoom.enable()));
    }
  }
  function startDrawing() {
    if (!state.ready) return notify("Load a game first.");
    setDraw({ phase: "shape", station: null, verts: [], hover: null, proposal: null, rings: stationRings() });
  }
  function stationRings() {
    const rings = [];
    for (const st of zoneStationsAll())
      [400, 800, 1200].forEach((r) => rings.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [circleRing(st.coords, r, 48)] }, properties: { kind: "r" + r } }));
    return rings;
  }
  // ---- editing a zone's outline on the map: d.shape has its rings, d.grab the corner being dragged
  function startPickShape() {
    if (!state.ready || !state.ledger) return notify("Load a game first.");
    setDraw({ phase: "pickShape", zoneId: null, hover: null, verts: [], proposal: null, rings: null });
  }
  function startReshape(zid) {
    const z = state.ledger && activeZone(state.ledger, zid);
    if (!state.ready || !z) return;
    const open = (g) => (g.length > 3 && distM(g[0], g[g.length - 1]) < 0.05 ? g.slice(0, -1) : g).map((q) => q.slice());
    if (state.draw.phase !== "pickShape") flyTo(z.center);
    setDraw({ phase: "reshape", zoneId: z.id, shape: outlinesOf(z).map(open), grab: null, info: null, past: [], hover: null, verts: [], proposal: null, rings: stationRings() });
  }
  const midOf = (g, i) => { const a = g[i], b = g[(i + 1) % g.length]; return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]; };
  // The corner under the pointer, or the middle of a side ({ mid }), which becomes a corner when dragged
  function handleAt(pt) {
    const map = getMap(), d = state.draw;
    if (!map || !pt || !d.shape) return null;
    let best = null, bd = 14;
    const look = (q, h, reach) => { const p = safe(() => map.project(q), null), m = p ? Math.hypot(p.x - pt.x, p.y - pt.y) : Infinity; if (m < reach && m < bd) (bd = m), (best = h); };
    d.shape.forEach((g, r) => g.forEach((q, i) => look(q, { r, i }, 14)));
    if (!best) d.shape.forEach((g, r) => g.forEach((q, i) => look(midOf(g, i), { r, i, mid: true }, 11)));
    return best;
  }
  const copyShape = (sh) => sh.map((g) => g.map((q) => q.slice()));
  function setShape(shape, past) {
    const z = activeZone(state.ledger, state.draw.zoneId);
    setDraw({ shape, past, grab: null, info: past.length && z ? safe(() => reshapeInfo(z, shape), { error: "That outline can't be measured." }) : null });
  }
  function startGrab(e) {
    const d = state.draw;
    if (d.phase !== "reshape" || !e || !e.point || (e.originalEvent && e.originalEvent.button)) return;
    const at = handleAt(e.point);
    if (!at) return; // the map moves as usual
    if (e.preventDefault) e.preventDefault();
    const before = copyShape(d.shape), g = d.shape[at.r];
    if (at.mid) g.splice(at.i + 1, 0, midOf(g, at.i));
    d.grab = { r: at.r, i: at.mid ? at.i + 1 : at.i, before, moved: false };
    const up = () => (window.removeEventListener("mouseup", up), safe(endGrab));
    window.addEventListener("mouseup", up);
  }
  function endGrab() {
    const d = state.draw, b = d.grab;
    if (!b || d.phase !== "reshape") return;
    if (b.moved) return setShape(d.shape, (d.past || []).concat([b.before]));
    d.grab = null;
    d.shape = b.before;
    refreshDrawLayer();
  }
  function saveShape() {
    const d = state.draw;
    if (d.phase === "reshape" && reshapeZone(d.zoneId, d.shape).ok) cancelDrawing();
  }
  function cancelDrawing() {
    const wasStreets = state.draw.phase === "streets" || state.draw.phase === "protect";
    setDraw({ phase: "idle", station: null, verts: [], hover: null, proposal: null, rings: null, zoneId: null, lines: null, erase: false, boxOn: false, box: null, blocks: null, past: null, hoverLine: -1, sel: null, moving: false, ghost: null, shape: null, grab: null, info: null });
    if (wasStreets) refreshMap(true);
  }
  // Drawing streets and protected areas: anywhere on the map, with or without a zone there yet.
  // Zones they touch are laid out again around them; a zone drawn later uses them too.
  function startCityTool(phase, zid) {
    if (!state.ready || !state.ledger) return notify("Load a game first.");
    const z = zid && activeZone(state.ledger, zid);
    if (z) flyTo(z.center);
    const name = phase === "streets" ? "userStreets" : "protected";
    if (phase === "streets") loadRoads(); // for closing the city's own
    setDraw({ phase, erase: false, boxOn: false, box: null, blocks: null, past: null, hoverLine: -1, hoverRoad: null, closed: cityList("closedRoads").slice(), grid: phase === "streets" ? liveZones(state.ledger).flatMap(gridOf) : null, zoneId: z ? z.id : null, lines: cityList(name).map((x) => x.pts.map((q) => q.slice())), verts: [], hover: null, proposal: null, rings: null });
    refreshMap(true);
  }
  const startStreets = (zid) => startCityTool("streets", zid);
  const startProtect = (zid) => startCityTool("protect", zid);
  function finishStreet() {
    const d = state.draw;
    if (d.phase !== "streets") return;
    setDraw({ lines: d.verts.length >= 2 ? d.lines.concat([d.verts]) : d.lines, verts: [], hover: null });
  }
  function finishArea() {
    const d = state.draw;
    if (d.phase !== "protect") return;
    setDraw({ lines: d.verts.length >= 3 ? d.lines.concat([d.verts]) : d.lines, verts: [], hover: null });
  }
  const roundPts = (pts) => pts.map((q) => [Math.round(q[0] * 1e6) / 1e6, Math.round(q[1] * 1e6) / 1e6]);
  function keepTimes(old, pts, t) {
    // unchanged drawings keep when they were made (loading an earlier save drops later ones)
    const when = new Map(old.map((x) => [JSON.stringify(x.pts), x.t]));
    return pts.map((p) => ({ pts: p, t: when.has(JSON.stringify(p)) ? when.get(JSON.stringify(p)) : t }));
  }
  const segsOf = (lines) => { const out = []; for (const l of lines) for (let i = 1; i < l.length; i++) out.push([l[i - 1], l[i]]); return out; };
  const nearLines = (segs, m) => {
    if (!segs.length) return () => false;
    const kx = 111320 * Math.cos(segs[0][0][1] * RAD);
    return (q) => segs.some(([a, b]) => segDistance(q, a, b, kx, 111320).d < m);
  };
  // Streets or protected areas changed: only the ground they touch does. Buildings a new street crosses
  // are trimmed to its edge (or go, if too little is left), and freed land is built on. Everything else,
  // edited buildings included, stays exactly as it is. Returns the edited buildings that had to go.
  // roadsWere: { shut, opened } are the city streets just closed and reopened, as road pieces.
  // freed: rings of land that can be built on again, or a test for it. top: the signature tower, if it just went.
  function reflowZone(z, was, freed, roadsWere, sig) {
    const isFreed = typeof freed === "function" ? freed : freed && freed.length ? (q) => inAnyRing(q, freed) : null;
    if (!z.towers || layoutStale(z)) return (z.towers = null), zoneFootprints(z), [];
    if ((z.layout || 0) < LAYOUT_VERSION) fillZone(z);
    const now = zoneUserStreets(z), id = (l) => JSON.stringify(l);
    const had = new Set(was.map(id)), has = new Set(now.map(id));
    const added = segsOf(now.filter((l) => !had.has(id(l)))), gone = segsOf(was.filter((l) => !has.has(id(l))));
    if (roadsWere) added.push(...roadsWere.opened), gone.push(...roadsWere.shut);
    const kx = 111320 * Math.cos(z.polygon[0][1] * RAD), onOld = nearLines(segsOf(was), 2);
    // generated streets stay, except where a new one runs along them
    const made = (z.streets || []).filter((l) => !l.every(onOld) || !l.slice(1).every((q, i) => onOld([(q[0] + l[i][0]) / 2, (q[1] + l[i][1]) / 2])));
    const kept = [], off = new Set(((roadsWere && roadsWere.off) || []).map(id));
    for (const l of made.concat((roadsWere && roadsWere.back) || [])) {
      if (off.has(id(l))) continue;
      const an = Math.atan2((l[l.length - 1][1] - l[0][1]) * 111320, (l[l.length - 1][0] - l[0][0]) * kx);
      const along = (roadsWere && roadsWere.back && roadsWere.back.includes(l) ? [] : added).filter(([a, b]) => Math.abs(Math.sin(Math.atan2((b[1] - a[1]) * 111320, (b[0] - a[0]) * kx) - an)) < 0.5);
      kept.push(...(along.length ? cutLines([l], nearLines(along, 25)) : [l]));
    }
    if (isFreed) kept.push(...cutLines(planStreets(z, z.polygon, roadSegmentsFor(z.polygon), kx, 111320), (q) => !isFreed(q)));
    z.streets = clipLines(z, kept.concat(now));
    const line = nearLines(added.concat(gone), 60);
    const near = (q) => line(q) || !!(isFreed && isFreed(q));
    const top = sig || z.towers.find((t) => t.lm);
    const lost = fillZone(z, { near, cut: added, widen: gone.length > 0 });
    if (!lost) return (z.towers = null), zoneFootprints(z), [];
    // the signature tower stood in the way: the tallest tower wide enough takes over
    if (top && !z.towers.some((t) => t.lm)) {
      const wide = (t) => Math.min(distM(t.ring[0], t.ring[1]), distM(t.ring[1], t.ring[2])) >= Math.max(TOWER_MIN_WIDTH_M, top.height / LANDMARK_SLENDER);
      const next = z.towers.filter((t) => !lotEdit(z, t) && wide(t) && Math.min(...t.ring.map((q) => zoneAirAt(z, q))) >= top.height).sort((a, b) => b.height - a.height)[0];
      if (next) z.towers[z.towers.indexOf(next)] = Object.assign({}, next, { height: top.height, lm: top.lm });
    }
    movedOut(z);
    stampEdits(z);
    return lost;
  }
  // An earlier save was loaded: streets drawn or removed after it are undone, and so is the ground there.
  function rewindStreets() {
    const L = state.ledger, was = state.rewound;
    state.rewound = null;
    if (!L || !was || !(was.streets.length || was.roads.length)) return;
    for (const z of liveZones(L)) {
      const drawn = was.streets.filter((l) => lineTouches(l, z.polygon)), back = was.roads.filter((c) => lineTouches(c.pts, z.polygon));
      if (!z.towers || !(drawn.length || back.length)) continue;
      reflowZone(z, zoneUserStreets(z).concat(drawn), null, { shut: [], opened: segsOf(back.map((c) => c.pts)), back: back.filter((c) => c.gen).map((c) => c.pts) });
    }
    saveLedger();
    refreshMap(true);
  }
  const lostNote = (n) => (n ? " " + n + (n === 1 ? " edited building was" : " edited buildings were") + " in the way and had to go." : "");
  function saveStreets() {
    finishStreet();
    const d = state.draw;
    const L = state.ledger;
    if (!L) return cancelDrawing();
    const t = nowT();
    const before = new Map(liveZones(L).map((z) => [z.id, zoneUserStreets(z)]));
    L.userStreets = keepTimes(L.userStreets || [], d.lines.filter((l) => l.length >= 2).map(roundPts), t);
    const cid = (c) => JSON.stringify(c.pts), wasShut = L.closedRoads || [], nowShut = d.closed || [];
    const oldIds = new Set(wasShut.map(cid)), newIds = new Set(nowShut.map(cid));
    const shut = nowShut.filter((c) => !oldIds.has(cid(c))), opened = wasShut.filter((c) => !newIds.has(cid(c)));
    L.closedRoads = nowShut.map((c) => ({ pts: c.pts, w: c.w, gen: c.gen, t: c.t != null ? c.t : t }));
    cityChanged();
    const redone = [];
    let lost = 0;
    const here = (z, list) => segsOf(list.map((c) => c.pts).filter((p) => outlinesOf(z).some((o) => lineTouches(p, o))));
    for (const z of liveZones(L))
      if (JSON.stringify(zoneUserStreets(z)) !== JSON.stringify(before.get(z.id)) || here(z, shut.concat(opened)).length) {
        lost += reflowZone(z, before.get(z.id), null, { shut: here(z, shut), opened: here(z, opened), off: shut.filter((c) => c.gen).map((c) => c.pts), back: opened.filter((c) => c.gen && lineTouches(c.pts, z.polygon)).map((c) => c.pts) }).length;
        redone.push(z.name);
      }
    saveLedger();
    cancelDrawing();
    notify(L.userStreets.length + (L.userStreets.length === 1 ? " street" : " streets") + " saved" + (L.closedRoads.length ? ", " + L.closedRoads.length + " removed" : "") + (redone.length ? "; " + "buildings along them adjusted in " + redone.join(", ") + "." + lostNote(lost) : ". Zones you draw over them will use them."));
  }
  function saveProtected() {
    finishArea();
    const d = state.draw;
    const L = state.ledger;
    if (!L) return cancelDrawing();
    const next = keepTimes(L.protected || [], d.lines.filter((a) => a.length >= 3).map(roundPts), nowT());
    const notes = applyProtected(next);
    if (!notes) return;
    cancelDrawing();
    notify(L.protected.length + (L.protected.length === 1 ? " protected area" : " protected areas") + (notes.length ? ". " + notes.join("; ") + "." : ". Zones drawn over them will leave them alone."));
  }
  // Remove one protected area (from the delete tool): the zones over it get that land back.
  function deleteProtected(i) {
    const L = state.ledger;
    if (!L || !L.protected || !L.protected[i]) return false;
    const notes = applyProtected(L.protected.filter((x, j) => j !== i));
    if (!notes) return false;
    deleteAsk = null;
    if (state.draw.phase === "pickDelete") setDraw({ phase: "idle", zoneId: null, hover: null });
    refreshDrawLayer();
    refreshMap(true);
    notify("Protected area removed" + (notes.length ? ". " + notes.join("; ") + "." : ". New buildings can go up there again."));
    return true;
  }
  // Use a new list of protected areas, resizing every zone it touches. Returns notes, or false
  // (and changes nothing) when a zone would be all protected or the money isn't there.
  function applyProtected(next) {
    const L = state.ledger;
    const t = nowT();
    // work out each zone's new room first, so nothing changes if one can't be done
    const prev = L.protected, left = new Set(next.map((x) => JSON.stringify(x.pts)));
    const freed = (prev || []).map((x) => x.pts).filter((p) => !left.has(JSON.stringify(p)));
    L.protected = next;
    cityChanged();
    const plan = [];
    let cost = 0;
    for (const z of liveZones(L)) {
      const frac = protectedFrac(z, zoneProtected(z));
      if (Math.abs(frac - (z.protectFrac || 0)) < 1e-6 && !(frac === 0 && z.protectFrac)) continue;
      if (frac > 0.8) {
        L.protected = prev;
        cityChanged();
        return notify(z.name + " would be almost all protected. Leave at least a fifth of it to build on.", "error");
      }
      const openCap = z.openCap || round100(z.capacity / Math.max(0.2, 1 - (z.protectFrac || 0)));
      // never below what is already built: protecting land doesn't knock anything down
      const want = Math.max(Math.ceil(zoneBuiltNow(z, t) / 100) * 100, round100(openCap * (1 - frac)));
      if (z.model === "build" && want > z.capacity) cost += (want - z.capacity) * costPerPerson(z.density, z.lines || 1);
      plan.push({ z, frac, openCap, want });
    }
    if (cost > 0 && safe(() => api.gameState.getBudget(), Infinity) < cost) {
      L.protected = prev;
      cityChanged();
      return notify("Not enough money to build on that land again (" + money(cost) + " needed).", "error");
    }
    const notes = [];
    for (const { z, frac, openCap, want } of plan) {
      const oldCap = z.capacity;
      z.openCap = openCap;
      const r = resizeZone(z, want, t, "build on that land again");
      z.protectFrac = frac;
      const lost = reflowZone(z, zoneUserStreets(z), freed).length;
      if (lost) notes.push(lost + (lost === 1 ? " edited building was" : " edited buildings were") + " on that land and had to go");
      if (r) notes.push(z.name + " room " + fmt(oldCap) + " \u2192 " + fmt(r.cap) + (r.paid ? " (" + money(r.paid) + ")" : r.refund ? " (" + money(r.refund) + " back)" : ""));
    }
    saveLedger();
    return notes;
  }
  function finishShape() {
    const d = state.draw;
    if (d.phase !== "shape" || d.verts.length < 3) return;
    const p = zoneProposal(d.verts);
    if (p.error) {
      notify(p.error, "error");
      return;
    }
    if (p.areaM2 < 5000) {
      notify("That zone is too small. Outline at least a city block.", "error");
      return;
    }
    setDraw({ phase: "confirm", proposal: p, hover: null });
  }
  function onMapClick(e) {
    const d = state.draw;
    if (d.phase === "pickBuilding" && e && e.lngLat) {
      if (d.moving && selectedBuilding()) {
        const why = moveBuilding(d.sel.zoneId, d.sel.key, [e.lngLat.lng, e.lngLat.lat]);
        if (why) return notify(why);
        setDraw({ moving: false, ghost: null, hover: null });
        return refreshDrawLayer();
      }
      const b = buildingAt([e.lngLat.lng, e.lngLat.lat]);
      if (!b) return notify("Click on one of the mod's buildings.");
      setDraw({ sel: b, moving: false, ghost: null });
      return refreshDrawLayer();
    }
    if (d.phase === "wipe") {
      if (!e || !e.lngLat || (d.boxT && Date.now() - d.boxT < 250)) return; // the end of a box
      return wipe(wipeHits(null, [e.lngLat.lng, e.lngLat.lat]));
    }
    if (d.phase === "pickDelete" && e && e.lngLat) {
      const id = pickAt([e.lngLat.lng, e.lngLat.lat]);
      if (!id) return notify("Click inside a zone or a protected area.");
      setDraw({ zoneId: id });
      return refreshDrawLayer();
    }
    if (d.phase === "pickShape" && e && e.lngLat) {
      const id = pickAt([e.lngLat.lng, e.lngLat.lat], true);
      return id ? startReshape(id) : notify("Click inside a zone.");
    }
    if (d.phase === "idle" || d.phase === "confirm" || d.phase === "reshape" || !e || !e.lngLat) return;
    const loc = [e.lngLat.lng, e.lngLat.lat];
    if (d.phase === "streets" && d.erase) {
      if (d.boxT && Date.now() - d.boxT < 250) return; // the end of a box
      const i = lineAt(d.lines, loc, e.point);
      if (i < 0) return toggleCityBlock(loc, e.point);
      setDraw({ lines: d.lines.filter((_, j) => j !== i), hover: null, past: erasePast() });
      return refreshDrawLayer();
    }
    if (d.phase === "streets" || d.phase === "protect") {
      const last = d.verts[d.verts.length - 1];
      if (last && distM(last, loc) < 3) return;
      setDraw({ verts: d.verts.concat([loc]) });
      return;
    }
    if (d.phase === "shape") {
      const v = loc;
      const last = d.verts[d.verts.length - 1];
      if (last && distM(last, v) < 3) return; // the second click of a double-click
      setDraw({ verts: d.verts.concat([v]) });
    }
  }
  // the drawn street nearest a click, within about 12 px (or 15 m without a map)
  function clickReach(loc, px) {
    // 12 screen pixels, in metres
    const map = getMap(), q = map && px && map.unproject && safe(() => map.unproject([px.x + 12, px.y]), null);
    return q ? Math.max(3, Math.abs(q.lng - loc[0]) * 111320 * Math.cos(loc[1] * RAD)) : 15;
  }
  // Erasing: the city's street at loc. One already closed is reopened by a click.
  function cityBlockHere(loc, px) {
    const b = cityBlockAt(loc, clickReach(loc, px));
    return b;
  }
  // The streets the mod laid out in zones (not the player's), except those removed in this edit
  function gridStreets() {
    const d = state.draw, off = new Set((d.closed || []).filter((c) => c.gen).map((c) => JSON.stringify(c.pts)));
    return (d.grid || []).filter((l) => !off.has(JSON.stringify(l)));
  }
  function gridOf(z) {
    const mine = nearLines(segsOf(zoneUserStreets(z)), 2);
    return (z.streets || []).filter((l) => !l.every(mine) || !l.slice(1).every((q, i) => mine([(q[0] + l[i][0]) / 2, (q[1] + l[i][1]) / 2])));
  }
  const offLine = (loc, l) => Math.min(...segsOf([l]).map(([a, b]) => segDistance(loc, a, b, 111320 * Math.cos(loc[1] * RAD), 111320).d));
  // the generated street or city block at loc, whichever is closer: { g: index in grid or -1, b: block or null }
  function streetHere(grid, loc, px) {
    const g = lineAt(grid, loc, px), b = cityBlockHere(loc, px);
    return g >= 0 && (!b || offLine(loc, grid[g]) <= offLine(loc, b.pts)) ? { g, b: null } : { g: -1, b };
  }
  // Undo while erasing: what was there before each click or box
  const erasePast = () => (state.draw.past || []).concat([{ lines: state.draw.lines, closed: state.draw.closed }]);
  // Erasing with a box: drag over the map and every street with at least half its length inside goes.
  function startBox(e) {
    const d = state.draw;
    if (!((d.phase === "streets" && d.erase) || d.phase === "wipe") || !d.boxOn || !e || !e.point || (e.originalEvent && e.originalEvent.button)) return;
    if (e.preventDefault) e.preventDefault(); // the map stays put
    d.box = { a: e.point, b: e.point, ring: null, hits: null };
    const up = () => (window.removeEventListener("mouseup", up), safe(endBox));
    window.addEventListener("mouseup", up);
  }
  const BOX_MAX = 1000; // streets one box can take (the message in endBox says so too)
  function moveBox(point) {
    const map = getMap(), d = state.draw, { a } = d.box;
    d.box.b = point;
    if (Math.hypot(point.x - a.x, point.y - a.y) < 5) return void (d.box.ring = d.box.hits = null);
    const ring = [[a.x, a.y], [point.x, a.y], [point.x, point.y], [a.x, point.y]].map((q) => safe(() => map.unproject(q), null));
    if (ring.some((q) => !q)) return;
    d.box.ring = ring.map((q) => [q.lng, q.lat]);
    if (d.phase === "wipe") return void (d.box.hits = wipeHits(d.box.ring));
    const [x0, y0, x1, y1] = ringBox(d.box.ring);
    const inside = (l) => {
      const b = ringBox(l);
      if (b[2] < x0 || b[0] > x1 || b[3] < y0 || b[1] > y1) return false;
      let all = 0, hit = 0;
      for (const [p, q] of segsOf([l])) {
        const m = distM(p, q), n = Math.max(1, Math.ceil(m / 5));
        for (let k = 0; k < n; k++) if (pointInPolygon([p[0] + ((q[0] - p[0]) * (k + 0.5)) / n, p[1] + ((q[1] - p[1]) * (k + 0.5)) / n], d.box.ring)) hit += m / n;
        all += m;
      }
      return all > 0 && hit >= all / 2;
    };
    if (!d.blocks) d.blocks = new Map();
    const near = blocksNear([x0, y0, x1, y1], d.blocks, BOX_MAX * 3);
    if (!near) return void (d.box.hits = { lines: [], grid: [], blocks: [], many: true });
    const shut = new Set();
    for (const c of d.closed || []) for (const [p, q] of segsOf([c.pts])) shut.add(roadKey(p, q));
    d.box.hits = {
      lines: d.lines.filter(inside),
      grid: gridStreets().filter(inside),
      blocks: near.filter((b) => inside(b.pts) && !segsOf([b.pts]).some(([p, q]) => shut.has(roadKey(p, q)))),
    };
  }
  function endBox() {
    const d = state.draw, box = d.box;
    if (!box) return;
    d.box = null;
    if (!box.ring) return refreshDrawLayer(); // no drag: the click that follows takes one street
    d.boxT = Date.now();
    if (d.phase === "wipe") return wipe(box.hits);
    const { lines, grid, blocks } = box.hits || { lines: [], grid: [], blocks: [] };
    if ((box.hits && box.hits.many) || lines.length + grid.length + blocks.length > BOX_MAX) {
      refreshDrawLayer();
      return notify("That box covers too many streets (1,000 at most). Drag a smaller one.");
    }
    if (!(lines.length + grid.length + blocks.length)) {
      refreshDrawLayer();
      return notify("No streets in that box. A street counts when at least half of it is inside.");
    }
    setDraw({
      lines: d.lines.filter((l) => !lines.includes(l)),
      closed: (d.closed || []).concat(grid.map((l) => ({ pts: l, w: 6, gen: 1 })), blocks),
      hoverLine: -1,
      hoverRoad: null,
      past: erasePast(),
    });
    refreshMap(true);
  }
  // ---- wiping buildings: a box takes every building whose middle is inside, the mod's and the city's
  const WIPE_MAX = 5000;
  let cityB = { key: "", list: [] };
  function cityBuildings() { // the city's buildings on screen, wiped ones included: { id, rings }
    const map = getMap(), key = safe(() => { const c = map.getCenter(); return [c.lng, c.lat, map.getZoom(), map.getPitch(), map.getBearing()].join(); }, "");
    if (key && cityB.key === key && Date.now() - cityB.at < 3000) return cityB.list;
    const byId = new Map(), dup = new Set();
    for (const f of safe(() => map.querySourceFeatures("general-tiles", { sourceLayer: "buildings" }), []) || []) {
      const id = f.properties && f.properties.id, g = f.geometry;
      if (id == null || !g) continue;
      for (const pg of g.type === "Polygon" ? [g.coordinates] : g.type === "MultiPolygon" ? g.coordinates : []) {
        const ring = pg[0], k = ring && id + ":" + ring.length + ":" + ring[0];
        if (!ring || ring.length < 3 || dup.has(k)) continue;
        dup.add(k);
        (byId.get(id) || byId.set(id, { id, rings: [] }).get(id)).rings.push(ring);
      }
    }
    for (const b of byId.values()) { const [x0, y0, x1, y1] = ringBox(b.rings.flat()); b.mid = [(x0 + x1) / 2, (y0 + y1) / 2]; }
    cityB = { key, at: Date.now(), list: [...byId.values()] };
    return cityB.list;
  }
  const lotsNow = () => liveZones(state.ledger).flatMap((z) => editableLots(z, nowT()).map((fp) => ({ z, fp, ring: lotRing(z, fp), gone: lotGone(z, fp) })));
  // what a box (ring) or a click (loc) takes: { lots, city }. Bringing back, only removed ones count.
  function wipeHits(ring, loc) {
    const back = !!state.draw.back, gone = wipedSet(), hid = new Set((hiddenIds || []).map(String));
    const lots = lotsNow().filter((l) => l.gone === back && (loc ? pointInPolygon(loc, l.ring) : pointInPolygon(lotCenter(l.ring), ring)));
    const city = loc && lots.length ? [] : cityBuildings().filter((b) => gone.has(String(b.id)) === back && (loc ? b.rings.some((r) => pointInPolygon(loc, r)) : pointInPolygon(b.mid, ring)));
    return { lots, city: city.filter((b) => back || !hid.has(String(b.id))) };
  }
  function wipe(hits) {
    const L = state.ledger, back = !!state.draw.back;
    if (!L || !hits) return refreshDrawLayer();
    const n = hits.lots.length + hits.city.length;
    if (!n) {
      refreshDrawLayer();
      return notify(back ? "No removed buildings there." : "No buildings there. If the map isn't showing any, zoom in.");
    }
    if (n > WIPE_MAX) {
      refreshDrawLayer();
      return notify("That box covers too many buildings (5,000 at most). Drag a smaller one.");
    }
    const past = (state.draw.past || []).concat([{ wiped: L.wiped, edits: new Map([...new Set(hits.lots.map((l) => l.z))].map((z) => [z.id, z.edits])) }]);
    if (back) {
      const ids = new Set(hits.city.map((b) => String(b.id)));
      if (ids.size) L.wiped = cityList("wiped").filter((x) => !ids.has(String(x.id)));
    } else {
      // what stood where a wiped lot is now would come back into view: that goes as well
      const boxes = hits.lots.map((l) => ({ ring: l.ring, b: ringBox(l.ring) }));
      const on = (q) => boxes.some(({ ring, b }) => q[0] >= b[0] && q[0] <= b[2] && q[1] >= b[1] && q[1] <= b[3] && pointInPolygon(q, ring));
      const had = wipedSet(), t = nowT(), add = new Map(hits.city.map((b) => [String(b.id), b.id]));
      if (boxes.length) for (const b of cityBuildings()) if (!add.has(String(b.id)) && (on(b.mid) || b.rings.some((r) => r.some(on)))) add.set(String(b.id), b.id);
      L.wiped = cityList("wiped").concat([...add].filter(([k]) => !had.has(k)).map(([, id]) => ({ id, t })));
    }
    for (const { z, fp } of hits.lots) editLot(z, editKey(fp), { gone: !back });
    setDraw({ past, hover: null });
    wipeDone();
  }
  function wipeDone() {
    saveLedgerSoon();
    emit();
    refreshMap(true);
    refreshDrawLayer();
  }
  function undoWipe() {
    const L = state.ledger, past = state.draw.past || [], was = past[past.length - 1];
    if (!was || !L) return;
    L.wiped = was.wiped || [];
    for (const [id, edits] of was.edits) {
      const z = L.zones[id];
      if (!z) continue;
      if (edits) z.edits = edits;
      else delete z.edits;
      footprintsChanged(z);
    }
    setDraw({ past: past.slice(0, -1), hover: null });
    wipeDone();
  }
  function startWipe() {
    if (!state.ready || !state.ledger) return notify("Load a game first.");
    setDraw({ phase: "wipe", back: false, boxOn: true, box: null, past: null, hover: null, sel: null, zoneId: null, verts: [], proposal: null, rings: null });
    refreshDrawLayer();
  }
  function toggleCityBlock(loc, px) {
    const d = state.draw, grid = gridStreets(), { g, b } = streetHere(grid, loc, px), off = (d.closed || []).filter((c) => c.gen), oi = g < 0 ? lineAt(off.map((c) => c.pts), loc, px) : -1, o = oi >= 0 && (!b || offLine(loc, off[oi].pts) <= offLine(loc, b.pts)) ? oi : -1;
    if (g >= 0 || o >= 0) {
      setDraw({ closed: g >= 0 ? (d.closed || []).concat([{ pts: grid[g], w: 6, gen: 1 }]) : d.closed.filter((c) => c !== off[o]), past: erasePast() });
      return refreshDrawLayer();
    }
    if (!b) return notify(roads.index ? "Click a street to remove it." : "Click one of your streets to erase it. The city's streets could not be read.");
    const keys = new Set();
    for (let i = 1; i < b.pts.length; i++) keys.add(roadKey(b.pts[i - 1], b.pts[i]));
    const isIt = (c) => c.pts.some((q, i) => i && keys.has(roadKey(c.pts[i - 1], q)));
    const closed = d.closed || [];
    setDraw({ closed: closed.some(isIt) ? closed.filter((c) => !isIt(c)) : closed.concat([{ pts: b.pts, w: b.w }]), past: erasePast() });
    refreshMap(true);
    refreshDrawLayer();
  }
  function lineAt(lines, loc, px) {
    const lat0 = loc[1], kx = 111320 * Math.cos(lat0 * RAD), ky = 111320, tol = clickReach(loc, px);
    let best = -1, bd = tol;
    lines.forEach((l, i) => {
      for (let k = 1; k < l.length; k++) {
        const dd = segDistance(loc, l[k - 1], l[k], kx, ky).d;
        if (dd < bd) ((bd = dd), (best = i));
      }
    });
    return best;
  }
  function undoPoint() {
    const d = state.draw;
    if (d.phase === "wipe") return undoWipe();
    if (d.phase === "reshape") {
      const past = d.past || [];
      return past.length && !d.grab ? setShape(past[past.length - 1], past.slice(0, -1)) : undefined;
    }
    if (d.erase) {
      const past = d.past || [];
      if (!past.length) return;
      setDraw(Object.assign({}, past[past.length - 1], { past: past.slice(0, -1), hoverLine: -1, hoverRoad: null }));
      return refreshMap(true);
    }
    if (d.phase === "shape" && d.verts.length) setDraw({ verts: d.verts.slice(0, -1) });
    if (d.phase === "streets" || d.phase === "protect") {
      if (d.verts.length) setDraw({ verts: d.verts.slice(0, -1) });
      else if (d.lines.length) setDraw({ lines: d.lines.slice(0, -1), verts: d.lines[d.lines.length - 1].slice(0, -1) }); // reopen the last street
    }
  }
  function onMapContextMenu(e) {
    if (state.draw.phase === "reshape") {
      const d = state.draw, at = e && handleAt(e.point);
      if (!at || at.mid || d.grab) return;
      if (e.preventDefault) e.preventDefault();
      if (d.shape[at.r].length <= 3) return notify("An outline needs at least three corners.");
      const shape = copyShape(d.shape);
      shape[at.r].splice(at.i, 1);
      return setShape(shape, (d.past || []).concat([copyShape(d.shape)]));
    }
    if (state.draw.phase !== "shape" && state.draw.phase !== "streets" && state.draw.phase !== "protect") return;
    if (e && e.preventDefault) e.preventDefault();
    if (e && e.originalEvent && e.originalEvent.preventDefault) e.originalEvent.preventDefault();
    undoPoint();
  }
  function onMapDblClick(e) {
    if (state.draw.phase !== "shape" && state.draw.phase !== "streets" && state.draw.phase !== "protect") return;
    if (e && e.preventDefault) e.preventDefault();
    if (state.draw.phase === "streets") return finishStreet();
    if (state.draw.phase === "protect") return finishArea();
    finishShape();
  }
  function onMapMove(e) {
    if (state.draw.phase === "pickBuilding" && e && e.lngLat) {
      if (state.draw.moving) {
        state.draw.ghost = [e.lngLat.lng, e.lngLat.lat];
        return refreshDrawLayer();
      }
      const b = buildingAt([e.lngLat.lng, e.lngLat.lat]), k = b ? b.zoneId + "/" + b.key : null;
      if (k !== state.draw.hover) ((state.draw.hover = k), refreshDrawLayer());
      return;
    }
    if (state.draw.phase === "reshape") {
      const d = state.draw;
      if (d.grab && e && e.lngLat) {
        d.shape[d.grab.r][d.grab.i] = [e.lngLat.lng, e.lngLat.lat];
        d.grab.moved = true;
        return refreshDrawLayer();
      }
      const at = e && handleAt(e.point), map = getMap();
      safe(() => (map.getCanvas().style.cursor = at ? "pointer" : ""));
      return;
    }
    if ((state.draw.phase === "pickDelete" || state.draw.phase === "pickShape") && e && e.lngLat) {
      const id = pickAt([e.lngLat.lng, e.lngLat.lat], state.draw.phase === "pickShape");
      if (id !== state.draw.hover) ((state.draw.hover = id), refreshDrawLayer());
      return;
    }
    if (state.draw.box) {
      if (e && e.point) (moveBox(e.point), refreshDrawLayer());
      return;
    }
    if (state.draw.phase === "streets" && state.draw.erase && e && e.lngLat) {
      const i = lineAt(state.draw.lines, [e.lngLat.lng, e.lngLat.lat], e.point);
      const at = [e.lngLat.lng, e.lngLat.lat], grid = i < 0 ? gridStreets() : [], hit = i < 0 ? streetHere(grid, at, e.point) : null, b = !hit ? null : hit.g >= 0 ? { pts: grid[hit.g] } : hit.b, k = b ? b.pts.join() : "";
      if (i !== state.draw.hoverLine || k !== (state.draw.hoverRoad ? state.draw.hoverRoad.join() : "")) ((state.draw.hoverLine = i), (state.draw.hoverRoad = b && b.pts), refreshDrawLayer());
      return;
    }
    if ((state.draw.phase !== "shape" && state.draw.phase !== "streets" && state.draw.phase !== "protect") || !e || !e.lngLat) return;
    state.draw.hover = [e.lngLat.lng, e.lngLat.lat];
    refreshDrawLayer();
  }

  // ---------------------------------------------------------------- map layers
  function getMap() {
    return mapRef || safe(() => api.utils.getMap(), null);
  }
  const isDark = () => safe(() => api.ui.getResolvedTheme(), "dark") === "dark";
  const landColor = () => mapColors().background || (isDark() ? "#02040a" : "#f2f2f2");
  const closedColor = () => ["to-color", ["coalesce", ["get", "c"], landColor()]];
  const mapColors = () => safe(() => api.gameState.getMapColors(isDark()), null) || {};

  function sitesData() {
    const features = [];
    const L = state.ledger;
    const t = nowT();
    if (L && state.settings.organic)
      for (const site of Object.values(L.sites)) {
        const total = site.residents + site.jobs;
        if (total <= 0 && !site.live) continue;
        features.push({ type: "Feature", geometry: { type: "Point", coordinates: site.location }, properties: { name: site.name, total, status: STATUS_CODE[siteStatus(site, t)] } });
      }
    return { type: "FeatureCollection", features };
  }
  function zonesData() {
    const features = [];
    const L = state.ledger;
    const t = nowT();
    if (L)
      for (const z of liveZones(L)) {
        const stage = zoneStage(z, t).key;
        const builtFrac = z.capacity ? zoneBuiltNow(z, t) / z.capacity : 1;
        for (const ring of outlinesOf(z)) features.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [closeRing(ring)] }, properties: { name: z.name, stage, built: builtFrac } });
      }
    if (L && state.draw.phase !== "protect") for (const a of L.protected || []) features.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [closeRing(a.pts)] }, properties: { kind: "protected" } });
    return { type: "FeatureCollection", features };
  }
  function buildingsData() {
    const features = [];
    const L = state.ledger;
    const t = nowT();
    if (L)
      for (const z of liveZones(L)) {
        const fps = zoneFootprints(z), stage = lotStages(z, t);
        for (const o of standingLegacy(z, t))
          if (!lotGone(z, o)) for (const pt of towerMassing(o.ring, lotH(z, o), 0, o.lm, lotOv(z, o))) features.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [pt.ring].concat(pt.holes || []) }, properties: { base: Math.round(pt.base * 10) / 10, height: Math.round(pt.top * 10) / 10, k: pt.k, done: 1 } });
        fps.forEach((fp, i) => {
          const local = stage(fp, i);
          if (local <= 0 || lotGone(z, fp)) return;
          const ov = lotOv(z, fp);
          const H = lotH(z, fp);
          const parts = local >= 1 ? towerMassing(fp.ring, H, 0, fp.lm, ov) : constructionMassing(fp.ring, H, Math.max(3, H * local), fp.lm, ov);
          for (const pt of parts) features.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [pt.ring].concat(pt.holes || []) }, properties: { base: Math.round(pt.base * 10) / 10, height: Math.round(pt.top * 10) / 10, k: pt.k, done: local >= 1 ? 1 : 0 } });
        });
      }
    return { type: "FeatureCollection", features };
  }
  // Closed city streets, painted in the land's colour. Ends stop short of the streets still open there.
  // The game shades some ground (shops, offices, parks), so plain land colour would leave a dark strip there.
  // The shade can only be read while it is on screen; what was read is kept until the palette changes.
  // A few hundred spots are read at a time, so a big box does not hold up the game.
  const GROUND_BATCH = 400;
  const ground = { key: "", at: new Map(), missing: false, left: GROUND_BATCH, more: false, timer: null };
  function groundAt(q) {
    const id = q[0].toFixed(5) + "," + q[1].toFixed(5);
    if (ground.at.has(id)) return ground.at.get(id);
    ground.missing = true;
    if (ground.left <= 0) return (ground.more = true), null;
    const map = getMap(), px = ground.layers.length ? safe(() => map.project(q), null) : null, cv = px && safe(() => map.getCanvas(), null);
    if (!cv || px.x < 0 || px.y < 0 || px.x > cv.clientWidth || px.y > cv.clientHeight) return null;
    ground.left--;
    const f = (safe(() => map.queryRenderedFeatures([px.x, px.y], { layers: ground.layers }), null) || [])[0];
    const kind = f && f.layer && f.layer.type, pt = f && f.layer && f.layer.paint, col = pt && pt[kind + "-color"], o = pt && pt[kind + "-opacity"];
    const g = col ? { c: kind === "fill-extrusion" ? litColor(col) : String(col), o: typeof o === "number" ? o : 1 } : null;
    ground.at.set(id, g);
    return g;
  }
  // The map lights this ground like the top of a building, so it looks brighter than its palette colour
  function litColor(col) {
    let c = null;
    if (typeof col === "object" && typeof col.r === "number") c = [col.r, col.g, col.b].map((v) => v / (col.a || 1));
    else {
      const t = String(col), hex = /^#([0-9a-f]{6})/i.exec(t), rgb = /^rgba?\(([^)]+)\)/i.exec(t);
      if (hex) c = [0, 2, 4].map((i) => parseInt(hex[1].substr(i, 2), 16) / 255);
      else if (rgb) c = rgb[1].split(/[,\s/]+/).slice(0, 3).map((v) => parseFloat(v) / 255);
    }
    if (!c || c.some((v) => !(v >= 0))) return String(col);
    const light = safe(() => getMap().getLight(), null) || {}, k = typeof light.intensity === "number" ? light.intensity : 0.5, pos = Array.isArray(light.position) ? light.position : [1.15, 210, 30];
    const lm = /^rgba?\(([^)]+)\)/i.exec(String(light.color || "")), lc = lm ? lm[1].split(/[,\s/]+/).slice(0, 3).map((v) => parseFloat(v) / 255) : [1, 1, 1];
    const lum = c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722, up = clamp(pos[0] * Math.cos(pos[2] * RAD), 0, 1);
    const dir = 1 - k + (Math.max(1 - lum + k, 1) - (1 - k)) * up;
    return "rgb(" + c.map((v, i) => Math.round(255 * clamp((v + 0.03) * dir * lc[i], 0.3 * (1 - lc[i]), 1))).join(",") + ")";
  }
  function groundAlong(pts, w) {
    const map = getMap(), out = [];
    if (!map || !map.queryRenderedFeatures || !map.getStyle) return out;
    const key = landColor() + isDark() + JSON.stringify(mapColors());
    if (key !== ground.key) (ground.key = key), ground.at.clear();
    ground.layers = ((safe(() => map.getStyle(), null) || {}).layers || []).filter((l) => /^fill/.test(l.type) && /^(commercial|parks|airports)$/.test(l["source-layer"] || "")).map((l) => l.id);
    if (safe(() => map.getZoom(), 0) < 13 || !safe(() => map.isSourceLoaded("general-tiles"), false)) return (ground.missing = true), keptGround(pts, w, out, true);
    return keptGround(pts, w, out, false);
  }
  function keptGround(pts, w, out, only) {
    const kx = 111320 * Math.cos(pts[0][1] * RAD), look = only ? (q) => ground.at.get(q[0].toFixed(5) + "," + q[1].toFixed(5)) || null : groundAt;
    let run = null;
    for (const [a, b] of segsOf([pts])) {
      const dx = (b[0] - a[0]) * kx, dy = (b[1] - a[1]) * 111320, len = Math.hypot(dx, dy) || 1, n = Math.max(1, Math.ceil(len / 15)), off = w / 2 + 1.5;
      const at = (t, side) => [a[0] + (b[0] - a[0]) * t - (side * off * dy) / len / kx, a[1] + (b[1] - a[1]) * t + (side * off * dx) / len / 111320];
      for (let k = 0; k < n; k++) {
        const t = (k + 0.5) / n, l = look(at(t, 1)), r = look(at(t, -1));
        const g = l && r && l.c === r.c && l.o === r.o ? l : look(at(t, 0)) || l || r; // the same on both sides, else what is under it, else the shaded side
        if (run && g && run.c === g.c && run.o === g.o) run.pts.push(at((k + 1) / n, 0));
        else if (g) out.push((run = { c: g.c, o: g.o, pts: [at(k / n, 0), at((k + 1) / n, 0)] }));
        else run = null;
      }
    }
    return out;
  }
  // After the map has moved: read the ground that wasn't on screen before
  function readGround() {
    const map = getMap(), src = ground.missing && map && safe(() => map.getSource(SRC.closed), null);
    if (!src) return;
    ground.missing = false;
    src.setData(SOURCE_DATA[SRC.closed]());
    // @dev-start
    const kinds = [...new Set([...ground.at.values()].map((g) => (g ? g.c + " at " + g.o : "plain land")))];
    if (kinds.join() !== ground.told) (ground.told = kinds.join()), console.log(TAG + " ground under removed streets: " + kinds.join(", ") + "; land " + landColor());
    // @dev-end
  }
  // Names of removed streets: the game puts one on each piece of its road data, so the pieces that are at
  // least half gone are left out of its label layer.
  const names = { base: null, ours: "" };
  function goneNames() {
    const L = state.ledger, list = !L || !roads.index ? [] : state.draw.phase === "streets" ? state.draw.closed || [] : L.closedRoads || [];
    const shut = new Set(), near = new Set();
    for (const c of list) if (!c.gen) for (const [a, b] of segsOf([c.pts])) {
      const k = roadKey(a, b);
      shut.add(k);
      for (const sg of roadsAt(a)) if (roadKey(sg[0], sg[1]) === k && sg[3] && sg[3].name) near.add(sg[3]);
    }
    return [...near].filter(({ line }) => {
      let all = 0, gone = 0;
      for (const [a, b] of segsOf([line])) {
        const m = distM(a, b);
        all += m;
        if (shut.has(roadKey(a, b))) gone += m;
      }
      return gone >= all / 2;
    });
  }
  function hideNames() {
    const map = getMap();
    if (!map || !map.getFilter || !map.setFilter || !map.getLayer("road-labels")) return;
    const now = safe(() => map.getFilter("road-labels"), null) || null;
    if (JSON.stringify(now) !== names.ours) names.base = now; // the game set its own again
    const gone = goneNames();
    if (!gone.length && JSON.stringify(now) !== names.ours) return;
    const only = gone.map(({ name, line }) => {
      const [x0, y0, x1, y1] = ringBox(line), dy = 6 / 111320, dx = dy / Math.cos(y0 * RAD);
      const box = [[x0 - dx, y0 - dy], [x1 + dx, y0 - dy], [x1 + dx, y1 + dy], [x0 - dx, y1 + dy], [x0 - dx, y0 - dy]];
      return ["all", ["==", ["get", "name"], name], ["within", { type: "Polygon", coordinates: [box] }]];
    });
    const next = !gone.length ? names.base : ["all"].concat(names.base ? [names.base] : [], [["!", ["any"].concat(only)]]);
    if (JSON.stringify(next) === JSON.stringify(now)) return;
    names.ours = gone.length ? JSON.stringify(next) : "";
    safe(() => map.setFilter("road-labels", next), null);
  }
  const halfOf = (sg) => (sg[3] && sg[3].half) || ROAD_HALF_M.minor;
  // The game keeps its roads, tracks and stations in one stack that nothing can go between, so what the mod
  // draws over the roads would cover tracks too. It is cut wherever the game draws a track bed.
  const beds = { from: [], list: [], key: "" };
  // The game's own deck.gl layers: their data is only readable there, not on the map's copies
  function deckLayers() {
    const map = getMap(), all = map && map.__deck && map.__deck.props && map.__deck.props.layers;
    return Array.isArray(all) ? all.flat(Infinity).filter(Boolean) : [];
  }
  const BED_LAYERS = ["tracks-base-under", "platform-polygons-cover-top"];
  function trackBeds() {
    const found = safe(deckLayers, []).filter((l) => BED_LAYERS.includes(l.id) && l.props.visible !== false);
    const from = found.map((l) => l.props.data);
    if (from.length === beds.from.length && from.every((d, i) => d === beds.from[i])) return beds.list;
    beds.from = from;
    beds.list = [];
    let sum = 0;
    const add = (b) => { beds.list.push(b); b.box.forEach((v, i) => { sum += v * (i + 1); }); };
    found.forEach((l, i) => {
      const edge = /platform/.test(l.id) ? 0.5 : 0; // half the outline round a platform
      for (const f of (from[i] && from[i].features) || (Array.isArray(from[i]) ? from[i] : [])) {
        const g = f.geometry, pr = f.properties || {};
        if (!g || pr.opacity < 0.5) continue;
        const lines = g.type === "LineString" ? [g.coordinates] : g.type === "MultiLineString" ? g.coordinates : [];
        for (const line of lines) if (line.length > 1) add({ line, half: (pr.width || 4) / 2, box: ringBox(line) });
        for (const p of g.type === "Polygon" ? [g.coordinates] : g.type === "MultiPolygon" ? g.coordinates : []) if (p[0]) add({ ring: p[0], half: edge, box: ringBox(p[0]) });
      }
    });
    beds.key = beds.list.length + ":" + sum;
    return beds.list;
  }
  // New or removed tracks change where the paint is cut
  let bedsDrawn = "", bedsT = null;
  function watchBeds() {
    if (bedsT) return;
    bedsT = setTimeout(guard("tracks", () => {
      bedsT = null;
      if (!cityList("closedRoads").length) return;
      trackBeds();
      if (beds.key === bedsDrawn) return;
      bedsDrawn = beds.key;
      redrawStreets();
    }), 1000);
  }
  function redrawStreets() {
    const map = getMap();
    for (const key of [SRC.closed, SRC.streets]) { const s = map && map.getSource(key); if (s && s.setData) s.setData(SOURCE_DATA[key]()); }
  }
  // The parts of a line more than m metres from every track bed
  function offTracks(pts, m) {
    const [x0, y0, x1, y1] = ringBox(pts), kx = 111320 * Math.cos(y0 * RAD);
    const near = safe(trackBeds, []).filter((b) => { const dy = (b.half + m) / 111320, dx = (b.half + m) / kx; return b.box[0] - dx < x1 && b.box[2] + dx > x0 && b.box[1] - dy < y1 && b.box[3] + dy > y0; });
    if (!near.length) return [pts];
    const on = (q) => near.some((b) => {
      const l = b.line || b.ring;
      if (b.ring && pointInPolygon(q, b.ring)) return true;
      if (!(b.half + m)) return false;
      for (let i = 1; i < l.length; i++) if (segDistance(q, l[i - 1], l[i], kx, 111320).d < b.half + m) return true;
      return false;
    });
    const out = [];
    let run = null, prev = pts[0], was = on(prev);
    if (!was) out.push((run = [prev]));
    for (const [a, b] of segsOf([pts])) {
      const n = Math.max(1, Math.ceil(distM(a, b) / 2)), at = (t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      for (let k = 1; k <= n; k++) {
        const now = on(at(k / n));
        if (now !== was) {
          let lo = (k - 1) / n, hi = k / n; // where it changes, to a few cm
          for (let i = 0; i < 6; i++) { const mid = (lo + hi) / 2; if (on(at(mid)) === was) lo = mid; else hi = mid; }
          if (now) run.push(at(lo));
          else out.push((run = [at(hi)]));
          was = now;
        }
      }
      if (!was) run.push(b);
    }
    return out.filter((l) => l.length > 1 && l.some((q) => distM(q, l[0]) > 0.3));
  }
  // A zone street that ends just past a city street, or just short of it, is drawn to meet it.
  const STREET_HALF_M = 2.6;
  function meetRoads(pts) {
    if (!roads.index || pts.length < 2) return pts;
    const shut = closedKeys(), kx = 111320 * Math.cos(pts[0][1] * RAD);
    const end = (l) => {
      const e = l[0], p = l[1], dx = (p[0] - e[0]) * kx, dy = (p[1] - e[1]) * 111320, len = Math.hypot(dx, dy);
      if (len < 1) return l;
      const ux = dx / len, uy = dy / len, seen = new Set();
      let best = null;
      const cx = Math.floor(e[0] / ROAD_CELL), cy = Math.floor(e[1] / ROAD_CELL);
      for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) for (const sg of roads.index.get(x + ":" + y) || []) {
        if (seen.has(sg) || shut.has(roadKey(sg[0], sg[1]))) continue;
        seen.add(sg);
        // the city street in metres from the end, along (s) and across (t) the last piece
        const [A, B] = [sg[0], sg[1]].map((q) => { const X = (q[0] - e[0]) * kx, Y = (q[1] - e[1]) * 111320; return [X * ux + Y * uy, Y * ux - X * uy]; });
        if (A[1] * B[1] > 0 || Math.abs(B[1] - A[1]) < 0.5 * Math.hypot(B[0] - A[0], B[1] - A[1])) continue; // no crossing, or too slanted
        const at = A[0] + ((B[0] - A[0]) * -A[1]) / (B[1] - A[1] || 1);
        if (at > -8 && at < Math.min(12, len - 1) && (!best || Math.abs(at) < Math.abs(best.at))) best = { at, half: halfOf(sg) };
      }
      if (!best) return l;
      const d = best.at + Math.max(0, STREET_HALF_M - best.half); // its round end stays inside the street it meets
      return d >= len ? l : [[e[0] + (ux * d) / kx, e[1] + (uy * d) / 111320]].concat(l.slice(1));
    };
    return end(end(pts).slice().reverse()).slice().reverse();
  }
  function closedData() {
    ground.left = GROUND_BATCH;
    ground.more = false;
    const data = closedLines();
    if (ground.more && !ground.timer) ground.timer = setTimeout(guard("ground", () => ((ground.timer = null), readGround())), 60);
    return data;
  }
  function closedLines() {
    const L = state.ledger, features = [], edit = state.draw.phase === "streets";
    const list = !L ? [] : edit ? state.draw.closed || [] : L.closedRoads || [];
    const shut = new Set();
    for (const c of list) for (let i = 1; i < c.pts.length; i++) shut.add(roadKey(c.pts[i - 1], c.pts[i]));
    for (const c of list) {
      if (c.gen) continue; // not in the game's own roads
      // Up to the edge of a street that stays; past the end of one that just stops, which the game draws round
      const cutEnd = (pts) => {
        const at = roadsAt(pts[0]), open = at.filter((sg) => !shut.has(roadKey(sg[0], sg[1])));
        const out = pts.slice();
        if (!open.length) {
          const d = distM(out[0], out[1]), k = -(half + 0.8) / (d || 1);
          return d ? [[out[0][0] + (out[1][0] - out[0][0]) * k, out[0][1] + (out[1][1] - out[0][1]) * k]].concat(out) : out;
        }
        let left = Math.max(...open.map(halfOf)) - 0.1;
        while (left > 0 && out.length >= 2) {
          const d = distM(out[0], out[1]);
          if (d > left) { const k = left / d; out[0] = [out[0][0] + (out[1][0] - out[0][0]) * k, out[0][1] + (out[1][1] - out[0][1]) * k]; return out; }
          left -= d;
          out.shift();
        }
        return out;
      };
      const own = segsOf([c.pts]).flatMap(([a, b]) => { const k = roadKey(a, b); return roadsAt(a).filter((sg) => roadKey(sg[0], sg[1]) === k).map(halfOf); });
      const half = own.length ? Math.max(...own) : ROAD_HALF_M.minor;
      const pts = cutEnd(cutEnd(c.pts).reverse());
      const w = half * 2 + 1.5;
      if (pts.length < 2) continue;
      for (const piece of offTracks(pts, 0)) features.push({ type: "Feature", geometry: { type: "LineString", coordinates: piece }, properties: { w } });
      for (const g of groundAlong(pts, w)) for (const piece of offTracks(g.pts, 0)) features.push({ type: "Feature", geometry: { type: "LineString", coordinates: piece }, properties: { w, c: g.c, o: g.o } });
    }
    return { type: "FeatureCollection", features };
  }
  // do two lines come within m metres of each other?
  function linesNear(a, b, m) {
    const A = ringBox(a), B = ringBox(b), dy = m / 111320, dx = dy / Math.cos(A[1] * RAD);
    if (A[0] - dx > B[2] || B[0] - dx > A[2] || A[1] - dy > B[3] || B[1] - dy > A[3]) return false;
    const near = nearLines(segsOf([b]), m);
    return segsOf([a]).some(([p, q]) => { const n = Math.max(1, Math.ceil(distM(p, q) / 5)); for (let k = 0; k <= n; k++) if (near([p[0] + ((q[0] - p[0]) * k) / n, p[1] + ((q[1] - p[1]) * k) / n])) return true; return false; });
  }
  function streetsData() {
    const features = [], paint = cityList("closedRoads").filter((c) => !c.gen);
    const put = (l, open) => {
      const pts = meetRoads(l), over = paint.some((c) => linesNear(pts, c.pts, 9)) ? 1 : 0; // else the paint would cover it
      for (const piece of over ? offTracks(pts, STREET_HALF_M) : [pts]) features.push({ type: "Feature", geometry: { type: "LineString", coordinates: piece }, properties: { open, over } });
    };
    const L = state.ledger;
    const t = nowT();
    if (L)
      for (const z of liveZones(L)) {
        if (state.draw.phase === "streets") continue; // being edited: shown by the drawing layer
        const open = z.model === "build" || zoneBuiltNow(z, t) > 0 ? 1 : 0; // planned streets are faint until work starts
        for (const l of z.streets || []) put(l, open);
      }
    if (L && state.draw.phase !== "streets") for (const x of L.userStreets || []) put(x.pts, 1); // the player's own are there as soon as they are saved
    features.sort((a, b) => a.properties.open - b.properties.open); // faint ones first, so they never cover a finished street
    return { type: "FeatureCollection", features };
  }
  function drawData() {
    const d = state.draw;
    const features = [];
    if (d.phase === "shape" || d.phase === "confirm") {
      // like the Catchment Area Viewer: thin rings at 400 / 800 / 1,200 m around every station
      if (d.rings) for (const f of d.rings) features.push(f);
      const verts = d.phase === "confirm" ? d.proposal.polygon : d.verts.concat(d.hover ? [d.hover] : []);
      if (verts.length >= 3) features.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [closeRing(verts)] }, properties: { kind: "shape" } });
      else if (verts.length === 2) features.push({ type: "Feature", geometry: { type: "LineString", coordinates: verts }, properties: { kind: "shape" } });
      d.verts.forEach((v) => features.push({ type: "Feature", geometry: { type: "Point", coordinates: v }, properties: { kind: "vertex" } }));
    }
    if (d.phase === "reshape" && d.shape) {
      if (d.rings) for (const f of d.rings) features.push(f);
      if (state.ledger) for (const z of liveZones(state.ledger)) for (const ring of outlinesOf(z)) features.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [closeRing(ring)] }, properties: { kind: "zoneEdge" } });
      for (const g of d.shape) features.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [closeRing(g)] }, properties: { kind: "shape" } });
      for (const g of d.shape)
        g.forEach((q, i) => {
          features.push({ type: "Feature", geometry: { type: "Point", coordinates: midOf(g, i) }, properties: { kind: "mid" } });
          features.push({ type: "Feature", geometry: { type: "Point", coordinates: q }, properties: { kind: "vertex" } });
        });
    }
    if (d.phase === "protect") {
      if (state.ledger) for (const z of liveZones(state.ledger)) for (const ring of outlinesOf(z)) features.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [closeRing(ring)] }, properties: { kind: "zoneEdge" } });
      for (const a of d.lines) features.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [closeRing(a)] }, properties: { kind: "protect" } });
      const cur = d.verts.concat(d.hover && d.verts.length ? [d.hover] : []);
      if (cur.length >= 3) features.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [closeRing(cur)] }, properties: { kind: "protect" } });
      else if (cur.length === 2) features.push({ type: "Feature", geometry: { type: "LineString", coordinates: cur }, properties: { kind: "protect" } });
      d.verts.forEach((v) => features.push({ type: "Feature", geometry: { type: "Point", coordinates: v }, properties: { kind: "vertex" } }));
    }
    if (d.phase === "streets") {
      if (state.ledger) for (const z of liveZones(state.ledger)) for (const ring of outlinesOf(z)) features.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [closeRing(ring)] }, properties: { kind: "zoneEdge" } });
      d.lines.forEach((l, i) => features.push({ type: "Feature", geometry: { type: "LineString", coordinates: l }, properties: { kind: d.erase && i === d.hoverLine ? "streetDel" : "street" } }));
      for (const l of gridStreets()) features.push({ type: "Feature", geometry: { type: "LineString", coordinates: l }, properties: { kind: "grid" } });
      for (const c of d.closed || []) features.push({ type: "Feature", geometry: { type: "LineString", coordinates: c.pts }, properties: { kind: "closed" } });
      if (d.box && d.box.ring) {
        features.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [closeRing(d.box.ring)] }, properties: { kind: "pick" } });
        const { lines, grid, blocks } = d.box.hits;
        if (lines.length + grid.length + blocks.length <= BOX_MAX) for (const l of lines.concat(grid, blocks.map((b) => b.pts))) features.push({ type: "Feature", geometry: { type: "LineString", coordinates: l }, properties: { kind: "streetDel" } });
      }
      if (d.erase && d.hoverRoad) features.push({ type: "Feature", geometry: { type: "LineString", coordinates: d.hoverRoad }, properties: { kind: "streetDel" } });
      const cur = d.verts.concat(d.hover && d.verts.length ? [d.hover] : []);
      if (cur.length >= 2) features.push({ type: "Feature", geometry: { type: "LineString", coordinates: cur }, properties: { kind: "street" } });
      d.verts.forEach((v) => features.push({ type: "Feature", geometry: { type: "Point", coordinates: v }, properties: { kind: "vertex" } }));
    }
    if (d.phase === "wipe" && state.ledger) {
      const put = (ring, kind) => features.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [closeRing(ring)] }, properties: { kind } });
      if (d.back) {
        const gone = wipedSet();
        for (const l of lotsNow()) if (l.gone) put(l.ring, "bgone");
        if (gone.size) for (const b of cityBuildings()) if (gone.has(String(b.id))) for (const r of b.rings) put(r, "bgone");
      }
      if (d.box && d.box.ring) {
        put(d.box.ring, "pick");
        for (const l of d.box.hits.lots) put(l.ring, d.back ? "bpick" : "pickSel");
        for (const b of d.box.hits.city) for (const r of b.rings) put(r, d.back ? "bpick" : "pickSel");
      }
    }
    if (d.phase === "pickBuilding" && state.ledger) {
      const selK = d.sel ? d.sel.zoneId + "/" + d.sel.key : null, t = nowT();
      const put = (ring, kind) => features.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [closeRing(ring)] }, properties: { kind } });
      for (const z of liveZones(state.ledger)) {
        if (d.moving && d.sel && d.sel.zoneId === z.id) for (const ring of outlinesOf(z)) put(ring, "zoneEdge"); // it can go anywhere in here
        for (const fp of editableLots(z, t)) {
          const k = z.id + "/" + editKey(fp), gone = lotGone(z, fp);
          if (k === selK || k === d.hover || gone) put(lotRing(z, fp), k === selK ? "bsel" : k === d.hover ? "bpick" : "bgone");
          if (k === selK && d.moving && d.ghost) {
            const c = lotCenter(fp.ring);
            put(editRing(fp.ring, Object.assign({}, lotEdit(z, fp), { mv: [d.ghost[0] - c[0], d.ghost[1] - c[1]] })), "bpick");
          }
        }
      }
    }
    if ((d.phase === "pickDelete" || d.phase === "pickShape") && state.ledger) {
      for (const z of liveZones(state.ledger)) {
        const kind = z.id === d.zoneId ? "pickSel" : z.id === d.hover ? "pick" : "zoneEdge";
        for (const ring of outlinesOf(z)) features.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [closeRing(ring)] }, properties: { kind } });
      }
      if (d.phase === "pickDelete") (state.ledger.protected || []).forEach((a, i) => {
        const id = "p:" + i, kind = id === d.zoneId ? "pickSel" : id === d.hover ? "pick" : "protect";
        features.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [closeRing(a.pts)] }, properties: { kind } });
      });
    }
    return { type: "FeatureCollection", features };
  }

  function layerSpecs() {
    const roadColor = roadColorNow();
    const pxPerM = (zoom) => (512 * Math.pow(2, zoom)) / (40075016 * Math.cos((safe(() => getMap().getCenter().lat, 40) || 40) * RAD));
    return [
      {
        src: SRC.closed,
        spec: {
          id: LYR.closed,
          type: "line",
          source: SRC.closed,
          layout: { "line-cap": "butt", "line-join": "round" },
          paint: {
            "line-color": closedColor(),
            "line-opacity": ["coalesce", ["get", "o"], 1],
            "line-width": ["interpolate", ["exponential", 2], ["zoom"]].concat(...[10, 12, 14, 16, 18, 20, 22].map((q) => [q, ["max", 1.5, ["*", ["get", "w"], pxPerM(q)]]])),
          },
        },
        anchor: true,
      },
      {
        src: SRC.streets,
        spec: {
          id: LYR.streets,
          type: "line",
          source: SRC.streets,
          filter: ["!=", ["get", "over"], 1],
          layout: { "line-cap": "round", "line-join": "round" },
          paint: {
            "line-color": roadColor,
            "line-width": ["interpolate", ["exponential", 2], ["zoom"], 12, 0.8, 15, 3.5, 17, 11, 19, 40],
            "line-opacity": ["match", ["get", "open"], 1, 1, 0.4],
          },
        },
        anchor: "under", // the game's buildings stand on it
      },
      {
        src: SRC.streets,
        spec: {
          id: LYR.streetsOver,
          type: "line",
          source: SRC.streets,
          filter: ["==", ["get", "over"], 1],
          layout: { "line-cap": "round", "line-join": "round" },
          paint: {
            "line-color": roadColor,
            "line-width": ["interpolate", ["exponential", 2], ["zoom"], 12, 0.8, 15, 3.5, 17, 11, 19, 40],
            "line-opacity": ["match", ["get", "open"], 1, 1, 0.4],
          },
        },
        anchor: true,
      },
      {
        src: SRC.buildings,
        spec: {
          id: LYR.buildings,
          type: "fill-extrusion",
          source: SRC.buildings,
          paint: {
            "fill-extrusion-color": buildingColorExpr(),
            "fill-extrusion-height": topExpr(heightMod),
            "fill-extrusion-base": ["*", ["get", "base"], heightMod],
            "fill-extrusion-opacity": 1,
            "fill-extrusion-vertical-gradient": true,
          },
        },
        anchor: true,
      },
      { src: SRC.zones, spec: { id: LYR.protectFill, type: "fill", source: SRC.zones, filter: ["==", ["get", "kind"], "protected"], paint: { "fill-color": "#4ade80", "fill-opacity": 0.12 } } },
      { src: SRC.zones, spec: { id: LYR.zoneLine, type: "line", source: SRC.zones, paint: { "line-color": ["match", ["get", "kind"], "protected", "#4ade80", "#a78bfa"], "line-width": 2, "line-dasharray": [2, 1.5], "line-opacity": 0.9 } } },
      // (station-site rings removed in 1.0: the panel's station list shows the same thing)
      { src: SRC.draw, spec: { id: LYR.drawFill, type: "fill", source: SRC.draw, filter: ["in", ["get", "kind"], ["literal", ["shape", "protect", "pick", "pickSel", "bpick", "bsel", "bgone"]]], paint: { "fill-color": ["match", ["get", "kind"], "protect", "#4ade80", "pick", "#f87171", "pickSel", "#ef4444", "bpick", "#fbbf24", "bsel", "#f59e0b", "bgone", "#94a3b8", "#a78bfa"], "fill-opacity": ["match", ["get", "kind"], "pick", 0.2, "pickSel", 0.4, "bpick", 0.25, "bsel", 0.45, "bgone", 0.08, 0.25] } } },
      {
        src: SRC.draw,
        spec: {
          id: LYR.drawLine,
          type: "line",
          source: SRC.draw,
          filter: ["!", ["in", ["get", "kind"], ["literal", ["vertex", "mid"]]]],
          paint: {
            "line-color": ["match", ["get", "kind"], "street", "#7dd3fc", "streetDel", "#ef4444", "closed", "#fb7185", "grid", "#5b8fc7", "pick", "#f87171", "pickSel", "#ef4444", "bpick", "#fbbf24", "bsel", "#f59e0b", "bgone", "#94a3b8", "protect", "#4ade80", "zoneEdge", "rgba(167, 139, 250, 0.6)", "r400", "rgb(168, 202, 168)", "r800", "rgba(168, 202, 168, 0.6)", "r1200", "rgba(168, 202, 168, 0.3)", "#a78bfa"],
            "line-width": ["match", ["get", "kind"], "shape", 2, "protect", 2, "street", 4, "streetDel", 6, "closed", 2, "grid", 3, "pick", 2, "pickSel", 3, "bpick", 2, "bsel", 3, 1],
          },
        },
      },
      {
        src: SRC.draw,
        spec: { id: LYR.drawPts, type: "circle", source: SRC.draw, filter: ["in", ["get", "kind"], ["literal", ["vertex", "mid"]]], paint: { "circle-radius": ["match", ["get", "kind"], "mid", 3.5, 5], "circle-color": ["match", ["get", "kind"], "mid", "#c4b5fd", "#ffffff"], "circle-stroke-color": "#7c3aed", "circle-stroke-width": 2 } },
      },
    ];
  }
  // Airport height limits on the map, like an airport's height restriction chart: colour bands
  // by the tallest building allowed. Each airport is drawn once into an image laid over the map,
  // so panning and zooming cost nothing; an airport is drawn the first time it comes on screen.
  const AIR_BANDS = [
    { max: 15, color: [190, 18, 60], label: "under 15 m" },
    { max: 44.5, color: [217, 70, 239], label: "15–45 m" },
    { max: 45.5, color: [59, 130, 246], label: "45 m" },
    { max: 100, color: [244, 114, 182], label: "45–100 m" },
    { max: 150.5, color: [34, 197, 94], label: "100–150 m" },
  ].map((b, i) => Object.assign(b, { key: "b" + i, css: "rgb(" + b.color.join(",") + ")" }));
  const AIR_FILL_A = 70, AIR_EDGE_A = 220; // alpha of the bands and of their outlines
  const AIR_MAX_PX = 1600;
  // shown when asked for, and always while a zone is being drawn
  const airShown = () => !!(runways.list && runways.list.length && state.settings.showOverlay && (state.settings.showAirport || state.draw.phase === "shape" || state.draw.phase === "confirm" || state.draw.phase === "reshape"));
  // runways within 6 km of each other belong to one airport
  let airGroups = { ver: -1, list: [] };
  function airportGroups() {
    if (airGroups.ver === runways.ver) return airGroups.list;
    const rw = runways.list || [];
    const parent = rw.map((_, i) => i);
    const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
    for (let i = 0; i < rw.length; i++) for (let k = i + 1; k < rw.length; k++) if (distM([rw[i].cx, rw[i].cy], [rw[k].cx, rw[k].cy]) < 6000) parent[find(i)] = find(k);
    const by = new Map();
    rw.forEach((r, i) => (by.get(find(i)) || by.set(find(i), []).get(find(i))).push(r));
    const list = [...by.values()].map((m, n) => {
      const box = [Infinity, Infinity, -Infinity, -Infinity];
      for (const r of m) {
        box[0] = Math.min(box[0], r.box[0]); box[1] = Math.min(box[1], r.box[1]);
        box[2] = Math.max(box[2], r.box[2]); box[3] = Math.max(box[3], r.box[3]);
      }
      const c = [m.reduce((a, r) => a + r.cx, 0) / m.length, m.reduce((a, r) => a + r.cy, 0) / m.length];
      return { id: "tod-airport-" + runways.ver + "-" + n, box, c };
    });
    airGroups = { ver: runways.ver, list };
    return list;
  }
  const mercY = (lat) => Math.log(Math.tan(Math.PI / 4 + (lat * RAD) / 2));
  const mercLat = (y) => (2 * Math.atan(Math.exp(y)) - Math.PI / 2) / RAD;
  // One airport's bands as RGBA pixels. Rows are even in Web Mercator so the image sits true on the
  // map. Where two airports' areas overlap, each pixel belongs to the nearer airport (no doubling).
  function airRaster(g) {
    const groups = airportGroups();
    const [W, S, E, N] = g.box;
    const kx = Math.cos(((S + N) / 2) * RAD);
    const wM = (E - W) * 111320 * kx, hM = (N - S) * 111320;
    const px = Math.max(30, Math.max(wM, hM) / AIR_MAX_PX);
    const w = Math.max(2, Math.round(wM / px)), hgt = Math.max(2, Math.round(hM / px));
    const rw = runways.list.filter((r) => r.box[0] <= E && r.box[2] >= W && r.box[1] <= N && r.box[3] >= S);
    const others = groups.filter((o) => o !== g && o.box[0] <= E && o.box[2] >= W && o.box[1] <= N && o.box[3] >= S);
    const y0 = mercY(N), y1 = mercY(S);
    const band = new Int8Array(w * hgt).fill(-1);
    for (let j = 0; j < hgt; j++) {
      const lat = mercLat(y0 + ((j + 0.5) / hgt) * (y1 - y0));
      for (let i = 0; i < w; i++) {
        const q = [W + ((i + 0.5) / w) * (E - W), lat];
        if (others.length) {
          const dg = (q[0] - g.c[0]) ** 2 * kx * kx + (q[1] - g.c[1]) ** 2;
          if (others.some((o) => q[0] >= o.box[0] && q[0] <= o.box[2] && q[1] >= o.box[1] && q[1] <= o.box[3] && (q[0] - o.c[0]) ** 2 * kx * kx + (q[1] - o.c[1]) ** 2 < dg)) continue;
        }
        const v = airAt(q, rw);
        if (v === Infinity) continue;
        let b = 0;
        while (b < AIR_BANDS.length && v >= AIR_BANDS[b].max) b++;
        if (b < AIR_BANDS.length) band[j * w + i] = b;
      }
    }
    const data = new Uint8ClampedArray(w * hgt * 4);
    for (let j = 0; j < hgt; j++)
      for (let i = 0; i < w; i++) {
        const k = j * w + i, b = band[k];
        if (b < 0) continue;
        // an outline where the band changes (towards a lower band, or the edge of the limits)
        const edge = (i > 0 && band[k - 1] !== b && band[k - 1] < b) || (i < w - 1 && band[k + 1] !== b && band[k + 1] < b) || (j > 0 && band[k - w] !== b && band[k - w] < b) || (j < hgt - 1 && band[k + w] !== b && band[k + w] < b);
        const c = AIR_BANDS[b].color;
        data[k * 4] = c[0]; data[k * 4 + 1] = c[1]; data[k * 4 + 2] = c[2];
        data[k * 4 + 3] = edge ? AIR_EDGE_A : AIR_FILL_A;
      }
    return { w, h: hgt, data, coords: [[W, N], [E, N], [E, S], [W, S]] };
  }
  const airImages = new Map(); // group id -> { url, coords } (null: nothing to draw)
  function airImage(g) {
    if (airImages.has(g.id)) return airImages.get(g.id);
    const doc = typeof document !== "undefined" ? document : null;
    if (!doc) return null; // no canvas to draw with (not remembered, so it's tried again)
    let img = null;
    const r = airRaster(g);
    if (r.data.some((v, i) => i % 4 === 3 && v)) {
      const cv = doc.createElement("canvas");
      cv.width = r.w;
      cv.height = r.h;
      const ctx = cv.getContext("2d");
      if (ctx) {
        ctx.putImageData(new ImageData(r.data, r.w, r.h), 0, 0);
        img = { url: cv.toDataURL("image/png"), coords: r.coords };
      }
    }
    airImages.set(g.id, img);
    return img;
  }
  // Shows (or hides) the airport images, drawing any airport on screen that isn't drawn yet.
  let airBusy = false;
  function refreshAir() {
    const map = getMap();
    if (!map || !runways.list) return;
    const show = airShown();
    for (const g of airGroups.list) if (map.getLayer && map.getLayer(g.id)) safe(() => map.setLayoutProperty(g.id, "visibility", show ? "visible" : "none"));
    if (!show || airBusy) return;
    const b = safe(() => map.getBounds(), null);
    if (!b) return;
    const todo = airportGroups().filter((g) => !(map.getSource && map.getSource(g.id)) && ((g.box[0] <= b.getEast() && g.box[2] >= b.getWest() && g.box[1] <= b.getNorth() && g.box[3] >= b.getSouth())));
    if (!todo.length) return;
    airBusy = true;
    const next = () => {
      const g = todo.shift();
      if (!g || !airShown()) return (airBusy = false);
      const img = airImage(g);
      if (img && !map.getSource(g.id)) {
        safe(() => map.addSource(g.id, { type: "image", url: img.url, coordinates: img.coords }));
        if (map.getSource(g.id)) safe(() => map.addLayer({ id: g.id, type: "raster", source: g.id, paint: { "raster-opacity": 1, "raster-fade-duration": 0, "raster-resampling": "linear" } }, map.getLayer(LYR.buildings) ? LYR.buildings : undefined));
      }
      setTimeout(next, 0); // one airport per frame keeps the game responsive
    };
    next();
  }
  // ---- paint and streets behind buildings
  // The map draws line layers without a depth test once 3D buildings are on screen, so lines above the game's
  // roads (LYR.closed, LYR.streetsOver) would show through every building. This layer draws both instead, tested
  // against the buildings the way the game's own roads are. The line layers stay for 3D terrain, which lays them
  // over the hills, and for when this layer can't run.
  const flat = { closed: null, streets: null, zones: null, stamp: 0, built: "", ok: null, gl: null, n: 0 };
  const flatKeep = (key, data) => { flat[key] = data; flat.stamp++; safe(() => getMap().triggerRepaint(), null); return data; };
  const flatX = (lng) => (lng + 180) / 360, flatY = (lat) => (1 - Math.asinh(Math.tan(lat * RAD)) / Math.PI) / 2;
  let colorCtx = null;
  const colorSeen = new Map();
  function rgbaOf(col) { // any CSS colour as 0..1 channels
    const t = String(col);
    if (colorSeen.has(t)) return colorSeen.get(t);
    const hex = /^#([0-9a-f]{6})$/i.exec(t), rgb = /^rgba?\(([^)]+)\)$/i.exec(t);
    let c = null;
    if (hex) c = [0, 2, 4].map((i) => parseInt(hex[1].substr(i, 2), 16) / 255).concat(1);
    else if (rgb) { const v = rgb[1].split(/[,\s/]+/).map(parseFloat); c = [v[0] / 255, v[1] / 255, v[2] / 255, v[3] >= 0 ? v[3] : 1]; }
    else {
      colorCtx = colorCtx || safe(() => document.createElement("canvas").getContext("2d", { willReadFrequently: true }), null);
      if (colorCtx) { colorCtx.clearRect(0, 0, 1, 1); colorCtx.fillStyle = "#000"; colorCtx.fillStyle = t; colorCtx.fillRect(0, 0, 1, 1); c = Array.from(colorCtx.getImageData(0, 0, 1, 1).data, (v) => v / 255); }
    }
    if (!c || c.some((v) => !(v >= 0))) c = [0, 0, 0, 1];
    if (colorSeen.size > 500) colorSeen.clear();
    colorSeen.set(t, c);
    return c;
  }
  const mixed = (c, under, o) => { const a = c[3] * o; return [0, 1, 2].map((i) => c[i] * a + under[i] * (1 - a)); };
  // Triangles for them: x, y (map units from an origin), which way the edge lies, width in metres (0: a street, whose
  // width follows the zoom; below 0: a dashed outline, in pixels), colour, distance along the line. All opaque, faint ones mixed with the land, so pieces can overlap at bends.
  function flatMesh() {
    const land = rgbaOf(landColor()), road = rgbaOf(roadColorNow()), v = [], zones = (state.settings.showOverlay && flat.zones && flat.zones.features) || [];
    const lines = [flat.closed, flat.streets].flatMap((d) => (d ? d.features : [])).map((f) => f.geometry.coordinates).concat(zones.map((f) => f.geometry.coordinates[0])), first = lines.find((c) => c && c.length);
    if (!first) return { v: new Float32Array(0), origin: [0, 0], cos: 1 };
    const q0 = first[0], ox = flatX(q0[0]), oy = flatY(q0[1]);
    let far = 0; // along a dashed line, in map units
    const line = (pts, w, c, round) => {
      const P = pts.map((q) => [flatX(q[0]) - ox, flatY(q[1]) - oy]), put = (q, x, y, d) => v.push(q[0], q[1], x, y, w, c[0], c[1], c[2], d || 0);
      far = 0;
      const disc = (q) => { for (let k = 0; k < 12; k++) { const a = (k * Math.PI) / 6, b = ((k + 1) * Math.PI) / 6; put(q, 0, 0), put(q, Math.cos(a), Math.sin(a)), put(q, Math.cos(b), Math.sin(b)); } };
      for (let i = 1; i < P.length; i++) {
        const a = P[i - 1], b = P[i], dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy);
        if (!len) continue;
        const x = -dy / len, y = dx / len;
        const e = far + len;
        put(a, x, y, far), put(a, -x, -y, far), put(b, x, y, e), put(b, x, y, e), put(a, -x, -y, far), put(b, -x, -y, e);
        far = e;
        if (i > 1 && w >= 0) disc(a);
      }
      if (round) disc(P[0]), disc(P[P.length - 1]);
    };
    for (const f of (flat.closed || { features: [] }).features) {
      const pr = f.properties;
      line(f.geometry.coordinates, pr.w, mixed(pr.c ? rgbaOf(pr.c) : land, land, pr.o == null ? 1 : pr.o), false);
    }
    for (const f of (flat.streets || { features: [] }).features) if (f.properties.over === 1) line(f.geometry.coordinates, 0, mixed(road, land, f.properties.open === 1 ? 1 : 0.4), true);
    for (const f of zones) line(f.geometry.coordinates[0], -2, mixed(rgbaOf(f.properties.kind === "protected" ? "#4ade80" : "#a78bfa"), land, 0.9), false);
    return { v: new Float32Array(v), origin: [ox, oy], cos: Math.cos(q0[1] * RAD) };
  }
  const STREET_PX = [[12, 0.8], [15, 3.5], [17, 11], [19, 40]]; // as in the line layers: exponential between zooms
  function streetPx(zoom) {
    const S = STREET_PX;
    if (zoom <= S[0][0]) return S[0][1];
    for (let i = 1; i < S.length; i++) if (zoom <= S[i][0]) { const [z0, a] = S[i - 1], [z1, b] = S[i]; return a + ((b - a) * (Math.pow(2, zoom - z0) - 1)) / (Math.pow(2, z1 - z0) - 1); }
    return S[S.length - 1][1];
  }
  // Everything on the ground is drawn a small depth step towards the camera so it doesn't flicker. The game pins its
  // roads to one step, except the tiled ones: theirs grows with every tile on screen, far enough to show small
  // streets through buildings. Those get the same step as the rest here.
  const ROAD_STEP = -100;
  function pinRoadTiles(layers) {
    for (const l of layers) {
      if (!/^road-lines-.*-tiled$/.test(l.id)) continue;
      const proto = Object.getPrototypeOf(l), own = l.getSubLayerProps;
      if (typeof own !== "function" || own.tod || !Object.prototype.hasOwnProperty.call(proto, "renderLayers")) continue;
      const pinned = function (...a) { const out = own.apply(this, a); return /^road-lines-/.test(this.id) ? { ...out, getPolygonOffset: () => [0, ROAD_STEP] } : out; };
      pinned.tod = true;
      proto.getSubLayerProps = pinned;
      safe(() => l.setNeedsUpdate(), null);
    }
  }
  // One step nearer than the nearest road on screen. Roads without a pinned step count up through their group.
  function roadDepthStep() {
    const mgr = safe(() => getMap().__deck.layerManager, null), all = (mgr && safe(() => mgr.getLayers(), null)) || safe(deckLayers, []);
    let n = 0, near = ROAD_STEP;
    safe(() => pinRoadTiles(all), null);
    for (const l of all) {
      let top = l, shown = true;
      for (let q = l; q; q = q.parent) { top = q; if (q.props && q.props.visible === false) shown = false; }
      if (!shown || !top.props || top.props.beforeId !== "neighborhood-labels") continue;
      if (/^road-lines/.test(top.id) && !l.isComposite) { const at = safe(() => l.props.getPolygonOffset({ layerIndex: n })[1], 0); if (at < near) near = at; }
      n++;
    }
    return near - 100;
  }
  const roads3dLayer = {
    id: LYR.roads3d,
    type: "custom",
    renderingMode: "3d",
    onAdd(map, gl) { safe(() => this.setup(gl), (flat.ok = false)); },
    setup(gl) {
      flat.gl = gl;
      flat.built = "";
      const sh = (type, src) => {
        const x = gl.createShader(type);
        gl.shaderSource(x, src);
        gl.compileShader(x);
        if (!gl.getShaderParameter(x, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(x));
        return x;
      };
      const p = gl.createProgram();
      gl.attachShader(p, sh(gl.VERTEX_SHADER, `#version 300 es
        in vec2 a_pos; in vec2 a_dir; in float a_w; in vec3 a_col; in float a_d;
        uniform mat4 u_m; uniform float u_px; uniform float u_metre; uniform float u_street; uniform float u_dash;
        out vec3 v_col; out float v_d;
        void main() { float w = a_w > 0.0 ? max(1.5 * u_px, a_w * u_metre) : a_w < 0.0 ? -a_w * u_px : u_street * u_px; v_d = a_w < 0.0 ? a_d / u_dash : 0.0; v_col = a_col; gl_Position = u_m * vec4(a_pos + a_dir * w * 0.5, 0.0, 1.0); }`));
      gl.attachShader(p, sh(gl.FRAGMENT_SHADER, `#version 300 es
        precision highp float; in vec3 v_col; in float v_d; out vec4 o; void main() { if (fract(v_d) > 0.5714) discard; o = vec4(v_col, 1.0); }`));
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) || "no program");
      flat.p = p;
      flat.u = Object.fromEntries(["u_m", "u_px", "u_metre", "u_street", "u_dash"].map((k) => [k, gl.getUniformLocation(p, k)]));
      flat.vao = gl.createVertexArray();
      flat.buf = gl.createBuffer();
      gl.bindVertexArray(flat.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, flat.buf);
      [["a_pos", 2, 0], ["a_dir", 2, 8], ["a_w", 1, 16], ["a_col", 3, 20], ["a_d", 1, 32]].forEach(([k, n, at]) => { const i = gl.getAttribLocation(p, k); gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, n, gl.FLOAT, false, 36, at); });
      gl.bindVertexArray(null);
      flat.ok = true;
    },
    // Called at the start of every frame. The game's lines are drawn before this layer's turn, so hookLines calls paint
    // between its roads and its tracks; render below only does what is left.
    prerender(gl, args) { flat.frame = { gl, args, roads: false, done: false }; },
    onRemove(map, gl) { flat.frame = null; safe(() => { gl.deleteProgram(flat.p); gl.deleteBuffer(flat.buf); gl.deleteVertexArray(flat.vao); }, null); flat.gl = null; flat.ok = null; },
    render(gl, args) {
      const f = flat.frame;
      flat.frame = null;
      if (!f || !f.done) this.paint(gl, args);
    },
    paint(gl, args) {
      try {
        if (flat.gl !== gl || !gl.isProgram(flat.p)) this.setup(gl); // the graphics context was lost
        const key = flat.stamp + "|" + landColor() + "|" + roadColorNow() + "|" + !!state.settings.showOverlay;
        gl.bindVertexArray(flat.vao);
        if (key !== flat.built) {
          const m = flatMesh();
          Object.assign(flat, { built: key, n: m.v.length / 9, origin: m.origin, cos: m.cos });
          gl.bindBuffer(gl.ARRAY_BUFFER, flat.buf);
          gl.bufferData(gl.ARRAY_BUFFER, m.v, gl.DYNAMIC_DRAW);
        }
        if (flat.n) {
          const map = getMap(), zoom = map.getZoom(), P = args.defaultProjectionData, M = Float64Array.from((P && (P.fallbackMatrix || P.mainMatrix)) || args.modelViewProjectionMatrix), [x, y] = flat.origin;
          for (let i = 0; i < 4; i++) M[12 + i] += M[i] * x + M[4 + i] * y; // from the origin: 32-bit positions alone would jitter
          gl.useProgram(flat.p);
          gl.uniformMatrix4fv(flat.u.u_m, false, new Float32Array(M));
          gl.uniform1f(flat.u.u_px, 1 / (512 * Math.pow(2, zoom)));
          gl.uniform1f(flat.u.u_metre, 1 / (40075016 * flat.cos));
          gl.uniform1f(flat.u.u_street, streetPx(zoom));
          gl.uniform1f(flat.u.u_dash, 7 / (512 * Math.pow(2, Math.floor(zoom))));
          gl.disable(gl.CULL_FACE);
          gl.disable(gl.BLEND);
          gl.enable(gl.DEPTH_TEST);
          gl.depthFunc(gl.LEQUAL);
          gl.depthMask(false);
          gl.enable(gl.POLYGON_OFFSET_FILL);
          gl.polygonOffset(0, roadDepthStep());
          gl.drawArrays(gl.TRIANGLES, 0, flat.n);
          gl.polygonOffset(0, 0);
          gl.disable(gl.POLYGON_OFFSET_FILL);
        }
        gl.bindVertexArray(null);
      } catch (e) {
        if (flat.ok !== false) console.warn(TAG + " streets are drawn without depth", e);
        flat.ok = false;
        setTimeout(guard("roads", syncRoads3d), 0);
      }
    },
  };
  // ---- transit lines behind buildings
  // On flat maps the game draws its lines over everything. In a tilted view they are drawn here with the same depth
  // test as its roads. They stay on top while the game's construction panel is open, from straight above, and in 3D
  // terrain, where the game does this itself. In the order the game draws them:
  const LINE_LAYERS = [/^(construction-|preview-)?tracks-base(-3d|-under)?$/, /^platform-polygons-(cover-top|roof)$/, /^(construction-|preview-)?tracks(-3d|-under)?$/, /^track-arrows-path$/, /^routes(-simple)?-under$/, /^portolan-ribbons-under$/, /^route-arrows-path$/];
  function linesBehind() {
    if (state.settings.linesBehind === false || !state.settings.enabled || heightMod <= 0) return false;
    const map = getMap();
    if (!map || safe(() => map.getTerrain && map.getTerrain(), null)) return false;
    return !safe(deckLayers, []).some((l) => l.id === "bore-segments-endpoints" && l.props.visible); // shown only with that panel
  }
  // The deck.gl layers share this graphics context: put back whatever they had set
  function paintNow({ gl, args }) {
    const on = [gl.BLEND, gl.CULL_FACE, gl.DEPTH_TEST, gl.POLYGON_OFFSET_FILL].map((k) => [k, gl.isEnabled(k)]), get = (k) => gl.getParameter(k);
    const was = [gl.CURRENT_PROGRAM, gl.VERTEX_ARRAY_BINDING, gl.ARRAY_BUFFER_BINDING, gl.DEPTH_FUNC, gl.DEPTH_WRITEMASK, gl.POLYGON_OFFSET_FACTOR, gl.POLYGON_OFFSET_UNITS].map(get);
    roads3dLayer.paint(gl, args);
    gl.useProgram(was[0]);
    gl.bindVertexArray(was[1]);
    gl.bindBuffer(gl.ARRAY_BUFFER, was[2]);
    gl.depthFunc(was[3]);
    gl.depthMask(was[4]);
    gl.polygonOffset(was[5], was[6]);
    for (const [k, v] of on) v ? gl.enable(k) : gl.disable(k);
  }
  // Before the first thing the game draws over its roads: tracks, previews of tracks, trains
  function paintUnder(top) {
    const f = flat.frame;
    if (!f || f.done || flat.ok !== true || !top.props || top.props.beforeId !== "neighborhood-labels") return;
    if (/^road-lines/.test(top.id)) f.roads = true;
    else if (f.roads) (f.done = true), paintNow(f);
  }
  function hookLines() {
    const some = safe(deckLayers, [])[0];
    let proto = some && Object.getPrototypeOf(some);
    while (proto && !Object.prototype.hasOwnProperty.call(proto, "_drawLayer")) proto = Object.getPrototypeOf(proto);
    if (!proto || (hookLines.fn && proto._drawLayer === hookLines.fn)) return;
    const own = proto._drawLayer.tod || proto._drawLayer; // an earlier load of the mod may have been here
    const fn = function (o) {
      let args = o;
      try {
        let top = this;
        while (top.parent) top = top.parent;
        paintUnder(top);
        const at = LINE_LAYERS.findIndex((re) => re.test(top.id));
        if (at >= 0 && o && linesBehind()) {
          const pr = o.parameters || {};
          // just above the roads, each kind a little above the one before
          args = { ...o, uniforms: { ...o.uniforms, layerIndex: 3 + at * 0.1 }, parameters: pr.depthCompare === "always" ? { ...pr, depthCompare: "less-equal" } : pr };
        }
      } catch (e) { args = o; }
      return own.call(this, args);
    };
    fn.tod = own;
    hookLines.fn = proto._drawLayer = fn;
  }
  // Either the depth-tested layer shows, or the two line layers do
  function syncRoads3d() {
    const map = getMap();
    if (!map || !map.getLayer(LYR.closed)) return;
    const on = !!map.getLayer(LYR.roads3d) && flat.ok === true && !safe(() => map.getTerrain && map.getTerrain(), null);
    const show = (id, vis) => { if (map.getLayer(id) && (map.getLayoutProperty(id, "visibility") || "visible") !== vis) map.setLayoutProperty(id, "visibility", vis); };
    show(LYR.roads3d, on ? "visible" : "none");
    for (const id of [LYR.closed, LYR.streetsOver]) show(id, on ? "none" : "visible");
    show(LYR.zoneLine, on || !state.settings.showOverlay ? "none" : "visible");
  }
  const SOURCE_DATA = { [SRC.closed]: () => flatKeep("closed", closedData()), [SRC.streets]: () => flatKeep("streets", streetsData()), [SRC.sites]: sitesData, [SRC.zones]: () => flatKeep("zones", zonesData()), [SRC.buildings]: buildingsData, [SRC.draw]: drawData };

  // Redevelopment layers go right above the game's own buildings so tracks, stations and demand
  // circles stay on top of them.
  function buildingAnchor(map) {
    const layers = safe(() => map.getStyle().layers, []) || [];
    let last = -1;
    layers.forEach((l, i) => {
      if (/building/i.test(l.id) && !String(l.id).startsWith("tod-")) last = i;
    });
    return last >= 0 && layers[last + 1] ? layers[last + 1].id : undefined;
  }

  let layersFresh = false; // re-register once per mod load so style changes apply after an update
  function refreshMap(updateData) {
    const map = getMap();
    if (!map) return;
    try {
      let anchor;
      for (const key of Object.keys(SOURCE_DATA)) if (!map.getSource(key)) api.map.registerSource(key, { type: "geojson", data: SOURCE_DATA[key]() });
      for (const { src, spec, anchor: wantAnchor } of layerSpecs()) {
        if (!map.getSource(src)) continue;
        if (layersFresh && map.getLayer(spec.id)) continue;
        if (map.getLayer(spec.id)) map.removeLayer(spec.id);
        if (wantAnchor && anchor === undefined) anchor = buildingAnchor(map);
        const under = wantAnchor === "under" && map.getLayer(GAME_BUILDINGS) ? GAME_BUILDINGS : null;
        api.map.registerLayer(spec, under || (wantAnchor ? anchor : undefined));
      }
      if (map.getLayer(LYR.zoneClear)) map.removeLayer(LYR.zoneClear); // v2.0 drew cleared ground; no longer used
      if (!layersFresh && map.getLayer(LYR.roads3d)) map.removeLayer(LYR.roads3d); // left by an earlier load of the mod
      if (!map.getLayer(LYR.roads3d)) safe(() => map.addLayer(roads3dLayer), null);
      layersFresh = true;
      if (updateData)
        for (const key of Object.keys(SOURCE_DATA)) {
          const s = map.getSource(key);
          if (s && s.setData) s.setData(SOURCE_DATA[key]());
        }
      keepAboveShadows();
      keepAboveRoads();
      safe(syncRoads3d);
      safe(hookLines);
      safe(hideNames);
      refreshAir(); // also brings the airport images back if the map dropped them
      if (updateData) {
        applyHiddenBuildings();
        scheduleScan(); // also picks up zones laid out while they were off screen
      }
      const vis = state.settings.showOverlay ? "visible" : "none";
      for (const id of [LYR.sites, LYR.protectFill]) if (map.getLayer(id) && map.getLayoutProperty(id, "visibility") !== vis) map.setLayoutProperty(id, "visibility", vis);
    } catch (e) {
      console.warn(TAG + " map update failed", e);
    }
  }
  // ---------------------------------------------------------------- clearing old buildings
  // The game's own buildings under a new lot are hidden when that lot starts building, the
  // same way the game hides buildings demolished for tracks (a filter on building ids).
  const GAME_BUILDINGS = "buildings-3d";
  // The game flattens its buildings when the camera looks straight down (full height from a
  // 10° tilt up); ours follow the same rule so they always match.
  // The game draws its building shadows as a separate layer. If that layer sits above ours it
  // paints shadow shapes over our towers (they look see-through), so keep ours on top of it.
  function keepAboveShadows() {
    const map = getMap();
    if (!map || !map.getLayer(LYR.buildings)) return;
    // getStyle() leaves out custom WebGL layers such as the shadow pass, so read the real order
    const order = safe(() => (map.getLayersOrder ? map.getLayersOrder() : map.style && map.style._order), null);
    if (!Array.isArray(order)) return;
    let si = -1;
    order.forEach((id, i) => {
      if (/shadow/i.test(id) && !String(id).startsWith("tod-")) si = i;
    });
    const bi = order.indexOf(LYR.buildings);
    if (si < 0 || bi > si) return;
    const next = order[si + 1];
    safe(() => (next ? map.moveLayer(LYR.buildings, next) : map.moveLayer(LYR.buildings)), null);
  }
  // The paint over closed streets, and any zone street it would cover, go above the game's roads and tracks.
  function keepAboveRoads() {
    const map = getMap();
    if (!map || !map.getLayer(LYR.closed)) return;
    const order = safe(() => (map.getLayersOrder ? map.getLayersOrder() : map.style && map.style._order), null);
    if (!Array.isArray(order)) return;
    // plain streets lie under the game's buildings, which would otherwise be see-through to them
    const gb = order.indexOf(GAME_BUILDINGS);
    if (gb >= 0 && order.indexOf(LYR.streets) > gb) safe(() => map.moveLayer(LYR.streets, GAME_BUILDINGS), null);
    let ri = -1;
    order.forEach((id, i) => { if (/^(road-lines|roads-draped)/.test(id)) ri = i; });
    if (ri < 0) return;
    // The game keeps its roads, tracks and trains together right before this layer, and moves out anything put among
    // them. Until the layer is there, wait: they would trade places for ever.
    const end = order.indexOf("neighborhood-labels");
    if (/^road-lines/.test(order[ri]) || ri < end) {
      if (end < 0) return;
      ri = Math.max(ri, end);
    }
    const ours = [LYR.closed, LYR.streetsOver, LYR.roads3d], mine = ours.filter((id) => order.includes(id));
    if (mine.every((id, i) => order[ri + 1 + i] === id)) return;
    // @dev-start
    if (!keepAboveRoads.told) (keepAboveRoads.told = true), console.log(TAG + " road layers: " + order.filter((id) => /road|track|building|tod-/i.test(id)).join(", "));
    // @dev-end
    const next = order.slice(ri + 1).find((id) => !ours.includes(id));
    for (const id of mine) safe(() => (next ? map.moveLayer(id, next) : map.moveLayer(id)), null);
  }
  // Seen from above our buildings are flat, but stay four pixels thick at any zoom: flat on the ground they could not
  // cover the streets under them.
  function topExpr(m) {
    const top = ["*", ["get", "height"], m];
    if (m >= 1) return top;
    const lat = safe(() => getMap().getCenter().lat, 0) || 0, px4 = (z) => (4 * 40075016 * Math.cos(lat * RAD)) / (512 * Math.pow(2, z));
    return ["interpolate", ["exponential", 0.5], ["zoom"], 8, ["max", top, px4(8)], 22, ["max", top, px4(22)]];
  }
  function syncPitch() {
    const map = getMap();
    const pitch = safe(() => map.getPitch(), 60);
    const m = pitch < 1 ? 0 : pitch > 10 ? 1 : pitch / 10;
    if (m === heightMod) return;
    heightMod = m;
    safe(() => {
      if (!map.getLayer(LYR.buildings)) return;
      map.setPaintProperty(LYR.buildings, "fill-extrusion-height", topExpr(m));
      map.setPaintProperty(LYR.buildings, "fill-extrusion-base", ["*", ["get", "base"], m]);
    }, null);
  }
  const covered = new Map(); // zone id -> Map(building id -> index of the first lot over it)
  let hiddenKey = "", hiddenIds = null, ourFilter = null, scanTimer = null;
  function scheduleScan(ms) {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(scanGameBuildings, ms == null ? 800 : ms);
  }
  // Zones made before the mod knew about water, or outlined before the map had loaded: once one is on
  // screen, look at the water there and take away whatever stands or is planned in it. The rest stays put.
  function checkWater(z) {
    if (z.waterSure || !waterReady(boxOf(z.polygon))) return false;
    z.water = waterOver(z.polygon);
    z.waterSure = true;
    if (!z.water.length) return false;
    const dry = (fp) => !!lotEdit(z, fp) || !lotInWater(z.water, fp.ring); // buildings the player edited stay
    let changed = false;
    if (z.towers && !z.towers.every(dry)) {
      z.towers = z.towers.filter(dry);
      changed = true;
    }
    if (z.legacy && !z.legacy.every(dry)) {
      z.legacy = z.legacy.filter(dry);
      changed = true;
    }
    if (z.streets && z.streets.length) {
      const user = new Set(zoneUserStreets(z).map((l) => JSON.stringify(l)));
      const kept = z.streets.flatMap((l) => (user.has(JSON.stringify(l)) ? [l] : cutLines([l], (q) => isWater(z.water, q))));
      if (JSON.stringify(kept) !== JSON.stringify(z.streets)) {
        z.streets = kept;
        changed = true;
      }
    }
    if (changed) legacyHitCache.delete(z.towers);
    return changed;
  }
  function scanGameBuildings() {
    if (state.ledger && state.ready) {
      const unsure = liveZones(state.ledger).filter((z) => !z.waterSure);
      if (unsure.length) {
        const fixed = unsure.filter(checkWater);
        for (const z of fixed) covered.delete(z.id);
        if (unsure.some((z) => z.waterSure)) saveLedgerSoon();
        if (fixed.length) refreshMap(true);
      }
    }
    const map = getMap();
    const L = state.ledger;
    if (!map || !L || typeof map.querySourceFeatures !== "function") return;
    const zones = liveZones(L).filter((z) => z.towers && z.towers.length);
    if (!zones.length) return applyHiddenBuildings();
    const feats = safe(() => map.querySourceFeatures("general-tiles", { sourceLayer: "buildings" }), []) || [];
    if (!feats.length) return;
    const CELL = 0.0005;
    for (const z of zones) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      const grid = new Map();
      const rings = z.towers.concat(z.legacy || []).map((t) => (lotGone(z, t) ? [] : lotRing(z, t))); // under a removed one the old building comes back
      const nOwn = z.towers.length;
      const idx = (i) => (i < nOwn ? i : -1 - (i - nOwn)); // old buildings get negative indices
      rings.map((ring) => ({ ring })).forEach((t, i) => {
        if (!t.ring.length) return;
        let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
        for (const q of t.ring) {
          a = Math.min(a, q[0]); c = Math.max(c, q[0]);
          b = Math.min(b, q[1]); d = Math.max(d, q[1]);
        }
        minX = Math.min(minX, a); maxX = Math.max(maxX, c); minY = Math.min(minY, b); maxY = Math.max(maxY, d);
        for (let x = Math.floor(a / CELL); x <= Math.floor(c / CELL); x++) for (let y = Math.floor(b / CELL); y <= Math.floor(d / CELL); y++) {
          const k = x + ":" + y;
          (grid.get(k) || grid.set(k, []).get(k)).push(idx(i));
        }
      });
      const cov = covered.get(z.id) || new Map();
      for (const f of feats) {
        const id = f.properties && f.properties.id;
        const g = f.geometry;
        if (id == null || !g) continue;
        const polys = g.type === "Polygon" ? [g.coordinates] : g.type === "MultiPolygon" ? g.coordinates : [];
        for (const pg of polys) {
          const ring = pg[0];
          if (!ring || !ring.length) continue;
          const q0 = ring[0];
          if (q0[0] < minX - 0.002 || q0[0] > maxX + 0.002 || q0[1] < minY - 0.002 || q0[1] > maxY + 0.002) continue;
          // a building is cleared when any corner of it, or its middle, falls on a lot
          let cx = 0, cy = 0;
          for (const q of ring) { cx += q[0]; cy += q[1]; }
          const pts = ring.concat([[cx / ring.length, cy / ring.length]]);
          let best = cov.has(id) ? cov.get(id) : Infinity;
          for (const q of pts) for (const i of grid.get(Math.floor(q[0] / CELL) + ":" + Math.floor(q[1] / CELL)) || []) if (i < best && pointInPolygon(q, i < 0 ? rings[nOwn - 1 - i] : rings[i])) best = i;
          if (best !== Infinity) cov.set(id, best);
        }
      }
      covered.set(z.id, cov);
    }
    applyHiddenBuildings();
  }
  function applyHiddenBuildings() {
    const map = getMap();
    const L = state.ledger;
    if (!map || !safe(() => map.getLayer(GAME_BUILDINGS), null)) return;
    const t = nowT();
    const ids = [];
    if (L)
      for (const z of liveZones(L)) {
        const cov = covered.get(z.id);
        if (!cov || !z.towers) continue;
        const p = newLotFrac(z, t);
        const n = Math.max(1, z.towers.length);
        for (const [id, i] of cov) if (i < 0 || p > (i / n) * 0.85) ids.push(id); // under a kept old building, or the lot over it has started
      }
    for (const [zid] of covered) if (!L || !L.zones[zid] || L.zones[zid].mergedInto) covered.delete(zid);
    hiddenIds = ids.slice(); // under the mod's buildings
    wipedSet();
    for (const x of cityList("wiped")) ids.push(x.id);
    const key = wipeVer + ":" + ids.length + ":" + ids.slice(0, 50).join(",") + ":" + ids.slice(-50).join(",");
    const current = safe(() => map.getFilter(GAME_BUILDINGS), null) || null;
    const prev = ourFilter && JSON.stringify(ourFilter);
    // keep whatever the game has set (demolished buildings), minus our previous part
    let gamePart = current;
    if (prev && current) {
      if (JSON.stringify(current) === prev) gamePart = null;
      else if (Array.isArray(current) && current[0] === "all") {
        const rest = current.slice(1).filter((c) => JSON.stringify(c) !== prev);
        gamePart = rest.length === 0 ? null : rest.length === 1 ? rest[0] : ["all"].concat(rest);
      }
    }
    if (key === hiddenKey && (!ourFilter || (current && JSON.stringify(current).includes(prev)))) return;
    hiddenKey = key;
    ourFilter = ids.length ? ["!", ["in", ["get", "id"], ["literal", ids]]] : null;
    // tell the game too, so its own filter updates keep ours
    safe(() => api.map.setLayerOverride({ layerId: GAME_BUILDINGS, filter: ourFilter || ["boolean", true] }), null);
    const next = ourFilter && gamePart ? ["all", ourFilter, gamePart] : ourFilter || gamePart;
    safe(() => map.setFilter(GAME_BUILDINGS, next), null);
  }
  function refreshDrawLayer() {
    const map = getMap();
    const s = map && safe(() => map.getSource(SRC.draw), null);
    if (s && s.setData) s.setData(drawData());
    else refreshMap(true);
  }

  // ---------------------------------------------------------------- settings
  // Tuning that players don't change: the Release build always uses the defaults.
  const TUNING_SETTINGS = ["enabled", "organic", "intensity", "pace", "cycleDays", "cityGrowth", "relocate", "nearGrowth", "nearCap", "gamePace"];
  async function loadSettings() {
    try {
      const saved = await store.get("settings", null);
      if (saved && typeof saved === "object") {
        state.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
        if (!DEV) for (const k of TUNING_SETTINGS) state.settings[k] = DEFAULT_SETTINGS[k];
        if (!saved.dailyDefault) {
          // 3.5 switched to daily cycles; move existing setups over once
          state.settings.cycleDays = 1;
          state.settings.dailyDefault = true;
          store.set("settings", state.settings).catch(() => {});
        }
      }
    } catch (e) {
      /* defaults */
    }
    emit();
    refreshMap(true);
  }
  // Changing Game Pace keeps every zone's progress where it is and runs the rest at the new speed.
  function rebasePace(oldPace, newPace) {
    const L = state.ledger;
    if (!L || oldPace === newPace) return;
    const t = nowT();
    for (const z of liveZones(L)) {
      if (z.model === "build") {
        const age = (t - z.buildStartT) / DAY;
        const oldDemo = demoDays(z, oldPace);
        if (age < oldDemo) z.buildStartT = t - (age / oldDemo) * demoDays(z, newPace) * DAY;
        else {
          const progress = clamp((age - oldDemo) / conDays(z, oldPace), 0, 1); // same % built, new speed for the rest
          z.buildStartT = t - (demoDays(z, newPace) + progress * conDays(z, newPace)) * DAY;
        }
      } else {
        const start = z.planT || z.createdT;
        const age = (t - start) / DAY;
        const oldP = permitDays(z, oldPace);
        if (age < oldP) z.planT = t - (age / oldP) * permitDays(z, newPace) * DAY;
      }
    }
    saveLedger();
  }
  function renameZone(id, name) {
    const z = state.ledger && state.ledger.zones[id];
    const n = String(name == null ? "" : name).replace(/\s+/g, " ").trim().slice(0, 60);
    if (!z || !n || n === z.name) return false;
    z.name = n;
    saveLedger();
    emit();
    refreshMap(true);
    return true;
  }
  function NameField(props) {
    const z = props.zone;
    const [v, setV] = React.useState(z.name);
    return h(
      "label",
      { className: "flex items-center gap-2 text-sm" },
      "Name",
      h("input", {
        type: "text",
        value: v,
        maxLength: 60,
        className: "flex-1 rounded border px-2 py-1 text-sm bg-transparent",
        onChange: (e) => setV(e.target.value),
        onBlur: () => renameZone(z.id, v) || setV(z.name),
        onKeyDown: (e) => {
          e.stopPropagation(); // typing a name must not trigger game shortcuts
          if (e.key === "Enter") e.target.blur();
          else if (e.key === "Escape") (setV(z.name), e.target.blur());
        },
      })
    );
  }
  function setSetting(key, value) {
    if (key === "gamePace") rebasePace(gamePace(), clamp(Number(value) || 1, 0.25, 8));
    state.settings = Object.assign({}, state.settings, { [key]: value });
    store.set("settings", state.settings).catch(() => {});
    emit();
    if (["showOverlay", "showAirport", "intensity", "organic", "gamePace"].includes(key)) refreshMap(true);
    if (["buildingStyle", "roadStyle", "roadColor"].includes(key)) applyColors(true);
    if (key === "linesBehind") safe(() => getMap().triggerRepaint(), null);
  }

  // @dev-start
  // Testing: take everything the mod added back out of this game: added people, relocations,
  // its demand points, zones, streets and buildings. Money is not touched.
  let wipeAsk = false;
  function wipeTod() {
    const L = state.ledger;
    if (!L || !state.ready) return { ok: false };
    const demand = safe(() => api.gameState.getDemandData(), null);
    const has = (id) => !demand || demand.popsMap.has(id);
    const ids = applied.popIds.filter(has);
    let removed = 0;
    for (let i = 0; i < ids.length; i += 20000) {
      const res = safe(() => demandApi.removePops(ids.slice(i, i + 20000)), null);
      if (res && res.success !== false) removed += Math.min(20000, ids.length - i);
    }
    const back = [];
    for (const [key, orig] of applied.moves) {
      const [id, end] = key.split("|");
      if (!has(id) || !orig) continue;
      back.push(end === "j" ? { id, jobId: orig } : { id, residenceId: orig });
    }
    if (back.length) safe(() => demandApi.updatePops(back), null);
    // the mod's own demand points (station growth points and extra zone points)
    const pts = new Set();
    for (const b of L.batches) for (const e of b.pops) for (const pid of [e[0], e[1]]) if (siteIdOf(pid)) pts.add(pid);
    for (const z of Object.values(L.zones)) for (const x of z.extraPoints || []) pts.add(x.id);
    for (const pid of pts) if (!demand || demand.points.has(pid)) safe(() => demandApi.removeDemandPoint(pid), null);
    applied.popIds = [];
    applied.moves = new Map();
    covered.clear();
    state.ledger = newLedger(state.sessionId);
    syncSites(operatingStations(), nowT());
    recomputeTotals(state.ledger);
    saveLedger();
    if (state.draw.phase !== "idle") cancelDrawing();
    wipeAsk = false;
    applyHiddenBuildings();
    emit();
    refreshMap(true);
    notify("TOD wiped: " + fmt(removed) + " added commuter groups removed, " + fmt(back.length) + " relocations undone, zones, streets and buildings cleared.");
    return { ok: true, removed, restored: back.length, points: pts.size };
  }
  // @dev-end

  // Delete one zone (and any zones merged into it). Everything the mod added is taken
  // out of the game, the zone's records are dropped from the ledger, and the rest is replayed,
  // so other zones, organic growth and city growth stay exactly as they were. Money is not touched.
  let deleteAsk = null;
  function deleteZone(zid) {
    const L = state.ledger;
    const z = L && L.zones[zid];
    if (!z || !state.ready) return { ok: false };
    const gone = new Set(Object.keys(L.zones).filter((id) => activeZone(L, id) === z));
    const demand0 = safe(() => api.gameState.getDemandData(), null);
    if (!demand0) return { ok: false };
    // 1. take everything the mod added out of the game
    const has0 = (id) => demand0.popsMap.has(id);
    const ids = applied.popIds.filter(has0);
    for (let i = 0; i < ids.length; i += 20000) safe(() => demandApi.removePops(ids.slice(i, i + 20000)), null);
    const back = [];
    for (const [key, orig] of applied.moves) {
      const [id, end] = key.split("|");
      if (!has0(id) || !orig) continue;
      back.push(end === "j" ? { id, jobId: orig } : { id, residenceId: orig });
    }
    if (back.length) safe(() => demandApi.updatePops(back), null);
    // 2. drop the zone's own demand points and its records
    let people = 0;
    for (const id of gone) for (const x of L.zones[id].extraPoints || []) if (demand0.points.has(x.id)) safe(() => demandApi.removeDemandPoint(x.id), null);
    for (const b of L.batches) {
      b.pops = b.pops.filter((e) => !(e[3] && gone.has(e[3])) || ((people += e[2]), false));
      if (b.moves) b.moves = b.moves.filter((m) => !(m[4] && gone.has(m[4])));
      if (b.zs) for (const id of gone) delete b.zs[id];
    }
    L.batches = L.batches.filter((b) => b.pops.length || (b.moves && b.moves.length) || (b.zs && Object.keys(b.zs).length));
    for (const id of gone) {
      delete L.zones[id];
      covered.delete(id);
      delete openLists["card-" + id];
      delete openLists["zone-" + id];
    }
    mergeCache.clear();
    // 3. put back everything else
    const demand = safe(() => api.gameState.getDemandData(), null);
    const r = demand ? replayLedger(L, demand) : { pops: 0, moves: 0 };
    recomputeTotals(L);
    saveLedger();
    deleteAsk = null;
    applyHiddenBuildings();
    emit();
    refreshMap(true);
    if (state.draw.phase === "pickDelete") setDraw({ phase: "idle", zoneId: null, hover: null });
    notify(z.name + " deleted: " + fmt(people) + " people it added removed" + (gone.size > 1 ? " (with " + (gone.size - 1) + " zones merged into it)" : "") + ".");
    return { ok: true, removed: gone.size, people, replayed: r.pops };
  }
  // Delete by clicking: pick a zone on the map, then confirm in the panel.
  function zoneAt(loc) {
    if (!state.ledger) return null;
    const hits = liveZones(state.ledger).filter((z) => z.polygon && pointInPolygon(loc, z.polygon));
    const size = (z) => { const b = ringBox(z.polygon); return (b[2] - b[0]) * (b[3] - b[1]); };
    hits.sort((a, b) => size(a) - size(b)); // the smallest one under the cursor
    return hits[0] || null;
  }
  // the smallest zone or protected area under the cursor: a zone id, or "p:<index>"
  function pickAt(loc, zonesOnly) {
    if (!state.ledger) return null;
    const area = (ring) => { const b = ringBox(ring); return (b[2] - b[0]) * (b[3] - b[1]); };
    const hits = liveZones(state.ledger).filter((z) => z.polygon && pointInPolygon(loc, z.polygon)).map((z) => ({ id: z.id, a: area(z.polygon) }));
    if (!zonesOnly) (state.ledger.protected || []).forEach((x, i) => x.pts && x.pts.length >= 3 && pointInPolygon(loc, x.pts) && hits.push({ id: "p:" + i, a: area(x.pts) }));
    hits.sort((a, b) => a.a - b.a);
    return hits.length ? hits[0].id : null;
  }
  // ---- editing one building: its design, size and place, or removing it
  function editableLots(z, t) {
    // everything that has started building, and the old buildings a District still keeps
    const stage = lotStages(z, t);
    return zoneFootprints(z).filter((fp, i) => stage(fp, i) > 0).concat(standingLegacy(z, t));
  }
  function buildingAt(loc) {
    if (!state.ledger) return null;
    const t = nowT();
    let best = null;
    for (const z of liveZones(state.ledger))
      for (const fp of editableLots(z, t)) {
        const rg = lotRing(z, fp), b = ringBox(rg);
        if (loc[0] < b[0] || loc[0] > b[2] || loc[1] < b[1] || loc[1] > b[3] || !pointInPolygon(loc, rg)) continue;
        const a = (b[2] - b[0]) * (b[3] - b[1]) + (lotGone(z, fp) ? 1 : 0); // a standing building before a removed one
        if (!best || a < best.a) best = { zoneId: z.id, key: editKey(fp), a };
      }
    return best && { zoneId: best.zoneId, key: best.key };
  }
  const findLot = (z, key) => (z.towers || []).concat(z.legacy || []).find((x) => editKey(x) === key);
  function selectedBuilding() {
    const s = state.draw.sel, z = s && state.ledger && state.ledger.zones[s.zoneId];
    const fp = z && findLot(z, s.key);
    return fp ? { z, fp } : null;
  }
  function setBuildingEdit(zoneId, key, patch) {
    const z = state.ledger && state.ledger.zones[zoneId];
    if (!z) return;
    editLot(z, key, patch);
    wipeDone();
  }
  // what stands on the ground changed: which of the game's buildings, and which old ones, it replaces
  function footprintsChanged(z) {
    if (z.towers) legacyHitCache.delete(z.towers);
    covered.delete(z.id);
    scheduleScan(300);
  }
  function editLot(z, key, patch) {
    const fp = findLot(z, key);
    if (fp && waveWaiting(z, fp, nowT())) leaveWave(fp); // the player's own now: the round leaves it alone
    const e = Object.assign({}, (z.edits || {})[key], patch);
    if (fp) (e.at = round6(lotCenter(fp.ring))), (e.lot = { ring: fp.ring, height: fp.height, lm: fp.lm, ov: fp.ov }), fp.lm ? (e.lm = true) : delete e.lm;
    if (!e.form) delete e.form;
    if (!e.h || (fp && Math.abs(e.h - fp.height) < 0.5)) delete e.h;
    if (patch.wd) {
      delete e.ws;
    } else if ("ws" in patch) delete e.wd;
    if (!e.wd) delete e.wd;
    if (!e.ws || Math.abs(e.ws - 1) < 0.001) delete e.ws;
    if (!e.mv || (!e.mv[0] && !e.mv[1])) delete e.mv;
    if (!e.gone) delete e.gone;
    z.edits = Object.assign({}, z.edits);
    if (e.form || e.ws || e.wd || e.h || e.mv || e.gone) z.edits[key] = e;
    else delete z.edits[key];
    if (!Object.keys(z.edits).length) delete z.edits;
    if ("ws" in patch || "wd" in patch || "mv" in patch || "gone" in patch) footprintsChanged(z);
  }
  // Puts a building's middle at loc. It stays in its zone (its people do), out of protected areas and
  // under the airport limits. Returns why it can't go there, or null once it is moved.
  function moveBuilding(zoneId, key, loc) {
    const z = state.ledger && state.ledger.zones[zoneId], fp = z && findLot(z, key);
    if (!fp) return "That building is gone.";
    if (!pointInPolygon(loc, z.polygon)) return "Keep it inside " + z.name + ".";
    const c = lotCenter(fp.ring), mv = round6([loc[0] - c[0], loc[1] - c[1]]);
    if (lotTouchesProtected(z, editRing(fp.ring, Object.assign({}, lotEdit(z, fp), { mv })))) return "That spot is in a protected area.";
    if (lotInWater(z.water, editRing(fp.ring, Object.assign({}, lotEdit(z, fp), { mv })))) return "That spot is in the water.";
    if (lotH(z, fp) > airAt(loc)) return "Too tall for the airport limit there (" + Math.floor(airAt(loc)) + " m). Lower it first.";
    setBuildingEdit(zoneId, key, { mv });
    return null;
  }
  function startPickBuilding() {
    if (!state.ready || !state.ledger) return notify("Load a game first.");
    setDraw({ phase: "pickBuilding", sel: null, moving: false, ghost: null, hover: null, zoneId: null, verts: [], proposal: null, rings: null });
    refreshDrawLayer();
  }
  const FORM_NAMES = {
    spikecrown: "Spike crown", crowntaper: "Crowned taper", prism: "Prism", pinnacles: "Pinnacles", splitslab: "Split slab", bandedround: "Banded round", fincrown: "Fin crown",
    ledges: "Ledges", pinstripe: "Pinstripe", cluster: "Cluster", softsteps: "Soft steps", gridframe: "Grid frame", stonecore: "Stone core", offsetpair: "Offset pair",
    skygardens: "Sky gardens", bevel: "Bevel top", stonepiers: "Stone piers", nudgestack: "Nudged stack", glasslantern: "Glass lantern", wrapcorner: "Wrapped corner",
    cornersteps: "Corner steps", parcels: "A row of separate buildings", fiveOverOne: "Five over one",
  };
  const formName = (k) => FORM_NAMES[k] || String(k).replace(/([a-z])([A-Z0-9])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase());
  function startPickDelete() {
    if (!state.ready || !state.ledger) return notify("Load a game first.");
    if (!liveZones(state.ledger).length && !(state.ledger.protected || []).length) return notify("There are no zones or protected areas to delete.");
    deleteAsk = null;
    setDraw({ phase: "pickDelete", zoneId: null, hover: null, verts: [], proposal: null, rings: null });
    refreshDrawLayer();
  }

  // ---------------------------------------------------------------- panel UI (styled like the Catchment Area Viewer)
  const Btn = UI.Button || "button";
  const ACTIVE = { backgroundColor: "rgb(233, 233, 233)", color: "rgb(17, 17, 17)" };
  const INACTIVE = { backgroundColor: "rgb(53, 53, 53)", color: "rgb(220, 220, 220)" };
  const DANGER = { backgroundColor: "rgb(185, 40, 40)", color: "rgb(255, 255, 255)" };
  const Label = (text) => h("p", { className: "text-sm text-muted-foreground" }, text);
  const Small = (text) => h("p", { className: "text-xs text-muted-foreground" }, text);

  // A full-width button: light when selected / primary, dark otherwise.
  function Opt(props) {
    return h(Btn, { style: Object.assign({}, props.danger ? DANGER : props.active ? ACTIVE : INACTIVE, props.disabled ? { opacity: 0.35 } : null), className: "w-full " + (props.className || ""), disabled: props.disabled, title: props.title, onClick: props.onClick }, props.children);
  }
  function Choice(props) {
    const cols = props.options.length >= 5 ? "grid grid-cols-3 gap-2" : props.options.length >= 4 ? "grid grid-cols-2 gap-2" : props.options.length >= 3 ? "grid grid-cols-3 gap-2" : props.options.length === 2 ? "grid grid-cols-2 gap-2" : "flex flex-col gap-2";
    return h(
      "div",
      { className: "flex flex-col gap-2" },
      props.label ? Label(props.label) : null,
      h("div", { className: props.stack ? "flex flex-col gap-2" : cols }, props.options.map((o) => h(Opt, { key: String(o.value), active: o.value === props.value, disabled: o.disabled, title: o.title, onClick: () => props.onChange(o.value) }, o.label)))
    );
  }
  // colour key for the airport height map
  function AirLegend() {
    return h(
      "div",
      { className: "flex flex-col gap-1" },
      Small("Tallest building allowed near airports. Buildings stay under it on their own."),
      h(
        "div",
        { className: "flex flex-wrap gap-x-3 gap-y-1" },
        AIR_BANDS.map((bd) =>
          h("span", { key: bd.key, className: "text-xs text-muted-foreground whitespace-nowrap", style: { display: "inline-flex", alignItems: "center", gap: 4 } }, h("span", { style: { width: 10, height: 10, borderRadius: 2, background: bd.css, opacity: 0.8, display: "inline-block" } }), bd.label)
        )
      )
    );
  }
  function OnOff(props) {
    if (!UI.Switch) return h(Opt, { active: !!props.value, onClick: () => props.onChange(!props.value) }, props.label + ": " + (props.value ? "On" : "Off"));
    return h("label", { className: "flex items-center justify-between gap-2 text-sm cursor-pointer" }, h("span", null, props.label), h(UI.Switch, { checked: !!props.value, onCheckedChange: (v) => props.onChange(!!v) }));
  }
  // A button that spends money or can't be undone: the first click only shows what it does.
  function Ask(props) {
    if (asking !== props.id) return h(Opt, { disabled: props.disabled, onClick: () => ((asking = props.id), emit()) }, props.label);
    return h(
      "div",
      { className: "flex flex-col gap-2 rounded border p-2" },
      Small(props.text),
      h("div", { className: "grid grid-cols-2 gap-2" },
        h(Opt, { active: true, danger: props.danger, onClick: () => ((asking = null), props.onYes(), emit()) }, props.yes),
        h(Opt, { onClick: () => ((asking = null), emit()) }, "Cancel"))
    );
  }
  // Instructions as a few short lines
  const Steps = (lines) => h("div", { className: "flex flex-col gap-1" }, lines.filter(Boolean).map((t, i) => h("p", { key: i, className: "text-sm text-muted-foreground" }, "\u2022 " + t)));
  // Height limit: a slider from 60 m to 1,000 m plus No limit. On a zone it changes only on Apply
  // (each change re-plans the lots and may cost or refund); while drawing a zone it applies at once.
  const SIDE_MIN_M = 5, SIDE_MAX_M = 250;
  // A size in metres: a box to type in, one-metre buttons and a slider
  function SizeField(props) {
    const { label, value, min, max } = props, [text, setText] = React.useState(null); // text: while typing
    const go = (x) => { const v = clamp(Math.round(Number(x)), min, max); if (isFinite(v) && v !== value) props.onChange(v); };
    return h(
      "div",
      { className: "flex flex-col gap-1" },
      h(
        "div",
        { className: "flex items-center justify-between gap-2 text-sm" },
        label,
        h(
          "div",
          { className: "flex items-center gap-2" },
          h(Opt, { disabled: value <= min, onClick: () => go(value - 1) }, "-"),
          h("input", {
            type: "text",
            inputMode: "numeric",
            "aria-label": label + " in metres",
            value: text == null ? String(value) : text,
            style: { width: 56, textAlign: "right" },
            className: "rounded border px-2 py-1 text-sm bg-transparent",
            onFocus: (e) => (setText(String(value)), e.target.select && e.target.select()),
            onChange: (e) => setText(e.target.value),
            onBlur: () => { if (text != null && text.trim() !== "") go(text.replace(/[^0-9.]/g, "") || NaN); setText(null); },
            onKeyDown: (e) => {
              e.stopPropagation(); // typing must not trigger game shortcuts
              if (e.key === "Enter") e.target.blur();
            },
          }),
          "m",
          h(Opt, { disabled: value >= max, onClick: () => go(value + 1) }, "+")
        )
      ),
      UI.Slider
        ? h(UI.Slider, { value: [value], min, max, step: 1, onValueChange: (a) => go(a[0]) })
        : h("input", { type: "range", min, max, step: 1, value, onChange: (e) => go(e.target.value) })
    );
  }
  function BuildingEditor(props) {
    const { z, fp } = props, key = editKey(fp), ed = lotEdit(z, fp) || {};
    const H = lotH(z, fp);
    const drawn = towerMassing(fp.ring, H, 0, fp.lm, lotOv(z, fp)), cur = drawn.form;
    const options = towerMassing(fp.ring, H, 0, fp.lm, { form: "*" }).options || [];
    // a tower stays a tower and a mid- or low-rise stays one; neither goes past the zone's limits
    const tall = fp.height >= 45, at = lotCenter(lotRing(z, fp));
    const hMin = tall ? 45 : 6, hMax = tall ? Math.max(45, Math.floor(Math.min(MAX_BUILDING_M, z.maxHeight || Infinity, z.heightCap || Infinity, airAt(at)))) : 44;
    const own = ringFrame(fp.ring), now = ed.wd || drawnSize(lotRing(z, fp), drawn), wNow = Math.round(now[0]), dNow = Math.round(now[1]);
    const step = (dir) => {
      if (!options.length) return;
      const i = options.indexOf(cur), n = options.length;
      setBuildingEdit(z.id, key, { form: options[i < 0 ? (dir > 0 ? 0 : n - 1) : (i + dir + n) % n] });
    };
    const pickAnother = () => (setDraw({ sel: null, moving: false, ghost: null }), refreshDrawLayer());
    // one side changes, the other stays exactly as it is
    const size = (w, d) => setBuildingEdit(z.id, key, { wd: [w == null ? now[0] : w, d == null ? now[1] : d].map((x) => Math.round(x * 100) / 100) });
    if (ed.gone)
      return h(
        "div",
        { className: "flex flex-col gap-2 rounded border p-2" },
        Small("This building in " + z.name + " is removed. Any old building of the game's on that spot is back, and the zone still holds as many people as before."),
        h("div", { className: "grid grid-cols-2 gap-2" }, h(Opt, { active: true, onClick: () => setBuildingEdit(z.id, key, { gone: false }) }, "Bring Back"), h(Opt, { onClick: pickAnother }, "Pick Another")),
        h(Opt, { onClick: cancelDrawing }, "Done")
      );
    if (state.draw.moving)
      return h(
        "div",
        { className: "flex flex-col gap-2 rounded border p-2" },
        Small("Click where the middle of the building should go, anywhere in " + z.name + "."),
        h(Opt, { onClick: () => (setDraw({ moving: false, ghost: null }), refreshDrawLayer()) }, "Don't Move")
      );
    return h(
      "div",
      { className: "flex flex-col gap-2 rounded border p-2" },
      Small(z.name + (fp.lm ? ", the signature tower" : "")),
      Label("Design: " + formName(cur) + (options.length ? " (" + (options.indexOf(cur) + 1 || "-") + " of " + options.length + ")" : "")),
      h("div", { className: "grid grid-cols-2 gap-2" }, h(Opt, { disabled: !options.length, onClick: () => step(-1) }, "Previous"), h(Opt, { disabled: !options.length, onClick: () => step(1) }, "Next")),
      h(SizeField, { label: "Width", value: wNow, min: SIDE_MIN_M, max: SIDE_MAX_M, onChange: (v) => size(v, null) }),
      h(SizeField, { label: "Depth", value: dNow, min: SIDE_MIN_M, max: SIDE_MAX_M, onChange: (v) => size(null, v) }),
      h(SizeField, { label: "Height", value: Math.round(H), min: hMin, max: hMax, onChange: (v) => setBuildingEdit(z.id, key, { h: v }) }),
      Small("Type a size in metres, or use the sliders. " + (tall ? "Height goes up to " + hMax + " m here." : "Mid- and low-rises go up to 44 m.")),
      wNow > own.lu * 2 + 1 || dNow > own.lv * 2 + 1 ? Small("Bigger than its lot (" + Math.round(own.lu * 2) + " x " + Math.round(own.lv * 2) + " m), it can overlap its neighbours and the street.") : null,
      h("div", { className: "grid grid-cols-2 gap-2" },
        h(Opt, { onClick: () => (setDraw({ moving: true, ghost: null, hover: null }), refreshDrawLayer()) }, "Move"),
        h(Opt, { onClick: () => setBuildingEdit(z.id, key, { gone: true }) }, "Remove")),
      Small("Edits change what you see, not how many people the zone holds. They stay when the zone is laid out again or merged."),
      h("div", { className: "grid grid-cols-2 gap-2" },
        h(Opt, { disabled: !ed.form && !ed.ws && !ed.wd && !ed.h && !ed.mv, onClick: () => setBuildingEdit(z.id, key, { form: null, ws: 1, h: null, mv: null }) }, "Reset"),
        h(Opt, { onClick: pickAnother }, "Pick Another")),
      h(Opt, { active: true, onClick: cancelDrawing }, "Done")
    );
  }
  function LimitSlider(props) {
    const [v, setV] = React.useState(props.value || null);
    const pick = (x) => (setV(x), props.live && props.onApply(x));
    const pos = v == null ? MAX_BUILDING_M : v;
    const onSlide = (x) => pick(clamp(Math.round(Number(x) / 10) * 10, LIMIT_MIN_M, MAX_BUILDING_M));
    const changed = (v || null) !== (props.value || null);
    return h(
      "div",
      { className: "flex flex-col gap-2" },
      Label(props.label + ": " + limitLabel(v)),
      UI.Slider
        ? h(UI.Slider, { value: [pos], min: LIMIT_MIN_M, max: MAX_BUILDING_M, step: 10, onValueChange: (a) => onSlide(a[0]) })
        : h("input", { type: "range", min: LIMIT_MIN_M, max: MAX_BUILDING_M, step: 10, value: pos, onChange: (e) => onSlide(e.target.value) }),
      h(
        "div",
        { className: props.live ? "flex flex-col gap-2" : "grid grid-cols-2 gap-2" },
        h(Opt, { active: v == null, onClick: () => pick(null) }, "No limit"),
        props.live ? null : h(Opt, { disabled: !changed, active: changed, onClick: () => props.onApply(v) }, changed ? "Apply " + limitLabel(v) : "Applied")
      )
    );
  }
  function SliderRow(props) {
    return h(
      "div",
      { className: "flex flex-col gap-2" },
      UI.Slider
        ? h(UI.Slider, { value: [props.value], min: props.min, max: props.max, step: props.step, onValueChange: (v) => props.onChange(v[0]) })
        : h("input", { type: "range", min: props.min, max: props.max, step: props.step, value: props.value, onChange: (e) => props.onChange(Number(e.target.value)) }),
      Label(props.label)
    );
  }
  const openLists = { zones: true, sites: false }; // remembered while the game runs
  // a new zone's card opens and the others fold up
  function openOnly(id) {
    for (const k of Object.keys(openLists)) if (k.startsWith("card-")) openLists[k] = false;
    openLists["card-" + id] = true;
    emit();
  }
  function Expander(props) {
    const [open, setOpen] = React.useState(openLists[props.id] !== undefined ? openLists[props.id] : props.defaultOpen !== false);
    const toggle = () => {
      openLists[props.id] = !open;
      setOpen(!open);
    };
    return h(
      "div",
      { className: "flex flex-col gap-2" },
      h(Opt, { onClick: toggle }, (open ? "\u25BE Hide " : "\u25B8 Show ") + props.title),
      open ? h("div", { className: "flex flex-col gap-2" }, props.children) : null
    );
  }
  const Section = (text) => h("p", { className: "text-sm font-semibold" }, text);
  function Stat(label, value) {
    return h("div", { className: "flex flex-col rounded border px-2 py-1" }, h("span", { className: "text-xs text-muted-foreground" }, label), h("span", { className: "text-sm font-medium" }, value));
  }
  function Stats(items) {
    const list = items.filter(Boolean);
    return h("div", { style: { display: "grid", gap: "0.5rem", gridTemplateColumns: "repeat(" + Math.min(4, list.length) + ", minmax(0, 1fr))" } }, list.map((it, i) => h(React.Fragment, { key: i }, Stat(it[0], it[1]))));
  }
  // rows of [label, last day, total, is part of the rows above]
  function Totals(rows) {
    const cell = (text, right, cls) => h("span", { className: cls, style: right ? { textAlign: "right", whiteSpace: "nowrap" } : null }, text);
    const line = (key, a, b, c, cls, sub) => h("div", { key, className: "px-2 py-1 " + (key ? "border-t" : ""), style: { display: "grid", gridTemplateColumns: "minmax(0, 1fr) 4.5rem 4.5rem", gap: "0.5rem", alignItems: "center" } }, cell(a, false, "text-xs text-muted-foreground" + (sub ? " pl-3" : "")), cell(b, true, cls), cell(c, true, cls));
    return h("div", { className: "flex flex-col rounded border" }, line(0, "", "Last day", "Total", "text-xs text-muted-foreground"), rows.filter(Boolean).map((r, i) => line(i + 1, r[0], r[1], r[2], r[3] ? "text-xs text-muted-foreground" : "text-sm font-medium", r[3])));
  }
  function Divider() {
    return h("hr", { className: "border-muted my-1" });
  }
  function flyTo(loc) {
    const map = getMap();
    if (!map || typeof map.flyTo !== "function") return;
    safe(() => map.flyTo({ center: loc, zoom: Math.max(14, safe(() => map.getZoom(), 14)), duration: 1200 }));
  }

  function DrawControls() {
    const d = state.draw;
    if (d.phase === "idle")
      return h(
        "div",
        { className: "flex flex-col gap-2" },
        h(
          "div",
          { className: "grid grid-cols-3 gap-2" },
          h(Opt, { active: true, disabled: !state.ready, onClick: startDrawing }, "Draw Zone"),
          h(Opt, { active: true, disabled: !state.ready, onClick: () => startStreets(null) }, "Draw Streets" + (cityList("userStreets").length ? " (" + cityList("userStreets").length + ")" : "")),
          h(Opt, { active: true, disabled: !state.ready, onClick: () => startProtect(null) }, "Protect Areas" + (cityList("protected").length ? " (" + cityList("protected").length + ")" : ""))
        ),
        h(OnOff, { label: "Show TOD on the map", value: state.settings.showOverlay, onChange: (v) => setSetting("showOverlay", v) }),
        h(OnOff, { label: "Hide transit lines behind buildings", value: state.settings.linesBehind !== false, onChange: (v) => setSetting("linesBehind", v) }),
        state.settings.showOverlay && runways.list && runways.list.length ? h(OnOff, { label: "Show airport height limits", value: !!state.settings.showAirport, onChange: (v) => setSetting("showAirport", v) }) : null,
        airShown() ? h(AirLegend) : null,
        state.ledger && liveZones(state.ledger).length ? h(Opt, { disabled: !state.ready, onClick: startPickShape }, "Edit a Zone's Outline") : null,
        state.ledger && liveZones(state.ledger).length ? h(Opt, { disabled: !state.ready, onClick: startPickBuilding }, "Edit a Building") : null,
        h(Opt, { disabled: !state.ready, onClick: startWipe }, "Wipe Buildings"),
        state.ledger && (liveZones(state.ledger).length || (state.ledger.protected || []).length) ? h(Opt, { disabled: !state.ready, onClick: startPickDelete }, "Delete a Zone or Protected Area") : null
      );
    if (d.phase === "pickShape") return h("div", { className: "flex flex-col gap-2" }, Small("Click the zone you want to expand or reshape."), h(Opt, { onClick: cancelDrawing }, "Cancel"));
    if (d.phase === "reshape") {
      const z = activeZone(state.ledger, d.zoneId), i = d.info, ha = (m2) => (m2 / 10000).toFixed(1) + " ha";
      if (!z) return h(Opt, { onClick: cancelDrawing }, "Cancel");
      const ok = !!i && !i.error;
      return h(
        "div",
        { className: "flex flex-col gap-2" },
        h("p", { className: "text-sm" }, "Edit Outline: " + z.name),
        Steps(["Drag a corner to move it.", "Drag the dot in the middle of a side to add a corner.", "Right-click a corner to remove it.", "Drag anywhere else to move the map."]),
        !i ? Small("Room for " + fmt(z.capacity) + " people now.") : i.error ? Small(i.error) : Small("Room for " + fmt(i.capacity) + " people" + (i.capacity !== z.capacity ? ", " + (i.capacity > z.capacity ? "up" : "down") + " from " + fmt(z.capacity) : ", as now") + ". Adds " + ha(i.added) + ", gives up " + ha(i.removed) + "."),
        ok && i.added > 5000 && i.capacity < z.capacity * 1.03 && i.removed < i.added / 4 ? Small("The added land brings little or no room: the zone is near the most its density allows here, or the land is far from a station.") : null,
        ok && i.gone ? Small(i.gone + (i.gone === 1 ? " building is" : " buildings are") + " outside the new outline and will go" + (i.edited ? ", " + i.edited + " of them edited by you" : "") + ". Nobody has to leave: people move within the zone.") : null,
        ok ? Small((zoneBuiltNow(z, nowT()) > 0 ? "Other buildings stay as they are. " : "") + (i.added > 1000 ? "New ones go up on the added land " + (z.model === "build" ? "as construction goes on." : zoneBuiltNow(z, nowT()) > 0 && !zoneDone(z, nowT()) ? "as the zone fills." : "after " + permitDays(z) + " days of permits.") : "") + (i.refund > 0 ? " You get " + money(i.refund) + " back for space not built yet." : "")) : null,
        airShown() ? h(AirLegend) : null,
        h(Opt, { active: true, disabled: !ok, onClick: saveShape }, "Save Outline" + (ok && i.cost > 0 ? " (" + money(i.cost) + ")" : "")),
        h("div", { className: "grid grid-cols-2 gap-2" }, h(Opt, { disabled: !(d.past || []).length, onClick: undoPoint }, "Undo"), h(Opt, { onClick: cancelDrawing }, "Cancel"))
      );
    }
    if (d.phase === "wipe") {
      const n = cityList("wiped").length, tool = (back) => () => (setDraw({ back, box: null }), refreshDrawLayer());
      return h(
        "div",
        { className: "flex flex-col gap-2" },
        h("p", { className: "text-sm" }, "Wipe Buildings"),
        Steps([
          d.boxOn ? "Drag a box on the map. " + (d.back ? "Every removed building in it comes back." : "Every building in it goes, the city's and the mod's.") : "Drag to move the map.",
          d.back ? "Or click one grey outline." : "Or click one building.",
          "Scroll to zoom. To move the map, turn the box off.",
        ]),
        Small((n ? fmt(n) + " city building" + (n === 1 ? "" : "s") + " removed. " : "") + "Tracks can be built where buildings were removed, with nothing to demolish. The people who live and work there stay."),
        h("div", { className: "grid grid-cols-2 gap-2" }, h(Opt, { active: !d.back, onClick: tool(false) }, "Wipe"), h(Opt, { active: !!d.back, onClick: tool(true) }, "Bring Back")),
        h(OnOff, { label: "Drag a box", value: !!d.boxOn, onChange: (v) => setDraw({ boxOn: v, box: null }) }),
        h("div", { className: "grid grid-cols-2 gap-2" }, h(Opt, { disabled: !(d.past || []).length, onClick: undoPoint }, "Undo"), h(Opt, { onClick: cancelDrawing }, "Done"))
      );
    }
    if (d.phase === "pickBuilding") {
      const sb = selectedBuilding();
      if (!sb) return h("div", { className: "flex flex-col gap-2" }, Small("Click one of the mod's buildings on the map to change its design or size, move it, or remove it. Removed ones show as grey outlines; click one to bring it back."), h(Opt, { onClick: cancelDrawing }, "Done"));
      return h(BuildingEditor, { key: d.sel.zoneId + "/" + d.sel.key, z: sb.z, fp: sb.fp });
    }
    if (d.phase === "pickDelete") {
      const pi = typeof d.zoneId === "string" && d.zoneId.startsWith("p:") ? Number(d.zoneId.slice(2)) : -1;
      if (pi >= 0 && state.ledger && (state.ledger.protected || [])[pi])
        return h(
          "div",
          { className: "flex flex-col gap-2 rounded border p-2" },
          Small("Remove this protected area? New buildings can go up there again, and zones that cover it get that land back (a funded zone pays to build on it). Save afterwards to keep it."),
          h("div", { className: "grid grid-cols-2 gap-2" }, h(Opt, { danger: true, onClick: () => deleteProtected(pi) }, "Remove"), h(Opt, { onClick: () => (setDraw({ zoneId: null }), refreshDrawLayer()) }, "Pick Another")),
          h(Opt, { onClick: cancelDrawing }, "Cancel")
        );
      const z = d.zoneId && state.ledger && state.ledger.zones[d.zoneId];
      if (!z)
        return h("div", { className: "flex flex-col gap-2" }, Small("Click a zone or a protected area on the map to delete it."), h(Opt, { onClick: cancelDrawing }, "Cancel"));
      return h(
        "div",
        { className: "flex flex-col gap-2 rounded border p-2" },
        Small("Delete " + z.name + "? Its buildings, the people it added and the people who moved in go away, and the game's old buildings come back. Money spent is not refunded. Save afterwards to keep it."),
        h("div", { className: "grid grid-cols-2 gap-2" }, h(Opt, { danger: true, onClick: () => deleteZone(z.id) }, "Delete"), h(Opt, { onClick: () => (setDraw({ zoneId: null }), refreshDrawLayer()) }, "Pick Another")),
        h(Opt, { onClick: cancelDrawing }, "Cancel")
      );
    }
    if (d.phase === "streets") {
      return h(
        "div",
        { className: "flex flex-col gap-2" },
        h("p", { className: "text-sm" }, "Draw Streets"),
        d.erase
          ? Steps(d.boxOn ? ["Drag a box on the map. Every street with at least half its length inside is removed, except freeways.", "Clicking a street still works. Scroll to zoom.", "To move the map, turn the box off."] : ["Click a street to remove it: one of yours, one the mod added, or a block of the city's own, anywhere on the map.", "Click a removed one (thin pink line) to bring it back.", "Then draw new streets in their place."])
          : Steps(["Click to lay out a street, anywhere on the map.", "Double-click to end it and start another.", "Right-click or Backspace removes the last point."]),
        Small(d.lines.length + " street" + (d.lines.length === 1 ? "" : "s") + (d.verts.length ? ", drawing one with " + d.verts.length + " points" : "") + ((d.closed || []).length ? ", " + d.closed.length + " existing removed" : "") + ". Only buildings along streets you change are affected when you save."),
        h(OnOff, { label: "Auto grid", value: autoStreetsOn(), onChange: (v) => setSetting("autoStreets", v) }),
        Small(autoStreetsOn() ? "Open land in zones that your streets don't reach gets a generated grid." : "Zones laid out from now on only get the streets you draw."),
        h(Opt, { active: true, onClick: saveStreets }, "Save Streets"),
        h("div", { className: "grid grid-cols-2 gap-2" },
          h(Opt, { active: !!d.erase, disabled: !d.lines.length && !d.erase && !roads.index, onClick: () => (finishStreet(), setDraw({ erase: !d.erase, boxOn: false, box: null, past: null, hoverLine: -1, hoverRoad: null, hover: null }), refreshDrawLayer()) }, d.erase ? "Done Erasing" : "Erase Streets"),
          d.erase
            ? h(Opt, { active: !!d.boxOn, onClick: () => setDraw({ boxOn: !d.boxOn, box: null, hoverLine: -1, hoverRoad: null }) }, d.boxOn ? "Box On" : "Drag a Box")
            : h(Opt, { disabled: d.verts.length < 2, onClick: finishStreet }, "End Street")),
        h("div", { className: "grid grid-cols-2 gap-2" }, h(Opt, { disabled: d.erase ? !(d.past || []).length : !d.verts.length && !d.lines.length, onClick: undoPoint }, "Undo"), h(Opt, { onClick: cancelDrawing }, "Cancel")),
        d.lines.length ? h(Opt, { onClick: () => setDraw({ lines: [], verts: [], past: erasePast() }) }, "Remove My Streets") : null,
        (d.closed || []).length ? h(Opt, { onClick: () => (setDraw({ closed: [], past: erasePast() }), refreshMap(true)) }, "Bring Back Removed Streets") : null
      );
    }
    if (d.phase === "protect") {
      return h(
        "div",
        { className: "flex flex-col gap-2" },
        h("p", { className: "text-sm" }, "Protect Areas"),
        Steps(["Click around a park or block to keep it as it is.", "Double-click to close it, then outline the next.", "Right-click or Backspace removes the last point."]),
        Small(d.lines.length + " area" + (d.lines.length === 1 ? "" : "s") + (d.verts.length ? ", outlining one with " + d.verts.length + " points" : "") + ". Nothing is built there, so zones over them get less room."),
        h(Opt, { active: true, onClick: saveProtected }, "Save Protected Areas"),
        h("div", { className: "grid grid-cols-3 gap-2" }, h(Opt, { disabled: d.verts.length < 3, onClick: finishArea }, "Close Area"), h(Opt, { disabled: !d.verts.length && !d.lines.length, onClick: undoPoint }, "Undo"), h(Opt, { onClick: cancelDrawing }, "Cancel")),
        d.lines.length ? h(Opt, { onClick: () => setDraw({ lines: [], verts: [] }) }, "Remove All Protected Areas") : null
      );
    }
    if (d.phase === "shape")
      return h(
        "div",
        { className: "flex flex-col gap-2" },
        h("p", { className: "text-sm" }, "Draw Zone"),
        Steps(["Click around the area you want to build up.", "It has to reach within 800 m of a station. The rings show 400, 800 and 1,200 m.", "Double-click or press Finish to close it.", "Right-click or Backspace removes the last point."]),
        Small(d.verts.length + " point" + (d.verts.length === 1 ? "" : "s")),
        h(Opt, { active: true, disabled: d.verts.length < 3, onClick: finishShape }, "Finish"),
        airShown() ? h(AirLegend) : null,
        h("div", { className: "grid grid-cols-2 gap-2" }, h(Opt, { disabled: !d.verts.length, onClick: () => setDraw({ verts: d.verts.slice(0, -1) }) }, "Undo Point"), h(Opt, { onClick: cancelDrawing }, "Cancel"))
      );
    const p = d.proposal;
    const cost = proposalCost(p);
    const update = (patch) => {
      const np = Object.assign({}, p, patch);
      if (!densityAllowed(np.density, np.model, np.lines, np.heightCap)) np.density = densityAllowed("high", np.model, np.lines, np.heightCap) ? "high" : "mid";
      if (np.density === "district" && np.type === "housing") np.type = "mixed";
      np.openCap = Math.max(TUNING.ZONE_MIN_CAPACITY, round100(zoneCapacity(np.density, np.effArea, np.lines, np.cityPeople) * airFactor(np, np.density, np.maxHeight)));
      np.capacity = Math.max(TUNING.ZONE_MIN_CAPACITY, round100(np.openCap * (1 - (np.protectFrac || 0))));
      setDraw({ proposal: np });
    };
    const pct = (a) => Math.round((100 * a) / p.areaM2);
    const hub = hubOf(p.lines);
    const dkeys = Object.keys(DENSITIES).filter((k) => k !== "district" || (p.lines >= 3 && !p.heightCap));
    return h(
      "div",
      { className: "flex flex-col gap-2" },
      h("p", { className: "text-sm" }, (p.station.name || "Station") + (p.density === "district" ? " District" : " TOD")),
      Stats([
        ["Room for", fmt(p.capacity) + " people"],
        ["Cost", money(cost)],
        p.model === "build" ? ["Finished in", demoDays(p) + conDays(p) + " days"] : ["Starts in", permitDays(p) + " days"],
      ]),
      p.airportArea > 1 || p.heightCap || p.airMin != null
        ? Small(
            (p.airportArea > 1 ? pct(p.airportArea) + "% is airport land, which stays as it is. " : "") +
              (p.heightCap ? "Within " + AIRPORT_LIMIT_M / 1000 + " km of an airport: buildings are capped at " + p.heightCap + " m, so no High-Rise or District." : "") +
              (p.airMin != null
                ? "Under the airport's height limits: buildings here can reach " + (p.airMin === p.airMax ? p.airMax + " m" : Math.max(0, p.airMin) + "–" + p.airMax + " m") + " (coloured on the map) and stay under them on their own" +
                  (airFactor(p, p.density, p.maxHeight) < limitFactor(p.density, p.maxHeight) - 0.005 ? ", so room is ×" + (airFactor(p, p.density, p.maxHeight) / limitFactor(p.density, p.maxHeight)).toFixed(2) + "." : ".")
                : "")
          )
        : null,
      h(Choice, {
        label: "Density",
        value: p.density,
        options: dkeys.map((k) => ({
          value: k,
          label: DENSITIES[k].label,
          disabled: !densityAllowed(k, p.model, p.lines, p.heightCap),
          title: densityAllowed(k, p.model, p.lines, p.heightCap) ? undefined : p.heightCap ? "Airport height limit: " + p.heightCap + " m" : "Districts need 3+ lines (or merge nearby zones covering 2+).",
        })),
        onChange: (v) => update({ density: v }),
      }),
      Small(DENSITIES[p.density].blurb + "." + (p.lines < 3 ? " Districts need 3+ lines, or nearby zones covering 2+ to merge." : "")),
      p.density === "high" || p.density === "district"
        ? h(LimitSlider, { key: "lim-new", label: "Height limit" + (p.maxHeight ? " (capacity ×" + limitFactor(p.density, p.maxHeight).toFixed(2) + ")" : ""), value: p.maxHeight || null, live: true, onApply: (v) => update({ maxHeight: v }) })
        : null,
      h(Choice, { label: "Mix", value: p.type, options: Object.keys(ZONE_TYPES).map((k) => ({ value: k, label: ZONE_TYPES[k].label, disabled: p.density === "district" && k === "housing" })), onChange: (v) => update({ type: v }) }),
      h(Choice, {
        label: "How it gets built",
        stack: true,
        value: p.model,
        options: [
          { value: "rezone", label: "Rezone (US style)" },
          { value: "build", label: "Fund It (Hong Kong style)" },
        ],
        onChange: (v) => update({ model: v }),
      }),
      Small(
        p.model === "rezone"
          ? "A one-time fee. Private developers build it" + (p.density === "district" ? " in phases" : "") + " after " + permitDays(p) + " days of permits, faster with more riders and lines. They keep the rent; you earn the extra fares."
          : "You pay for all of it now: " + demoDays(p) + (demoDays(p) === 1 ? " day" : " days") + " of demolition, then " + conDays(p) + " of construction" + (p.density === "district" ? " in 3 phases" : "") + ". You collect the rent, about " + money(p.capacity * rentRate(p).day) + " a day when full." + ((p.lines || 1) <= 1 && p.density === "high" ? " Towers at a one-line stop cost 30% more and fill slower." : "")
      ),
      h(
        Opt,
        {
          active: true,
          onClick: () => {
            const r = createZone(p);
            if (r.ok) cancelDrawing();
            else notify(r.error, "error");
          },
        },
        "Create Zone (" + money(cost) + ")"
      ),
      h(Opt, { onClick: cancelDrawing }, "Cancel"),
      h(
        Expander,
        { id: "proposal", title: "details", defaultOpen: false },
        Small(
          "Reaches " + p.stationNames.length + " station" + (p.stationNames.length === 1 ? "" : "s") + " (" + p.stationNames.slice(0, 4).join(", ") + (p.stationNames.length > 4 ? "…" : "") + ") on " + p.lines + " line" + (p.lines === 1 ? "" : "s") +
            ". Because of its lines it fills ×" + hub.pace + " as fast and holds ×" + hub.cap + " as many people as a one-line stop."
        ),
        Small(TIERS.map((tr, i) => pct(p.tierArea[i]) + "% " + tr.label).join(" · ") + (p.tierArea[3] - p.airportArea - p.waterArea > 1 ? " · " + pct(p.tierArea[3] - p.airportArea - p.waterArea) + "% beyond 1,200 m (adds nothing)" : "") + (p.waterArea > 1 ? " · " + pct(p.waterArea) + "% water (nothing is built there)" : "")),
        Small((p.areaM2 / 10000).toFixed(1) + " ha · today " + fmt(p.existingR) + " residents, " + fmt(p.existingJ) + " jobs"),
        Small("That room is " + (zoneShare(p.density, p.effArea, p.lines) * 100).toFixed(2) + "% of the city's population, set by the land near stations, the lines that stop there and the city's growth rate."),
        Small("Rents here are about " + rentText(rentRate(p)) + " per person a day (" + rentArea(rentRate(p).area) + ").")
      )
    );
  }

  function ZoneRow(props) {
    const z = props.zone;
    const t = props.now;
    const stage = zoneStage(z, t);
    const built = zoneBuiltNow(z, t);
    const occ = z.occR + z.occJ;
    const rate = rentRate(z);
    const day = lastDay(state.ledger).zones[z.id] || { r: 0, j: 0 };
    const canFund = z.model === "rezone" && built < z.capacity;
    const mi = mergeInfo(z);
    const accel = accelInfo(z, t);
    const round = safe(() => roundInfo(z), null), done = zoneDone(z, t);
    // the card folds down to its header, status and progress bar; opening it also shows the zone on the map
    const key = "card-" + z.id;
    const open = !!openLists[key];
    const toggle = () => {
      openLists[key] = !open;
      emit();
      if (!open) flyTo(z.center);
    };
    const summary = [
      h(
        "div",
        { key: "head", className: "flex flex-col cursor-pointer", title: open ? "Hide details" : "Show details and fly to the zone", onClick: toggle },
        h("span", { className: "text-sm font-medium truncate" }, (open ? "\u25BE " : "\u25B8 ") + z.name),
        h("span", { className: "text-xs text-muted-foreground" }, (z.model === "build" ? "Funded · " : "Rezoned · ") + (DENSITIES[z.density] || DENSITIES.high).label + " · " + (ZONE_TYPES[z.type] || ZONE_TYPES.mixed).label + " · " + linesNow(z) + (linesNow(z) > 1 ? " lines" : " line"))
      ),
      h(React.Fragment, { key: "stage" }, Small(stage.text + (built > 0 ? " · " + Math.round((100 * occ) / built) + "% occupied" : "") + (day.r + day.j > 0 ? " · +" + fmt(day.r + day.j) + " people last day" : "") + (round && done ? " · new transit" : ""))),
      UI.Progress ? h(UI.Progress, { key: "bar", value: Math.round((100 * built) / z.capacity), className: "h-1" }) : null,
    ];
    if (!open) return h("div", { className: "flex flex-col gap-2 rounded border p-2 shrink-0" }, ...summary);
    const nearby = mergeGroup(z, true).filter((o) => o !== z);
    return h(
      "div",
      { className: "flex flex-col gap-2 rounded border p-2 shrink-0" },
      ...summary,
      Small("Last day: +" + fmt(day.r) + " residents · +" + fmt(day.j) + " jobs" + (z.model === "build" ? " · " + money(zoneRentDay(z)) + " rent" : "")),
      Small("So far: +" + fmt(z.occR) + " residents · +" + fmt(z.occJ) + " jobs of " + fmt(z.capacity) + " · spent " + money(z.spent || 0) + (z.earned > 0 ? " · earned " + money(z.earned) : "")),
      Small("Rent: " + (z.model === "build" ? "" : "none while rezoned. Funded, it would be ") + rentText(rate) + " per person a day (" + rentArea(rate.area) + ")"),
      // @dev-start
      h("div", { className: "grid grid-cols-2 gap-2" }, h(Opt, { onClick: () => advanceZone(z.id, 14) }, "Test: +14 Days"), h(Opt, { onClick: () => completeZone(z.id) }, "Test: Finish")),
      // @dev-end
      accel
        ? h(Ask, {
            id: "accel-" + z.id,
            label: (accel.permits ? accel.label : "Skip " + accel.shown.replace("day", "Day")) + " (" + money(accel.cost) + ")",
            text: accel.permits ? "Building can start now, " + accel.shown + " sooner, for " + money(accel.cost) + "." : accel.label + " move this zone " + accel.shown + " ahead for " + money(accel.cost) + ". The rest of the game doesn't skip.",
            yes: "Pay " + money(accel.cost),
            onYes: () => accelerateZone(z.id),
          })
        : null,
      round && done
        ? h(Ask, {
            id: "round-" + z.id,
            label: "New Round (" + money(round.cost) + ")",
            text: round.what + " since this zone was planned, so there's room for " + fmt(round.capacity) + " people, up from " + fmt(z.capacity) + ". Some buildings are replaced by taller ones, nearest the new transit first. Buildings you edited stay." + (z.model === "build" ? "" : " Permits take " + permitDays(z) + " days."),
            yes: "Pay " + money(round.cost),
            onYes: () => startRound(z.id),
          })
        : round
          ? Small("This zone has " + round.what + " since it was planned. That already speeds up growth here. Once the zone is finished, a new round of building adds more room.")
          : null,
      canFund
        ? h(Ask, {
            id: "fund-" + z.id,
            label: "Fund Construction (" + money(zoneFundCost(z, t)) + ")",
            text: "You pay " + money(zoneFundCost(z, t)) + " to build the rest of this zone yourself, and collect its rent: about " + money(z.capacity * rate.day) + " a day when full. This can't be undone.",
            yes: "Pay " + money(zoneFundCost(z, t)),
            onYes: () => fundZone(z.id),
          })
        : null,
      mi && mi.ok
        ? h(Ask, {
            id: "merge-" + z.id,
            label: "Merge " + mi.group.length + " Zones (" + (mi.cost > 0 ? money(mi.cost) : "free") + ")",
            text: "Turns " + mi.group.map((g) => g.name).join(", ") + " into one District with room for " + fmt(mi.capacity) + " people" + (mi.capacity > mi.planned ? ", up from " + fmt(mi.planned) : "") + ". Every zone keeps its outline. This can't be undone.",
            yes: mi.cost > 0 ? "Pay " + money(mi.cost) : "Merge",
            onYes: () => mergeZones(z.id),
          })
        : null,
      nearby.length > 1 || nearby.some((o) => mergeSkip.has(z.id + ">" + o.id))
        ? h(
            Expander,
            { id: "merge-" + z.id, title: "which zones to merge", defaultOpen: false },
            nearby.map((o) => {
              const k = z.id + ">" + o.id, on = !mergeSkip.has(k);
              return h(OnOff, { key: o.id, label: o.name, value: on, onChange: (v) => (v ? mergeSkip.delete(k) : mergeSkip.add(k), emit()) });
            })
          )
        : null,
      h(Opt, { disabled: state.draw.phase !== "idle", onClick: () => startReshape(z.id) }, "Edit Outline"),
      h(
        "div",
        { className: "grid grid-cols-2 gap-2" },
        h(Opt, { disabled: state.draw.phase !== "idle", onClick: () => startStreets(z.id) }, (zoneUserStreets(z).length ? "Edit Streets (" + zoneUserStreets(z).length + ")" : "Draw Streets")),
        h(Opt, { disabled: state.draw.phase !== "idle", onClick: () => startProtect(z.id) }, zoneProtected(z).length ? "Protected Areas (" + zoneProtected(z).length + ")" : "Protect Areas")
      ),
      h(
        Expander,
        { id: "zone-" + z.id, title: "rename, delete and more", defaultOpen: false },
        h(NameField, { key: "name-" + z.id, zone: z }),
        z.density === "high" || z.density === "district"
          ? h(LimitSlider, { key: "lim-" + z.id + "-" + (z.maxHeight || 0), label: "Height limit" + (z.model === "build" ? " (raising it costs, lowering refunds unbuilt space)" : ""), value: z.maxHeight || null, onApply: (v) => setZoneMaxHeight(z.id, v) })
          : null,
        mi && !mi.ok ? Small(mi.group.length + " zones are within 400 m of each other. " + (mi.an.heightCap ? "They can't become a District: it would be within " + AIRPORT_LIMIT_M / 1000 + " km of an airport." : "A District needs 2+ lines in the combined area (now " + mi.an.lines + ").")) : null,
        built < z.capacity
          ? h(Ask, { id: "stop-" + z.id, label: "Stop Development", text: "No more buildings go up here, and the zone's room for people shrinks to what is built. What's there stays. This can't be undone.", yes: "Stop", danger: true, onYes: () => stopZone(z.id) })
          : null,
        deleteAsk !== z.id
          ? h(Opt, { disabled: !state.ready || state.draw.phase !== "idle", onClick: () => ((deleteAsk = z.id), emit()) }, "Delete Zone…")
          : h(
              "div",
              { className: "flex flex-col gap-2 rounded border p-2" },
              Small("Deletes " + z.name + ": its buildings, the people it added and the people who moved in go away, and the game's old buildings come back. Money spent is not refunded. Save afterwards to keep it."),
              h("div", { className: "grid grid-cols-2 gap-2" }, h(Opt, { danger: true, onClick: () => deleteZone(z.id) }, "Delete"), h(Opt, { onClick: () => ((deleteAsk = null), emit()) }, "Cancel"))
            ),
      )
    );
  }

  function SiteRow(props) {
    const site = props.site;
    const t = props.now;
    const pct = Math.min(100, Math.round(((site.residents + site.jobs) / sitePotential(site)) * 100));
    const st = siteStatus(site, t);
    let status = { planning: "planning", building: pct + "% built", built: "built out", idle: "no service" }[st];
    if (st === "planning") status = "planning, " + Math.max(1, Math.ceil(TUNING.PLANNING_DAYS - (t - site.openedT) / DAY)) + "d left";
    return h(
      "div",
      { className: "flex justify-between gap-2 px-1 py-1 rounded cursor-pointer hover:bg-muted", title: "Show on map", onClick: () => flyTo(site.location) },
      h("span", { className: "text-sm truncate" }, site.name),
      h("span", { className: "text-xs text-muted-foreground whitespace-nowrap" }, "+" + fmt(site.residents + site.jobs) + " · " + status)
    );
  }

  // If drawing the panel ever fails, show a short note and a retry button instead of breaking the
  // game's interface.
  const Boundary =
    React.Component &&
    class extends React.Component {
      constructor(props) {
        super(props);
        this.state = { err: null };
      }
      static getDerivedStateFromError(err) {
        return { err };
      }
      componentDidCatch(err) {
        report("panel", err);
      }
      render() {
        if (!this.state.err) return this.props.children;
        return h("div", { className: "flex flex-col gap-2 p-3" }, Small("Ultimate TOD hit a problem drawing this panel. Your game and zones are fine."), h(Opt, { active: true, onClick: () => this.setState({ err: null }) }, "Try Again"));
      }
    };
  function SafePanel() {
    return Boundary ? h(Boundary, null, h(Panel)) : h(Panel);
  }
  function Panel() {
    useTodState();
    const s = state.settings;
    const L = state.ledger;
    if (!L || !state.ready) return h("div", { className: "flex flex-col gap-3 p-3" }, Label("Start or load a game to plan development around your stations."));
    const t = nowT();
    const zones = liveZones(L).sort((a, b) => b.createdT - a.createdT);
    const sites = Object.values(L.sites);
    let todR = 0, todJ = 0, rentDay = 0;
    for (const z of zones) {
      todR += z.occR;
      todJ += z.occJ;
      rentDay += zoneRentDay(z);
    }
    if (s.organic)
      for (const x of sites) {
        todR += x.residents;
        todJ += x.jobs;
      }
    const nextIn = Math.max(0, Math.ceil((L.lastCycleT + s.cycleDays * DAY - t) / DAY));
    const lc = state.lastCycle;
    const status = state.blocked
      ? "Paused: the game blocks population changes during challenges."
      : !s.enabled
        ? "Development is paused (see Advanced)."
        : s.cycleDays > 1
          ? "Next update in " + nextIn + " day" + (nextIn === 1 ? "" : "s") + "."
          : lc && lc.note ? "No growth in the last day: " + lc.note + "." : null;
    const siteList = sites.slice().sort((a, b) => b.residents + b.jobs - (a.residents + a.jobs) || String(a.name).localeCompare(String(b.name)));
    const today = lastDay(L), rentAll = rentSince(L, -1);
    const tr = state.tiers;
    const grow = (people, pct) => { const n = (people * pct * gamePace()) / 36500; return "+" + (n < 10 ? n.toFixed(1) : fmt(n)) + "/day"; };
    const pace = gamePace();

    return h(
      "div",
      // the whole panel scrolls; its contents keep their natural height
      { style: { height: "100%", maxHeight: "calc(100vh - 140px)", overflowY: "auto", overscrollBehavior: "contain" } },
      h(
        "div",
        { className: "flex flex-col gap-3 p-3 [&>*]:shrink-0", style: { minHeight: "min-content" } },
        h(DrawControls, null),
        // a tool in use has the panel to itself
        state.draw.phase !== "idle" ? null : h(React.Fragment, null,
        Divider(),
        h(
              "div",
              { className: "flex flex-col gap-2" },
              Section(s.organic ? "All Your Zones and Stations" : "All Your Zones"),
              Totals([
                ["Residents", "+" + fmt(today.r), "+" + fmt(todR)],
                ["Jobs", "+" + fmt(today.j), "+" + fmt(todJ)],
                L.moved > 0 ? ["Of these, moved from elsewhere in the city", fmt(today.moved), fmt(L.moved), true] : null,
                rentAll > 0 || rentDay > 0 ? ["Rent from funded zones", money(rentDay), money(rentAll)] : null,
              ]),
              rentAll > 0 || rentDay > 0 ? Small("Each day pays a month of rent. It is also under Revenue in the Financial Terminal, and TOD costs are under Other.") : null,
              status ? Small(status) : null,
              Divider()
            ),
        Section("TOD Zones" + (zones.length ? " (" + zones.length + ")" : "")),
        zones.length ? h(Expander, { id: "zones", title: "zones" }, zones.map((z) => h(ZoneRow, { key: z.id, zone: z, now: t }))) : Small("No zones yet. Press Draw Zone and outline an area near one of your stations."),
        Divider(),
        Section("City Growth"),
        tr ? Stats([["Near stations", grow(tr.nearPeople, tr.near)], ["No transit", grow(tr.farPeople, tr.far)], ["People near a station", Math.round(tr.share * 100) + "%"]]) : null,
        Small("Most growth lands near stations. TOD zones add more on top as they lease up."),
        s.organic && siteList.length ? h(Expander, { id: "sites", title: "stations attracting development (" + siteList.length + ")" }, siteList.map((site) => h(SiteRow, { key: site.id, site, now: t }))) : null,
        Divider(),
        Section("Display"),
        h(Choice, { label: "Growth pop-ups", value: s.notify === "day" ? "day" : s.notify ? "week" : "off", options: [{ value: "off", label: "Off" }, { value: "day", label: "Every Day" }, { value: "week", label: "Every 7 Days" }], onChange: (v) => setSetting("notify", v === "off" ? false : v) }),
        h(Choice, { label: "New buildings", value: s.buildingStyle, options: Object.keys(BUILDING_STYLES).map((k) => ({ value: k, label: BUILDING_STYLES[k].label })), onChange: (v) => setSetting("buildingStyle", v) }),
        h(Choice, { label: "New streets", value: s.roadStyle || "game", options: [{ value: "game", label: "Match Map" }, { value: "classic", label: "Classic Blue" }, { value: "custom", label: "Custom" }], onChange: (v) => setSetting("roadStyle", v) }),
        s.roadStyle === "custom"
          ? h("label", { className: "flex items-center justify-between gap-2 text-sm" }, "Street colour", h("input", { type: "color", value: hexOk(s.roadColor) || CLASSIC_ROAD, onChange: (e) => setSetting("roadColor", e.target.value), style: { width: 48, height: 28, background: "transparent", border: "none", cursor: "pointer" } }))
          : null,
        Small("Match Map follows the colours you pick in the game's map settings."),
        // @dev-start
        Divider(),
        h(
          Expander,
          { id: "devtools", title: "testing tools (dev build)", defaultOpen: false },
          h(Opt, { active: true, disabled: !s.enabled, onClick: () => {
            const r = runCycle("manual");
            if (r && r.note) notify("Nothing built: " + r.note + ".");
          } }, "Run Development Cycle Now"),
          Small("The two Test buttons on each zone only change that zone, not the game clock."),
          Section("Game Pace"),
          h(Choice, { value: s.gamePace || 1, options: GAME_PACES, onChange: (v) => setSetting("gamePace", v) }),
          Small((pace === 1 ? "Realistic speed" : "Everything runs " + pace + "× faster") + ": funded zones take ~" + (demoDays({}) + conDays({})) + " days, rezoning permits " + permitDays({}) + " days."),
          Section("Growth Tuning"),
          h(SliderRow, { label: "City growth: " + s.cityGrowth + "% per year" + (pace !== 1 ? " (×" + pace + " pace)" : ""), value: s.cityGrowth, min: 0, max: 5, step: 0.25, onChange: (v) => setSetting("cityGrowth", v) }),
          h(OnOff, { label: "Organic Growth: stations attract development", value: s.organic, onChange: (v) => setSetting("organic", v) }),
          s.organic ? h(SliderRow, { label: "Intensity: " + s.intensity + "× (about " + fmt(TUNING.BASE_POTENTIAL * s.intensity) + " people per single-line station)", value: s.intensity, min: 0.25, max: 3, step: 0.25, onChange: (v) => setSetting("intensity", v) }) : null,
          s.organic ? h(Choice, { label: "Speed", value: s.pace, options: [{ value: "slow", label: "Slow" }, { value: "normal", label: "Normal" }, { value: "fast", label: "Fast" }], onChange: (v) => setSetting("pace", v) }) : null,
          h(SliderRow, { label: "Pull of stations: growth is " + (s.nearGrowth || TUNING.NEAR_GROWTH_DEFAULT) + "× likelier near one", value: s.nearGrowth || TUNING.NEAR_GROWTH_DEFAULT, min: 1, max: 15, step: 1, onChange: (v) => setSetting("nearGrowth", v) }),
          h(SliderRow, { label: "Growth near stations tops out at " + (s.nearCap || TUNING.NEAR_CAP_DEFAULT) + "× the city rate" + (tr && tr.capped ? " (limiting now)" : ""), value: s.nearCap || TUNING.NEAR_CAP_DEFAULT, min: 1.5, max: 8, step: 0.5, onChange: (v) => setSetting("nearCap", v) }),
          h(SliderRow, { label: "Zone move-ins from areas without transit: " + s.relocate + "%", value: s.relocate, min: 0, max: 60, step: 5, onChange: (v) => setSetting("relocate", v) }),
          Small("Zones lease faster at busy hubs. People moving in come only from areas without transit, and no place loses more than " + Math.round(TUNING.RELOCATE_MAX_SHARE * 100) + "% of its people or jobs. Rezoned developers slow down while more than " + Math.round(TUNING.BRAKE_FREE * 100) + "% of what they built is empty."),
          h(Choice, { label: "Development cycle", value: s.cycleDays, options: CYCLE_CHOICES.map((d) => ({ value: d, label: d === 1 ? "Every day" : "Every " + d + " days" })), onChange: (v) => setSetting("cycleDays", v) }),
          h(OnOff, { label: "Development", value: s.enabled, onChange: (v) => setSetting("enabled", v) }),
          !wipeAsk
            ? h(Opt, { disabled: !state.ready, onClick: () => ((wipeAsk = true), emit()) }, "Wipe All TOD Changes…")
            : h(
                "div",
                { className: "flex flex-col gap-2 rounded border p-2" },
                Small("Removes every person TOD added, moves relocated people back, and clears all zones, streets and new buildings in this game. Money spent is not refunded. Save afterwards to keep it."),
                h("div", { className: "grid grid-cols-2 gap-2" }, h(Opt, { danger: true, onClick: wipeTod }, "Wipe Everything"), h(Opt, { onClick: () => ((wipeAsk = false), emit()) }, "Cancel"))
              )
        ),
        // @dev-end
        )
      )
    );
  }

  // ---------------------------------------------------------------- Financial Terminal
  // The modding API adds money without recording it as revenue, so the game's own table leaves rent out.
  // While that window is open, list rent there: Fares and TOD Rent under Revenue, with rent
  // included in the revenue, profit and margin figures. This only changes what the window shows.
  // @finance-start
  const bigMoney = (n) => {
    const a = Math.abs(n), s = n < 0 ? "-$" : "$";
    for (const [m, u] of [[1e12, "t"], [1e9, "b"], [1e6, "m"], [1e3, "k"]]) if (a >= m) return s + (a / m).toFixed(2) + u;
    return s + a.toFixed(0);
  };
  const readMoney = (txt) => {
    const m = /^(-?)\$(-?)([\d.,]+)([kmbt]?)$/i.exec(String(txt).trim());
    return m ? (m[1] || m[2] ? -1 : 1) * Number(m[3].replace(/,/g, "")) * ({ k: 1e3, m: 1e6, b: 1e9, t: 1e12 }[m[4].toLowerCase()] || 1) : NaN;
  };
  const shownText = new WeakMap(); // element -> { game: the game's own text, ours: what we put there }
  function gameText(el) {
    const rec = shownText.get(el);
    return rec && el.textContent === rec.ours ? rec.game : el.textContent;
  }
  function putText(el, txt) {
    const game = gameText(el);
    shownText.set(el, { game, ours: txt });
    if (el.textContent === txt) return;
    // change the game's own text node in place, so its interface can keep updating it
    if (el.childNodes.length === 1 && el.firstChild.nodeType === 3) el.firstChild.nodeValue = txt;
    else if (!el.childNodes.length || el.hasAttribute("data-tod")) el.textContent = txt;
  }
  const GOOD = "#16a34a", BAD = "#dc2626";
  function putColor(el, n) {
    const c = n >= 0 ? GOOD : BAD;
    if (el.getAttribute("data-tod-color") !== c) {
      el.setAttribute("data-tod-color", c);
      el.style.color = c;
    }
  }
  // rentFor(range) gives the rent for "24H", "48H", "14D" or "ALL"
  function patchFinance(dash, rentFor) {
    const title = Array.from(dash.querySelectorAll("div")).find((d) => !d.children.length && /^FINANCIAL SUMMARY/.test(d.textContent));
    const card = title && title.parentElement.parentElement;
    const rows = card && card.lastElementChild && card.lastElementChild.lastElementChild;
    const rev = rows && rows.firstElementChild, prof = rows && rows.lastElementChild;
    if (!rev || !prof || rev === prof || rev.children.length !== 4 || prof.children.length !== 4) return false;
    if (rev.children[0].textContent !== "REVENUE" || prof.children[0].textContent !== "PROFIT") return false;
    const range = (/(24H|48H|14D|ALL)\s*$/.exec(title.textContent) || [])[1] || "24H";
    const rent = rentFor(range);
    const fares = readMoney(gameText(rev.children[1])), profit = readMoney(gameText(prof.children[1]));
    if (!isFinite(fares) || !isFinite(profit)) return false;
    // the game averages over the hours or days it lists: work that number out from its own rows
    let periods = { "24H": 25, "48H": 49, "14D": 14, ALL: 14 }[range];
    for (const row of [rev, rows.children[rev.nextElementSibling && rev.nextElementSibling.hasAttribute("data-tod") ? 3 : 1]]) {
      const a = readMoney(gameText(row.children[1])), b = readMoney(gameText(row.children[2]));
      if (a > 0 && b > 0) {
        periods = Math.max(1, Math.round(a / b));
        break;
      }
    }
    const total = fares + rent, net = profit + rent;
    const pct = (a, b) => (b > 0 ? ((a / b) * 100).toFixed(2) : "0.0") + "%";
    // two rows of our own, styled like the game's expense rows
    let subs = Array.from(rows.children).filter((r) => r.hasAttribute("data-tod"));
    if (subs.length !== 2) {
      subs.forEach((r) => r.remove());
      subs = ["├ Fares", "└ TOD Rent"].map((name) => {
        const row = document.createElement("div");
        row.className = "grid grid-cols-12 gap-x-1 font-mono py-0.5 hover:bg-muted pl-2";
        row.setAttribute("data-tod", "finance");
        ["col-span-4 text-orange-600 dark:text-orange-500", "col-span-3 text-right text-foreground", "col-span-2 text-right text-muted-foreground", "col-span-3 text-right text-muted-foreground"].forEach((c, i) => {
          const cell = document.createElement("div");
          cell.className = c;
          cell.setAttribute("data-tod", "finance");
          if (!i) cell.textContent = name;
          row.appendChild(cell);
        });
        return row;
      });
      rev.after(subs[0], subs[1]);
    }
    [fares, rent].forEach((v, i) => {
      putText(subs[i].children[1], bigMoney(v));
      putText(subs[i].children[2], bigMoney(v / periods));
      putText(subs[i].children[3], pct(v, total));
    });
    putText(rev.children[1], bigMoney(total));
    putText(rev.children[2], bigMoney(total / periods));
    putText(prof.children[1], bigMoney(net));
    putText(prof.children[2], bigMoney(net / periods));
    putText(prof.children[3], pct(net, total));
    for (const c of prof.children) putColor(c, net);
    // the strip along the top: cash, revenue, expenses, profit and margin over the last day
    const strip = Array.from(dash.querySelectorAll("div")).find((d) => d.children.length === 5 && /grid-cols-5/.test(d.className));
    if (strip) {
      const cell = (i) => strip.children[i].lastElementChild;
      const r1 = readMoney(gameText(cell(1))), p1 = readMoney(gameText(cell(3))), rent1 = rentFor("24H");
      if (isFinite(r1) && isFinite(p1)) {
        putText(cell(1), bigMoney(r1 + rent1));
        putText(cell(3), bigMoney(p1 + rent1));
        putText(cell(4), pct(p1 + rent1, r1 + rent1));
        putColor(cell(3), p1 + rent1);
        putColor(cell(4), r1 + rent1 > 0 ? p1 + rent1 : -1);
      }
    }
    return true;
  }
  // @finance-end
  const RENT_DAYS = { "24H": 1, "48H": 2, "14D": 14 };
  function rentForRange(range) {
    const L = state.ledger;
    return L ? rentSince(L, RENT_DAYS[range] ? nowT() - RENT_DAYS[range] * DAY : -1) : 0;
  }
  let financeWatch = null;
  function watchFinance() {
    if (typeof MutationObserver !== "function" || typeof document === "undefined" || !document.body) return;
    let seen = null, inner = null;
    const patch = guard("financial terminal", () => {
      const L = state.ledger;
      if (!seen || !seen.isConnected || !L || !state.ready) return;
      // nothing to list until the player has funded something
      if (rentLog(L).length || liveZones(L).some((z) => z.model === "build")) patchFinance(seen, rentForRange);
    });
    // the window is added straight to the page's body, so only the body's own children are watched
    const look = guard("financial terminal", () => {
      const dash = document.querySelector('[data-mod-id="financial-dashboard"]');
      if (dash === seen) return;
      if (inner) inner.disconnect();
      seen = dash;
      inner = null;
      if (!dash) return;
      inner = new MutationObserver(patch); // our own changes settle at once: a second pass finds nothing to do
      inner.observe(dash, { childList: true, characterData: true, subtree: true });
      patch();
    });
    if (financeWatch) financeWatch.disconnect();
    financeWatch = new MutationObserver(look);
    financeWatch.observe(document.body, { childList: true });
    look();
  }
  watchFinance();

  // ---------------------------------------------------------------- wiring
  let mapHandlersFor = null;
  api.hooks.onMapReady(guard("map ready", (map) => {
    mapRef = map;
    layersFresh = false;
    refreshMap(true);
    if (mapHandlersFor !== map) {
      mapHandlersFor = map;
      try {
        map.on("styledata", guard("styledata", () => {
          if (!map.getLayer(LYR.buildings) || !map.getSource(SRC.zones)) {
            layersFresh = false;
            refreshMap(true);
          } else {
            applyColors(); // the game's palette may have changed
            safe(hideNames);
          }
        }));
        map.on("click", guard("click", onMapClick));
        map.on("moveend", guard("moveend", () => {
          scheduleScan();
          setTimeout(guard("ground", readGround), 700); // once the tiles are in
          if (airShown()) refreshAir();
        }));
        map.on("pitch", guard("pitch", syncPitch));
        map.on("styledata", () => setTimeout(guard("shadows", keepAboveShadows), 0)); // shadows can be switched on later
        let roadsT = null; // the game adds its roads after us on load, and again when it redraws them
        map.on("styledata", () => { if (!roadsT) roadsT = setTimeout(guard("roads", () => { roadsT = null; keepAboveRoads(); safe(syncRoads3d); safe(hookLines); safe(hideNames); }), 0); });
        map.on("render", watchBeds);
        map.on("dblclick", guard("dblclick", onMapDblClick));
        map.on("mousemove", guard("mousemove", onMapMove));
        map.on("mousemove", guard("construction", hookWorldSoon));
        map.on("mousedown", guard("mousedown", startBox));
        map.on("mousedown", guard("mousedown", startGrab));
        map.on("contextmenu", guard("contextmenu", onMapContextMenu));
      } catch (e) {
        /* ignore */
      }
    }
    if (!panelRegistered) {
      panelRegistered = true;
      try {
        api.ui.addFloatingPanel({ id: PANEL_ID, title: DEV ? "Ultimate TOD (Dev)" : "Ultimate TOD", icon: "Building2", defaultWidth: 500, defaultHeight: 700, minWidth: 380, minHeight: 320, render: SafePanel });
      } catch (e) {
        console.error(TAG + " could not add panel", e);
      }
    }
    setTimeout(guard("map ready", () => ensureSession("map ready")), 1500);
  }));

  window.addEventListener("beforeunload", guard("quit", () => saveTimer && saveLedger()));
  window.addEventListener("keydown", guard("keys", (e) => {
    if (e.key === "Escape" && state.draw.phase !== "idle") cancelDrawing();
    else if ((state.draw.phase === "shape" || state.draw.phase === "reshape" || state.draw.phase === "wipe" || state.draw.phase === "streets" || state.draw.phase === "protect") && !/input|textarea|select/i.test((e.target && e.target.tagName) || "") && (e.key === "Backspace" || e.key === "Delete" || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z"))) {
      e.preventDefault();
      e.stopPropagation();
      undoPoint();
    }
  }), true); // capture: runs before the game's own shortcuts

  api.hooks.onGameLoaded(guard("game loaded", () => loadSession("save loaded")));
  api.hooks.onGameInit(guard("new game", () => setTimeout(guard("new game", () => ensureSession("new game")), 1500)));
  api.hooks.onDayChange(guard("day change", onDay));
  api.hooks.onStationBuilt(guard("station built", () => {
    if (state.ready) {
      syncSites(operatingStations(), nowT());
      emit();
    }
  }));
  api.hooks.onGameEnd(guard("game end", () => {
    if (saveTimer) saveLedger(); // write any batched growth before the game closes
    loadGen++;
    state.ready = false;
    state.sessionId = null;
    state.ledger = null;
    state.lastCycle = null;
    state.draw = { phase: "idle", station: null, verts: [], hover: null, proposal: null };
    emit();
    refreshMap(true);
  }));

  // internals for the automated tests (only when the test harness asks for them)
  if (DEV || window.__TOD_TEST__) window.__TOD = { hookWorld, hookRoads, hookBuildings, startWipe, wipe, wipeHits, undoWipe, wipedSet, hookLines, linesBehind, flat, syncRoads3d, SOURCE_DATA, relimitTowers, lotOv, ringFrame, constructionMassing, reshapeInfo, reshapeZone, startReshape, handleAt, standingBuildings, zoneFootprints, lotStages, trackBeds, offTracks, meetRoads, streetsData, keepAboveRoads, goneNames, hideNames, litColor, blocksNear, startBox, moveBox, endBox, readGround, ground, gridOf, cityBlockAt, closedData, roadsInPolygon, roundInfo, startRound, lotStages, tellRounds, runways, parseRunways, airAt, airFactor, airRaster, airportGroups, refreshAir, loadRunways, skipZone: advanceZone, state, zoneUserStreets, zoneProtected, cityChanged, startProtect, finishArea, saveProtected, protectedFrac, clipLines, inProtected, fillZoneGaps, zonePointWeights, zoneTargetPoint, standingBuildings, standingLegacy, buildingsData, newLotFrac, setSetting, zoneBuiltNow, undoPoint, accelerateZone, accelInfo, runCycle, mergeZones, mergeInfo, analyzeArea, createZone, zoneProposal, fundZone, stopZone, startDrawing, cancelDrawing, startStreets, finishStreet, saveStreets, onMapClick, planStreets, loadRoads, roads, towerMassing, scanGameBuildings, setZoneMaxHeight, applied, heightFactor, keepAboveShadows, deleteZone, startPickDelete, zoneAt, onMapMove, drawData, adoptApplied, repairMoves, pickAt, deleteProtected, lineAt, crownZone, densityAllowed, hubOf, zoneShare, costPerPerson, autoStreetsOn, renameZone, buildingColors, roadColorNow, applyColors, buildingAt, setBuildingEdit, startPickBuilding, selectedBuilding, lotEdit, lotRing, editKey, buildingsData, scaleRing, remapEdits, lotH, moveBuilding, lotGone, lotCenter, editableLots, rentLog, rentSince, rentForRange, lastDay, zoneRentDay, rentRate, joinOutlines, pointInPolygon, waterOver, isWater, lotInWater, checkWater, mergeSkip, outlinesOf, zonesData, operatingStations, fillZone, zoneFootprints, indexRoads, openLists, fillZones, reflowZone, stampEdits, pinnedLots };
  // @dev-start
  Object.assign(window.__TOD, { completeZone, wipeTod });
  // @dev-end

  loadSettings();
  console.log(TAG + " v" + MOD_VERSION + " loaded (API " + api.version + ", " + (nativePersistence ? "native demand persistence" : "ledger replay") + ")");
})();
