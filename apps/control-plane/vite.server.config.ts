import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    emptyOutDir: true,
    outDir: 'dist/server',
    sourcemap: true,
    ssr: true,
    target: 'node22',
    rollupOptions: {
      input: {
        'bootstrap-cli': 'src/features/auth/bootstrap-cli.ts',
        'migrate-cli': 'src/db/migrate-cli.ts',
        node: 'src/server/node.ts',
        'reset-password-cli': 'src/features/auth/reset-password-cli.ts',
      },
      output: {
        entryFileNames: '[name].js',
      },
    },
  },
  ssr: {
    noExternal: ['@helix/contracts'],
  },
});
