import { prebuiltElement } from './cal-common.mjs';

// Fixed work per update (O(1) per update -> O(n) total over n updates).
// Sized well above the 1 ms Linux threadCpuUsage tick (~300 us/update).
// Expected slopes: per-update ~ 0.0, total ~ 1.0.
const ITERS_PER_UPDATE = 200000;

export default {
  id: 'cal-const',
  create(fixture) {
    const element = prebuiltElement(fixture.size);
    let acc = 0x12345678 | 0;
    return {
      update(chunk) {
        const len = chunk.length;
        let x = acc ^ len;
        for (let i = 0; i < ITERS_PER_UPDATE; i++) {
          x = (Math.imul(x, 1664525) + 1013904223 + i) | 0;
        }
        acc = x;
        globalThis.__flashmathCalSink = x;
        return { element };
      },
    };
  },
};
