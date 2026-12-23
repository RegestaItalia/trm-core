import type { Config } from 'jest';

export default async (): Promise<Config> => {
  return {
    verbose: false,
    preset: 'ts-jest',
    testEnvironment: 'node',
    testPathIgnorePatterns: ['src/test.ts', 'dist/*'],
    // plist (via protocol-registry) is ESM-only: Node >=22.12 can require() it, but Jest can't before Node 24.9
    transform: {
      '/node_modules/plist/.+\\.js$': '<rootDir>/scripts/jestEsmTransformer.js'
    },
    transformIgnorePatterns: ['/node_modules/(?!plist/)']
  };
};
