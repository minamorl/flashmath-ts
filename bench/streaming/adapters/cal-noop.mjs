import { prebuiltElement } from './cal-common.mjs';

export default {
  id: 'cal-noop',
  create(fixture) {
    const element = prebuiltElement(fixture.size);
    return {
      update() {
        return { element };
      },
    };
  },
};
