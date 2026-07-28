const test = require('node:test');
const assert = require('node:assert');
const T = require('../solver.js');

const { ANCHORS, CITIES, haversine, rangeKm, locate, violations, verdict } = T;

const at = name => {
  const c = CITIES.find(c => c[0] === name);
  if (!c) throw new Error(`no such city in CITIES: ${name}`);
  return { name, lat: c[1], lon: c[2] };
};

// Round trips a browser at (lat, lon) would actually measure, given a stack
// overhead and any per-city inflation (congestion, detours, a tunnel).
function synth(lat, lon, oh, inflate = {}) {
  return ANCHORS.map(a => ({
    a,
    rtt: T.predictMs(haversine(lat, lon, a.lat, a.lon), oh) + (inflate[a.city] || 0),
  }));
}

// Every probe's round trip is an upper bound on distance. Whatever the solver
// returns has to respect all of them, or the page is quoting a position its own
// numbers exclude.
function feasible(fix, live, oh) {
  return violations(fix.lat, fix.lon, live, oh);
}

test('rangeKm and predictMs are inverses', () => {
  for (const km of [0, 500, 4000, 12000]) {
    assert.ok(Math.abs(rangeKm(T.predictMs(km, 22), 22) - km) < 1e-6);
  }
});

test('penalty is convex, and steepest where a reading would be impossible', () => {
  // A discontinuity here would break the ternary search over overhead.
  let prevSlope = -Infinity;
  for (let d = -20; d < 20; d += 0.25) {
    const slope = (T.penalty(d + 1e-4) - T.penalty(d)) / 1e-4;
    assert.ok(slope >= prevSlope - 1e-3, `slope decreased at d=${d}`);
    prevSlope = slope;
  }
  // 10 ms of impossible arrives-too-early costs far more than 10 ms of slow route
  assert.ok(T.penalty(10) > 50 * T.penalty(-10));
});

test('locate recovers a clean position and its overhead', () => {
  const truth = at('Chicago');
  const fix = locate(synth(truth.lat, truth.lon, 22));
  assert.ok(haversine(fix.lat, fix.lon, truth.lat, truth.lon) < 25,
    `landed ${haversine(fix.lat, fix.lon, truth.lat, truth.lon).toFixed(0)} km away`);
  assert.ok(Math.abs(fix.oh - 22) < 1.5, `overhead ${fix.oh.toFixed(1)} ms`);
});

test('the fix never violates a probe ceiling, even when long hauls are inflated', () => {
  // The bug this guards: with a merely 4x penalty on impossible readings, the
  // solver traded one hard violation for a better fit on six inflated links and
  // reported a position 1,668 km from an anchor whose reply allowed 1,031 km.
  const truth = at('Chicago');
  const live = synth(truth.lat, truth.lon, 22, {
    'Dublin': 30, 'Frankfurt': 35, 'Mumbai': 40,
    'Tokyo': 30, 'Sydney': 45, 'São Paulo': 30,
  });
  const fix = locate(live);
  assert.deepStrictEqual(feasible(fix, live, fix.oh), [],
    'best fit sits outside a bound its own timings impose');
});

test('an honest location is consistent with its own timings', () => {
  const truth = at('Chicago');
  const live = synth(truth.lat, truth.lon, 22);
  const fix = locate(live);
  const v = verdict({ fix, live, declared: truth, cities: CITIES });
  assert.strictEqual(v.level, 'clear');
  assert.ok(v.gap <= fix.radius, 'clear verdict must really be inside the uncertainty');
});

test('a spoofed location is flagged, naming the probe that excludes it', () => {
  // Browser really in Chicago, claiming Tokyo.
  const live = synth(at('Chicago').lat, at('Chicago').lon, 22);
  const fix = locate(live);
  const v = verdict({ fix, live, declared: at('Tokyo'), cities: CITIES });
  assert.strictEqual(v.level, 'flag');
  assert.ok(v.impossible.length > 0);
  const worst = v.impossible[0];
  assert.ok(worst.distKm > worst.ceilKm, 'a flagged probe must actually be violated');
  assert.ok(ANCHORS.some(a => a.city === worst.city));
});

test('the flag survives a hostile stack: it assumes zero overhead', () => {
  // Someone could argue their proxy adds 200 ms. The airtight test grants them
  // zero overhead — the most generous reading physics allows — and still excludes.
  const live = synth(at('Chicago').lat, at('Chicago').lon, 22);
  const v = verdict({ fix: locate(live), live, declared: at('Tokyo'), cities: CITIES });
  assert.strictEqual(v.level, 'flag');
  assert.deepStrictEqual(violations(at('Tokyo').lat, at('Tokyo').lon, live, 0), v.impossible);
});

test('a large gap alone is never a mismatch when no probe excludes the city', () => {
  // The reported regression: gap 1,362 km with +/-1,001 km uncertainty was
  // called a mismatch by a fixed gap > 1200 threshold, even though the declared
  // city satisfied every measured ceiling.
  const truth = at('Chicago');
  const live = synth(truth.lat, truth.lon, 22, {
    'Dublin': 25, 'Frankfurt': 25, 'Mumbai': 35, 'Tokyo': 25, 'Sydney': 40,
  });
  const fix = locate(live);
  const v = verdict({ fix, live, declared: truth, cities: CITIES });
  assert.deepStrictEqual(v.impossible, [], 'precondition: nothing excludes Chicago');
  assert.notStrictEqual(v.level, 'flag');
});

test('an unconstrained run concludes nothing instead of claiming a match', () => {
  // A fix that can wander this far was never pinned down, so "consistent with
  // file" would be as empty as "consistent with everywhere".
  const live = synth(at('Chicago').lat, at('Chicago').lon, 22);
  const fix = { ...locate(live), radius: T.LOOSE_KM + 1 };
  const v = verdict({ fix, live, declared: at('Chicago'), cities: CITIES });
  assert.strictEqual(v.level, 'loose');
});

test('a physically excluded city is flagged even when the run is sloppy', () => {
  // Being unable to pin someone down does not un-exclude a city the timings
  // rule out — the hard test has to beat the "inconclusive" branch.
  const live = synth(at('Chicago').lat, at('Chicago').lon, 22);
  const fix = { ...locate(live), radius: T.LOOSE_KM + 1 };
  const v = verdict({ fix, live, declared: at('Tokyo'), cities: CITIES });
  assert.strictEqual(v.level, 'flag');
});

test('a slow run is never flagged for a city its own probes permit', () => {
  const live = ANCHORS.map(a => ({ a, rtt: 600 }));   // every circle huge
  const fix = locate(live);
  const v = verdict({ fix, live, declared: at('Chicago'), cities: CITIES });
  assert.deepStrictEqual(v.impossible, []);
  assert.notStrictEqual(v.level, 'flag');
});

test('clear is reserved for gaps actually inside the uncertainty', () => {
  // Guards the prose: the clear verdict says "inside this run's own uncertainty".
  const truth = at('Chicago');
  for (const inflate of [{}, { Sydney: 20 }, { Dublin: 15, Tokyo: 15 }]) {
    const live = synth(truth.lat, truth.lon, 22, inflate);
    const fix = locate(live);
    for (const declared of [at('Chicago'), at('Denver'), at('New York')]) {
      const v = verdict({ fix, live, declared, cities: CITIES });
      if (v.level === 'clear') {
        assert.ok(v.gap <= fix.radius,
          `clear claimed for a ${v.gap.toFixed(0)} km gap at +/-${fix.radius.toFixed(0)} km`);
        assert.deepStrictEqual(v.unlikely, []);
      }
    }
  }
});

test('a distant city is not offered as the nearest one', () => {
  const live = synth(31, -93, 22);            // rural Louisiana, nothing close by
  const fix = locate(live);
  const v = verdict({ fix, live, declared: at('Chicago'), cities: CITIES });
  if (v.near) {
    assert.ok(v.near.d <= T.NEAR_KM, `offered ${v.near.name} at ${v.near.d.toFixed(0)} km`);
  }
  // and with a deliberately sparse list there is simply no nearest city to name
  const sparse = CITIES.filter(c => ['Seattle', 'Tokyo', 'Dublin'].includes(c[0]));
  assert.strictEqual(verdict({ fix, live, declared: at('Chicago'), cities: sparse }).near, null);
});

test('the nearest city is never the declared one at a contradictory distance', () => {
  // "nearest major city Chicago, about 1,362 km from Chicago on file"
  const live = synth(31, -93, 22);
  const fix = locate(live);
  const v = verdict({ fix, live, declared: at('Chicago'), cities: CITIES });
  if (v.near && v.near.name === 'Chicago') assert.ok(Math.abs(v.near.d - v.gap) < 1);
});

test('every verdict level has a title', () => {
  for (const level of ['flag', 'loose', 'soft', 'clear']) {
    assert.ok(T.TITLES[level] && T.TITLES[level].length > 0);
  }
});
