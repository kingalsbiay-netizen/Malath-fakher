import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    // NestJS يعتمد على emitDecoratorMetadata لحقن التبعيات في المُنشِئات (Reflector، الخدمات...).
    // esbuild (المستخدم افتراضياً في Vitest) لا يُصدر هذه البيانات، لذا نستخدم SWC الذي يقرأها من tsconfig.json.
    swc.vite(),
  ],
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    pool: 'forks',
    fileParallelism: false,
    sequence: { concurrent: false },
  },
});
