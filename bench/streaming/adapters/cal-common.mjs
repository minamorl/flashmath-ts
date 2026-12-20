import { createElement } from 'react';

const sizeNodes = { short: 60, medium: 240, long: 960 };

/** Prebuilds a static React element with a deterministic outputNodes count
 * outside the timed update() path so calibration exercises both x-axes
 * (inputLength and finalOutputNodes) without adding allocation work inside update(). */
export function prebuiltElement(size) {
  const target = sizeNodes[size] ?? 60;
  // 1 <math> element + (target - 1) single-char text leaves inside <mi> elements?
  // Note: meter.mjs counts each element AND each text leaf as 1 outputNode,
  // so <math> (1) + k * <mi>'x'</mi> (2k) = 1 + 2k outputNodes.
  const leaves = Math.max(1, Math.floor((target - 1) / 2));
  const children = Array.from({ length: leaves }, (_, i) => createElement('mi', { key: i }, 'x'));
  return createElement('math', null, children);
}
