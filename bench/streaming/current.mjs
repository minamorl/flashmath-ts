import { parseToReact } from '../../dist/react.js';

export default {
  id: 'parseToReact',
  create() {
    let prefix = '';
    return {
      update(chunk) {
        prefix += chunk;
        return { element: parseToReact(prefix) };
      },
    };
  },
};
