import {createElement, Profiler, version} from 'react';
import {flushSync} from 'react-dom';
import {createRoot} from 'react-dom/profiling';
import '../../../dist/fonts.css';
import './fixture.css';

const rectFields = ['x', 'y', 'width', 'height'];

function snapshot(host) {
  const nodes = [];
  function visit(parent, parentPath) {
    for (const [index, node] of Array.from(parent.childNodes).entries()) {
      const path = `${parentPath}/${index}`;
      if (node.nodeType === Node.ELEMENT_NODE) {
        const {x, y, width, height} = node.getBoundingClientRect();
        nodes.push({node, path, tag: node.localName, rect: {x, y, width, height}});
        visit(node, path);
      } else if (node.nodeType === Node.TEXT_NODE) {
        nodes.push({node, path});
      }
    }
  }
  visit(host, '');
  return nodes;
}

function compare(previous, current) {
  const currentByNode = new Map(current.map(entry => [entry.node, entry]));
  const previousNodes = new Set(previous.map(entry => entry.node));
  const freshByPath = new Map(current.filter(entry => !previousNodes.has(entry.node))
    .map(entry => [entry.path, entry]));
  const nodes = {previous: previous.length, current: current.length, retained: 0, replaced: 0, removed: 0, added: 0};
  const geometry = [];
  for (const before of previous) {
    const retained = currentByNode.get(before.node);
    const after = retained ?? freshByPath.get(before.path);
    if (!after) {
      nodes.removed++;
      continue;
    }

    const match = retained ? 'retained' : 'replaced';
    nodes[match]++;
    if (!retained) freshByPath.delete(before.path);
    if (before.rect && after.rect) {
      geometry.push({
        match,
        before: {path: before.path, tag: before.tag, rect: before.rect},
        after: {path: after.path, tag: after.tag, rect: after.rect},
        delta: Object.fromEntries(rectFields.map(field => [field, after.rect[field] - before.rect[field]])),
      });
    }
  }
  nodes.added = freshByPath.size;
  return {nodes, geometry};
}

export function install(createRenderer) {
  window.streamingHarness = {
    react: version,
    start(options) {
      const host = document.querySelector('#formula');
      const render = createRenderer(options);
      let renderError;
      const root = createRoot(host, {onUncaughtError(error) { renderError = error; }});
      let step = 0;
      let prefix = '';
      let previous = [];

      this.update = async chunk => {
        step++;
        prefix += chunk;
        const beginAdapter = performance.now();
        const element = render({chunk, prefix, step});
        const adapterDurationMs = performance.now() - beginAdapter;
        const commits = [];
        function onRender(_id, phase, actualDurationMs, baseDurationMs, startTimeMs, commitTimeMs) {
          commits.push({phase, actualDurationMs, baseDurationMs, startTimeMs, commitTimeMs});
        }
        const beginFlush = performance.now();
        flushSync(() => root.render(createElement(Profiler, {id: 'formula', onRender}, element)));
        const flushSyncDurationMs = performance.now() - beginFlush;
        if (renderError) throw renderError;

        // Force font selection for newly rendered glyphs before waiting for layout.
        host.getBoundingClientRect();
        await document.fonts.ready;
        await new Promise(requestAnimationFrame);
        if (renderError) throw renderError;
        if (commits.length !== 1) throw Error(`Step ${step}: expected one Profiler commit, got ${commits.length}`);

        const current = snapshot(host);
        const change = compare(previous, current);
        previous = current;
        return {
          step, chunk, prefix, adapterDurationMs, flushSyncDurationMs, profiler: commits[0], ...change,
          mathCount: host.querySelectorAll('math').length,
          merrorCount: host.querySelectorAll('math merror').length,
        };
      };
    },
  };
}
