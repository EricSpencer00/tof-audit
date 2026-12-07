# tof-audit

**[Live → ericspencer00.github.io/tof-audit](https://ericspencer00.github.io/tof-audit/)**

Light in fiber travels about 200 km per millisecond. That sets a hard floor on how fast a browser
can reach any given city — and no VPN, proxy, or edited location setting can move that floor.

This page times the round trip from your browser to eight AWS regions in known cities, converts each
one into a maximum possible distance, and intersects those ranges on a 3D globe to estimate where
you actually are. Congestion and server delay only ever make a link look *longer*, so a short round
trip is proof of nearness that cannot be faked in software.

- **Eight regions.** Times the round trip to AWS regions in eight known cities.
- Pure client-side. No backend, no analytics, nothing leaves the browser.
- Globe rendered with three.js; land is sampled from a 1-bit equirectangular mask (`land-mask.png`).
- Estimate is a coarse grid search minimising squared error against the measured RTTs, penalising
  "closer than physics allows" fits hard.

Accuracy is a few hundred kilometres at best, and detoured routing (satellite, corporate tunnels,
congested peering) pushes the guess outward. Treat a mismatch as a question, never an answer.

MIT.
