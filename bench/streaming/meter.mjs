import { isValidElement } from 'react';
import { threadCpuUsage } from 'node:process';

export const stages = ['scan', 'parse', 'mathml', 'react'];

function reusedCount(current, previous) {
  let count = 0;
  for (const ref of current) if (previous.has(ref)) count++;
  return count;
}

export function* measureStream(engine, fixture, chunks) {
  const session = engine.create(fixture);
  let previousElements = new Set();
  let previousArrays = new Set();
  let inputLength = 0;

  for (const [index, chunk] of chunks.entries()) {
    const start = threadCpuUsage();
    const result = session.update(chunk);
    const cpu = threadCpuUsage(start);
    if (!result || (result.element !== null && !isValidElement(result.element))) {
      throw new TypeError(`${engine.id}.update must synchronously return { element: ReactElement | null }`);
    }
    let stagesUs = null;
    if (result.stagesUs != null) {
      const entries = Object.entries(result.stagesUs);
      if (typeof result.stagesUs !== 'object' || Array.isArray(result.stagesUs) || entries.some(([name, time]) =>
        !stages.includes(name) || !Number.isFinite(time) || time < 0)) {
        throw new TypeError(`${engine.id}.update returned invalid stagesUs`);
      }
      stagesUs = Object.fromEntries(entries);
    }

    const elements = new Set();
    const arrays = new Set();
    const work = [result.element];
    let outputNodes = 0;
    let elementNodes = 0;
    let merrors = 0;
    let reusedChildArrays = 0;
    let newChildArraySlots = 0;
    while (work.length > 0) {
      const child = work.pop();
      if (isValidElement(child)) {
        outputNodes++;
        elementNodes++;
        if (child.type === 'merror') merrors++;
        elements.add(child);
        work.push(child.props.children);
      } else if (Array.isArray(child)) {
        if (!arrays.has(child)) {
          arrays.add(child);
          if (previousArrays.has(child)) reusedChildArrays++;
          else newChildArraySlots += child.length;
        }
        for (let index = child.length - 1; index >= 0; index--) work.push(child[index]);
      } else if (typeof child === 'string' || typeof child === 'number' || typeof child === 'bigint') {
        outputNodes++;
      } else if (child != null && typeof child !== 'boolean') {
        throw new TypeError(`${engine.id} returned unsupported React children`);
      }
    }

    const reusedElements = reusedCount(elements, previousElements);
    previousElements = elements;
    previousArrays = arrays;
    inputLength += chunk.length;
    yield {
      step: index + 1, inputLength, chunkLength: chunk.length,
      cpuUserUs: cpu.user, cpuSystemUs: cpu.system, stagesUs,
      newElements: elements.size - reusedElements,
      reusedElements,
      childArrays: arrays.size,
      newChildArrays: arrays.size - reusedChildArrays,
      reusedChildArrays,
      newChildArraySlots,
      elementNodes, outputNodes, merrors,
    };
  }
}
