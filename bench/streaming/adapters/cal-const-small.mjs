import { prebuiltElement } from './cal-common.mjs';

// Low-work constant adapter (~12 us/update) to quantify Linux 1 ms threadCpuUsage
// tick quantization when total stream CPU is near or below 1 ms (short cases).
const ITERS_PER_UPDATE = 8000;

export default {
  id: 'cal-const-small',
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
