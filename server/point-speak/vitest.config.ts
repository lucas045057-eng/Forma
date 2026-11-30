import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');

export default {
  resolve: {
    alias: {
      '@spatial/shared/deixis': path.join(root, 'packages/shared/src/deixis.ts'),
      '@spatial/shared/point-speak': path.join(root, 'packages/shared/src/point-speak/index.ts'),
      'agora-token': path.join(root, 'apps/server/node_modules/agora-token'),
    },
  },
  test: {
    root: here,
    environment: 'node',
    include: ['**/*.test.ts'],
  },
};
