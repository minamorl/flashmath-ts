import { parseToReact } from '../../../dist/react.js';

export default {
  id: 'B-p4b-fix2-partial',
  create() {
    let prefix = '';
    return {
      update(chunk) {
        prefix += chunk;
        return { element: parseToReact(prefix, { partial: true }) };
      },
    };
  },
};
