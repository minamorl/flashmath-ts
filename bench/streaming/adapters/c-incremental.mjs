import { createReactStreamParser } from '../../../dist/react.js';

export default {
  id: 'C-p4b-fix2-stream',
  create() {
    const parser = createReactStreamParser();
    return {
      update(chunk) {
        return { element: parser.append(chunk) };
      },
    };
  },
};
