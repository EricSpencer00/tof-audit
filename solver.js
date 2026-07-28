// Time-of-flight geometry and inference. No DOM in here — index.html renders,
// this decides — so the whole chain from raw round trips to a verdict can be
// exercised by test/solver.test.js against synthetic timings.
//
// Loaded as a plain <script> in the browser (exports window.TOF) and required
// by the tests, so it must stay free of module syntax.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TOF = api;
})(typeof self !== 'undefined' ? self : this, function () {
'use strict';

const KM_PER_MS  = 200;    // ~2/3 c in fibre
const DETOUR     = 1.35;   // real routes are longer than the great circle
const R_EARTH    = 6371;
const HALF_WORLD = Math.PI * R_EARTH;   // 20,015 km — nowhere on Earth is farther

// Everything that isn't propagation: TLS resumption, server handling, and any
// proxy or VPN hop the browser sits behind. It is the same on every probe, so
// it behaves exactly like GPS clock bias — an unknown solved for alongside
// position, not a constant. Runs behind a corporate proxy carry hundreds of ms.
const DEFAULT_OVERHEAD = 15;
const MAX_OVERHEAD     = 400;

// Timing noise we tolerate before calling a reading physically impossible.
// Two thresholds, deliberately different: the solver is held to the tighter one
// so its answer stays well inside the lens, while an accusation needs the looser
// one to clear. If they were equal, a fit that spent its whole noise allowance
// would land exactly on the line and read as a violation of its own bound.
const JITTER_MS = 3;                                    // reporting: slow to accuse
const SOLVE_JITTER_MS = 1.5;                            // solving: quick to stay feasible
const JITTER_KM = JITTER_MS * KM_PER_MS / 2 / DETOUR;   // ~222 km

const LOOSE_KM = 8900;   // a fix that can wander this far was never constrained
const NEAR_KM  = 400;    // don't call a city "nearest" if it is farther than this

const rangeKm   = (rtt, oh) => Math.max(0, rtt - oh) / 2 * KM_PER_MS / DETOUR;
const predictMs = (km, oh)  => oh + km * DETOUR / KM_PER_MS * 2;

function haversine(a, b, c, d) {
  const r = Math.PI / 180;
  const dLat = (c - a) * r, dLon = (d - b) * r;
  const h = Math.sin(dLat / 2) ** 2 +
            Math.cos(a * r) * Math.cos(c * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(h)));
}

// How badly one probe is explained, as a function of predicted-minus-measured.
//
//   d <= 0          the route was slower than the straight line — ordinary
//                   congestion, weight 1.
//   0 < d <= JITTER predicting slightly long is timing noise, weight 4.
//   d >  JITTER     the position requires light to arrive earlier than it did.
//                   That is not slow routing, it is impossible, so the cost
//                   climbs steeply and the solver cannot buy its way out of it
//                   by fitting the other probes better.
//
// Deliberately continuous and C1 at both breakpoints: the overhead search below
// relies on this being convex in d, and a step discontinuity would break it.
const OVER_W = 4;
const HARD_W = 20000;
function penalty(d) {
  if (d <= 0) return d * d;
  if (d <= SOLVE_JITTER_MS) return OVER_W * d * d;
  const e = d - SOLVE_JITTER_MS;
  return OVER_W * SOLVE_JITTER_MS * SOLVE_JITTER_MS
       + 2 * OVER_W * SOLVE_JITTER_MS * e
       + HARD_W * e * e;
}

// Predicted round trip from a position to every anchor, minus what was measured.
function deltas(lat, lon, live) {
  return live.map(n =>
    haversine(lat, lon, n.a.lat, n.a.lon) * DETOUR / KM_PER_MS * 2 - n.rtt);
}

function residual(lat, lon, live, oh) {
  let err = 0;
  for (const c of deltas(lat, lon, live)) err += penalty(oh + c);
  return err;
}

// Overhead is the same stack on every probe, so fit it once per run rather than
// assuming 15 ms — it is the single largest systematic error in the estimate.
// penalty() is convex, so the sum is convex in overhead and a ternary search
// lands on it exactly; stepping a fixed grid leaves tens of km of bias.
function fitAt(lat, lon, live) {
  const c = deltas(lat, lon, live);          // independent of overhead
  const at = oh => { let e = 0; for (const ci of c) e += penalty(oh + ci); return e; };
  let lo = 0, hi = MAX_OVERHEAD;
  for (let i = 0; i < 34; i++) {
    const m1 = lo + (hi - lo) / 3, m2 = hi - (hi - lo) / 3;
    if (at(m1) < at(m2)) hi = m2; else lo = m1;
  }
  const oh = (lo + hi) / 2;
  return { err: at(oh), oh };
}

// Coarse sweep, then repeatedly tighten the box around the winner. A single 2°
// pass would quantise every answer to ~220 km no matter how good the data.
function locate(live) {
  let best = null;
  for (let lat = -56; lat <= 72; lat += 2)
    for (let lon = -180; lon < 180; lon += 2) {
      const f = fitAt(lat, lon, live);
      if (!best || f.err < best.err) best = { lat, lon, ...f };
    }
  for (const [span, step] of [[2, 0.5], [0.5, 0.12], [0.12, 0.03], [0.03, 0.008]]) {
    const c = best;
    for (let lat = c.lat - span; lat <= c.lat + span + 1e-9; lat += step)
      for (let lon = c.lon - span; lon <= c.lon + span + 1e-9; lon += step) {
        if (lat < -85 || lat > 85) continue;
        const f = fitAt(lat, lon, live);
        if (f.err < best.err) best = { lat, lon, ...f };
      }
  }
  // How far can the answer move before the fit meaningfully degrades? That, not
  // the grid step, is the honest precision of this method.
  const tol = best.err * 1.25 + 4;
  let radius = 0;
  for (let b = 0; b < 24; b++) {
    const brg = b / 24 * Math.PI * 2;
    let lo = 0, hi = 9000;                             // km along this bearing
    for (let it = 0; it < 14; it++) {
      const mid = (lo + hi) / 2;
      const dLat = mid / 111.32 * Math.cos(brg);
      const dLon = mid / (111.32 * Math.max(0.15, Math.cos(best.lat * Math.PI / 180))) * Math.sin(brg);
      if (residual(best.lat + dLat, best.lon + dLon, live, best.oh) <= tol) lo = mid; else hi = mid;
    }
    radius = Math.max(radius, lo);
  }
  best.radius = radius;
  return best;
}

// Which probes rule this position out? A round trip is an upper bound on
// distance — congestion can only ever make a link look longer — so a position
// farther from an anchor than its reply allows is not merely a poor fit, it is
// excluded. Pass oh = 0 for the airtight version: zero connection overhead is
// the most generous reading physically available, so a violation there cannot
// be explained away by an unusual stack.
function violations(lat, lon, live, oh, slackKm = JITTER_KM) {
  const out = [];
  for (const n of live) {
    const ceilKm = rangeKm(n.rtt, oh);
    const distKm = haversine(lat, lon, n.a.lat, n.a.lon);
    if (distKm - ceilKm > slackKm)
      out.push({ city: n.a.city, rtt: n.rtt, distKm, ceilKm, excessKm: distKm - ceilKm });
  }
  return out.sort((a, b) => b.excessKm - a.excessKm);
}

function nearestCity(lat, lon, cities) {
  return cities.map(c => ({ name: c[0], d: haversine(lat, lon, c[1], c[2]) }))
               .sort((a, b) => a.d - b.d)[0];
}

const TITLES = {
  flag:  'Mismatch — flagged for review',
  loose: 'Inconclusive — the timings did not pin you down',
  soft:  'Outside this run’s estimate',
  clear: 'Consistent with file',
};

// Decide what this run actually proved about the declared location. Each level
// is defined by a test that was really run, so the prose keyed off it can only
// claim what was checked.
function verdict({ fix, live, declared, cities }) {
  const gap = haversine(fix.lat, fix.lon, declared.lat, declared.lon);

  const impossible = violations(declared.lat, declared.lon, live, 0);
  const unlikely   = violations(declared.lat, declared.lon, live, fix.oh);
  const loose      = fix.radius >= LOOSE_KM;

  const nearest = cities && cities.length ? nearestCity(fix.lat, fix.lon, cities) : null;
  const near = nearest && nearest.d <= NEAR_KM ? nearest : null;

  const fastest = live.slice().sort((a, b) => a.rtt - b.rtt)[0];
  const closest = {
    city: fastest.a.city,
    rtt: fastest.rtt,
    ceilKm: rangeKm(fastest.rtt, fix.oh),
  };

  let level;
  if (impossible.length) level = 'flag';   // beats everything: physically excluded
  else if (loose)        level = 'loose';  // nothing was constrained, so conclude nothing
  else if (unlikely.length || gap > fix.radius) level = 'soft';
  else                   level = 'clear';

  return { level, title: TITLES[level], gap, loose, impossible, unlikely, near, closest };
}

const ANCHORS = [
  { host: 's3.us-east-1.amazonaws.com',      city: 'N. Virginia',   cc: 'US', lat: 38.9,  lon: -77.4 },
  { host: 's3.us-west-1.amazonaws.com',      city: 'N. California', cc: 'US', lat: 37.4,  lon: -121.9 },
  { host: 's3.sa-east-1.amazonaws.com',      city: 'São Paulo',     cc: 'BR', lat: -23.5, lon: -46.6 },
  { host: 's3.eu-west-1.amazonaws.com',      city: 'Dublin',        cc: 'IE', lat: 53.3,  lon: -6.2 },
  { host: 's3.eu-central-1.amazonaws.com',   city: 'Frankfurt',     cc: 'DE', lat: 50.1,  lon: 8.7 },
  { host: 's3.ap-south-1.amazonaws.com',     city: 'Mumbai',        cc: 'IN', lat: 19.1,  lon: 72.9 },
  { host: 's3.ap-northeast-1.amazonaws.com', city: 'Tokyo',         cc: 'JP', lat: 35.7,  lon: 139.7 },
  { host: 's3.ap-southeast-2.amazonaws.com', city: 'Sydney',        cc: 'AU', lat: -33.9, lon: 151.2 },
];

const CITIES = [
  ['Chicago',41.9,-87.6],['New York',40.7,-74.0],['Toronto',43.7,-79.4],['Miami',25.8,-80.2],
  ['Denver',39.7,-105.0],['Los Angeles',34.1,-118.2],['Seattle',47.6,-122.3],['Houston',29.8,-95.4],
  ['Atlanta',33.7,-84.4],['Dallas',32.8,-96.8],['Phoenix',33.4,-112.1],['Minneapolis',45.0,-93.3],
  ['Mexico City',19.4,-99.1],['Bogotá',4.7,-74.1],['São Paulo',-23.5,-46.6],['Buenos Aires',-34.6,-58.4],
  ['Lisbon',38.7,-9.1],['London',51.5,-0.1],['Dublin',53.3,-6.2],['Paris',48.9,2.4],
  ['Madrid',40.4,-3.7],['Barcelona',41.4,2.2],['Amsterdam',52.4,4.9],['Berlin',52.5,13.4],
  ['Frankfurt',50.1,8.7],['Warsaw',52.2,21.0],['Rome',41.9,12.5],['Athens',38.0,23.7],
  ['Istanbul',41.0,29.0],['Kyiv',50.5,30.5],['Stockholm',59.3,18.1],['Reykjavík',64.1,-21.9],
  ['Moscow',55.8,37.6],['Dubai',25.2,55.3],['Tel Aviv',32.1,34.8],['Cairo',30.0,31.2],
  ['Lagos',6.5,3.4],['Nairobi',-1.3,36.8],['Cape Town',-33.9,18.4],['Mumbai',19.1,72.9],
  ['Bengaluru',13.0,77.6],['Bangkok',13.8,100.5],['Singapore',1.35,103.8],['Bali',-8.4,115.2],
  ['Ho Chi Minh City',10.8,106.7],['Hong Kong',22.3,114.2],['Seoul',37.6,127.0],['Tokyo',35.7,139.7],
  ['Sydney',-33.9,151.2],['Auckland',-36.8,174.8],['Honolulu',21.3,-157.9],['Medellín',6.2,-75.6],
  ['Tbilisi',41.7,44.8],['Cape Verde',14.9,-23.5],
];

return {
  KM_PER_MS, DETOUR, R_EARTH, HALF_WORLD, DEFAULT_OVERHEAD, MAX_OVERHEAD,
  JITTER_MS, SOLVE_JITTER_MS, JITTER_KM, LOOSE_KM, NEAR_KM, TITLES, ANCHORS, CITIES,
  rangeKm, predictMs, haversine, penalty, residual, fitAt, locate,
  violations, nearestCity, verdict,
};
});
