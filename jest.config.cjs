// Directories already migrated to node:test (run by `yarn test:node`); Jest skips them.
const nodeTestDirs = require('./tests/node-test-modules.json');
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: [
    '**/__tests__/**/*.ts',
    '**/?(*.)+(spec|test).ts'
  ],
  testPathIgnorePatterns: [
    '/node_modules/',
    '<rootDir>/src/__tests__/', // shared node:test helpers, not suites
    ...nodeTestDirs.map((dir) => `<rootDir>/${escape(dir)}/`),
  ],
  transform: {
    '^.+\\.[tj]s$': ['ts-jest', {
      // The Api's main tsconfig uses module=NodeNext which Jest can't load directly.
      // Compile tests with a Jest-friendly module setting; isolatedModules keeps it fast.
      isolatedModules: true,
      tsconfig: {
        module: 'commonjs',
        target: 'es2022',
        esModuleInterop: true,
        allowJs: true,
      },
    }],
  },
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.d.ts',
    '!src/**/*.spec.ts',
    '!src/**/*.test.ts',
    '!src/index.ts',
  ],
  coverageDirectory: 'coverage',
  coverageReporters: [
    'text',
    'lcov',
    'html'
  ],
  setupFilesAfterEnv: ['<rootDir>/src/test-setup.ts'],
  testTimeout: 10000,
  moduleNameMapper: {
    '^@shared/(.*)$': '<rootDir>/src/shared/$1',
    '^@modules/(.*)$': '<rootDir>/src/modules/$1',
    // Test-only alias to the current (workspace-built) element catalog so AI-generation
    // validation is checked against the live schemas, not the possibly-stale installed pkg.
    '^@current-element-catalog$': '<rootDir>/../Packages/helpers/dist/ElementTypes.js',
    // Strip the `.js` suffix that NodeNext-style imports use, so Jest+ts-jest
    // can resolve sibling `.ts` files.
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
};