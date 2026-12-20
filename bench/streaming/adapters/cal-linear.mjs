import { prebuiltElement } from './cal-common.mjs';

// Work proportional to prefix.length per update (O(prefix) per update -> O(n^2) total).
// Expected slopes: per-update ~ 1.0, total ~ 2.0.
const INNER_REPS = 1600;

export default {
  id: 'cal-linear',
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
          const code = prefix.charCodeAt(i);
          for (let r = 0; r < INNER_REPS; r++) {
            x = (Math.imul(x, 1664525) + 1013904223 + code + r) | 0;
          }
        }
        acc = x;
        globalThis.__flashmathCalSink = x;
        return { element };
      },
    };
  },
};
