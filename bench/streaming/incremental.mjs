import { register } from 'tsx/esm/api';

const tsx = register({ namespace: 'bench-streaming-incremental' });
const { createStreamParser } = await tsx.import('../../src/stream.ts', import.meta.url);
const { createProjector } = await tsx.import('../../src/stream-react.ts', import.meta.url);
tsx.unregister();

export default {
  id: 'incremental',
  create() {
    const parser = createStreamParser({ output: 'mathjax' });
    const projector = createProjector({ output: 'native' });
    return {
      update(chunk) {
        const ast = parser.append(chunk);
        return { element: projector.project(ast) };
      },
    };
  },
};
