export const panels = [
  { x: 'inputLength', y: 'cpuUsPerUpdate', xLabel: 'Input length (UTF-16)', yLabel: 'CPU µs / update' },
  { x: 'inputLength', y: 'totalCpuUs', xLabel: 'Input length (UTF-16)', yLabel: 'CPU µs / stream' },
  { x: 'finalOutputNodes', y: 'cpuUsPerUpdate', xLabel: 'Final output nodes', yLabel: 'CPU µs / update' },
  { x: 'finalOutputNodes', y: 'totalCpuUs', xLabel: 'Final output nodes', yLabel: 'CPU µs / stream' },
];

const colors = ['#175592', '#a74324', '#217352', '#7b3b84', '#76600b', '#12676e'];
const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
const xml = value => String(value).replace(/[&<>"']/g, character => entities[character]);

function logAxis(values) {
  if (!values.length) return { position: () => 0, ticks: [] };
  const min = Math.log(Math.min(...values));
  const max = Math.log(Math.max(...values));
  if (min === max) return { position: () => 0.5, ticks: [values[0]] };
  return {
    position: value => (Math.log(value) - min) / (max - min),
    ticks: [Math.min(...values), Math.exp((min + max) / 2), Math.max(...values)],
  };
}

function renderPanel(group, panel) {
  const { x, y, xLabel, yLabel } = panel;
  const left = 63;
  const top = 25;
  const width = 195;
  const height = 105;
  const series = group.engines.map(engine => engine.points
    .filter(point => point[x] > 0 && point[y] > 0).sort((a, b) => a[x] - b[x]));
  const points = series.flat();
  const xAxis = logAxis(points.map(point => point[x]));
  const yAxis = logAxis(points.map(point => point[y]));
  const px = value => (left + width * xAxis.position(value)).toFixed(2);
  const py = value => (top + height * (1 - yAxis.position(value))).toFixed(2);
  const tick = value => Number(value.toPrecision(3)).toString();
  const parts = [
    `<text x="${left}" y="14" class="label">${xml(yLabel)}</text>`,
    `<path class="axis" d="M${left} ${top}v${height}h${width}"/>`,
    `<text x="${left + width / 2}" y="163" text-anchor="middle" class="label">${xml(xLabel)}</text>`,
  ];
  for (const value of xAxis.ticks) {
    parts.push(`<text x="${px(value)}" y="146" text-anchor="middle">${tick(value)}</text>`);
  }
  for (const value of yAxis.ticks) {
    const yy = py(value);
    parts.push(`<path class="grid" d="M${left} ${yy}h${width}"/>`,
      `<text x="${left - 6}" y="${yy}" dominant-baseline="middle" text-anchor="end">${tick(value)}</text>`);
  }
  if (!points.length) parts.push(`<text x="${left + 15}" y="80">No positive samples</text>`);
  for (const [index, engine] of group.engines.entries()) {
    const color = colors[index % colors.length];
    const { exponent, points } = engine.slopes[`${x}/${y}`];
    const fit = exponent === null ? 'slope n/a' : `slope ${exponent.toFixed(2)}`;
    parts.push(`<text x="${left}" y="${183 + 16 * index}" fill="${color}">${xml(engine.id)} · ${fit} (n=${points})</text>`);
    const data = series[index];
    if (data.length > 1) {
      parts.push(`<polyline fill="none" stroke="${color}" stroke-width="1.5" points="${
        data.map(point => `${px(point[x])},${py(point[y])}`).join(' ')}"/>`);
    }
    for (const point of data) {
      parts.push(`<circle cx="${px(point[x])}" cy="${py(point[y])}" r="3.5" fill="${color}"><title>${
        xml(`${engine.id} ${point.caseId} · ${xLabel} ${point[x]} · ${yLabel} ${point[y]}`)}</title></circle>`);
    }
  }
  return parts.join('\n');
}

export function renderChart(summary) {
  const rows = [];
  let top = 88;
  for (const group of summary.groups) {
    const graphs = panels.map((panel, index) =>
      `<g transform="translate(${index * 280},24)">\n${renderPanel(group, panel)}\n</g>`);
    rows.push(`<g transform="translate(15,${top})">\n<text class="group" x="20">${
      xml(`${group.family} / ${group.chunker}`)}</text>\n${graphs.join('\n')}\n</g>`);
    top += 227 + 16 * group.engines.length;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1150 ${top}" width="1150" height="${top}" role="img" aria-labelledby="title desc">
<title id="title">Streaming math CPU scaling</title>
<desc id="desc">Log-log plots of CPU time per update and per stream against final input length and final output node count.</desc>
<style>text{font:11px system-ui,sans-serif}.title{font-size:22px;font-weight:700}.group{font-size:16px;font-weight:700}.label{font-weight:600}.axis,.grid{fill:none;stroke:#a2acb4}.grid{stroke:#dbe1e6}</style>
<path fill="#fff" d="M0 0h1150v${top}H0z"/>
<text x="35" y="34" class="title">Streaming math CPU scaling</text>
<text x="35" y="55">Log-log axes. Slopes use positive case means. One token-mode update is one simulated token arrival.</text>
${rows.join('\n')}
</svg>\n`;
}
