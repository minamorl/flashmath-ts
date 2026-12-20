import { prebuiltElement } from './cal-common.mjs';

// Work proportional to prefix.length^2 per update (O(prefix^2) per update -> O(n^3) total).
// Expected slopes: per-update ~ 2.0, total ~ 3.0.
const INNER_REPS = 4;

export default {
  id: 'cal-quad',
  create(fixture) {
    const element = prebuiltElement(fixture.size);
    let prefix = '';
    let acc = 0x12345678 | 0;
    return {
      update(chunk) {
        prefix += chunk;
        const n = prefix.length;
        let x = acc;
        for (let i = 0; i < n; i++) {
          const ci = prefix.charCodeAt(i);
          for (let j = 0; j < n; j++) {
            for (let r = 0; r < INNER_REPS; r++) {
              x = (Math.imul(x, 1664525) + 1013904223 + ci + j + r) | 0;
            }
          }
        }
        acc = x;
        globalThis.__flashmathCalSink = x;
        return { element };
      },
    };
  },
};
