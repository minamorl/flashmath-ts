const terms = [
  String.raw`\frac{a_i+1}{2}`,
  String.raw`\sqrt{x_i^2+1}`,
  String.raw`\int_0^1 t^2\,dt`,
  String.raw`\left(\frac{u}{v}\right)^2`,
  String.raw`\mathbf{v}\cdot\mathbf{w}`,
  String.raw`\sum_{k=1}^{n} k^2`,
];

function expression(count) {
  return Array.from({ length: count }, (_, index) =>
    (index === 0 ? '' : '+') + terms[index % terms.length]);
}

function macroExpansion(count) {
  const names = 'abcdefghi';
  return Array.from({ length: count }, (_, index) => {
    const name = '\\' + names[index];
    const previous = '\\' + names[index - 1];
    const body = index === 0 ? 'x+y' : `${previous}+${previous}`;
    const separator = index === 0 ? '' : '+';
    return `${separator}\\def${name}{${body}}${name}`;
  });
}

export const cases = Object.entries({ short: [4, 3], medium: [16, 6], long: [64, 9] })
  .flatMap(([size, [termsCount, macroDepth]]) => {
    const parts = expression(termsCount);
    return [
      ['mixed', parts],
      ['denominator', [String.raw`\frac{1}{` + parts[0], ...parts.slice(1), '}']],
      ['macro', macroExpansion(macroDepth)],
    ].map(([family, parts]) => ({ id: `${family}-${size}`, family, size, parts }));
  });

// Approximate arrival sizes for TeX-heavy LLM output with a fixed, irregular
// UTF-16 length pattern. Each chunk stands for one simulated token arrival.
const tokenWidths = [1, 3, 2, 1, 5, 2, 1, 4, 2, 1, 3];
const widths = { token: tokenWidths, '1char': [1], '4chars': [4] };
export const chunkers = [...Object.keys(widths), 'term'];

export function chunksFor(fixture, chunker) {
  if (chunker === 'term') return [...fixture.parts];
  if (!Object.hasOwn(widths, chunker)) throw new Error(`Unknown chunker: ${chunker}`);
  const text = fixture.parts.join('');
  const pattern = widths[chunker];
  const chunks = [];
  for (let offset = 0; offset < text.length;) {
    const width = pattern[chunks.length % pattern.length];
    chunks.push(text.slice(offset, offset + width));
    offset += width;
  }
  return chunks;
}
