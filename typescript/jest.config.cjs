module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/packages'],
  testMatch: ['**/__tests__/**/*.ts', '**/?(*.)+(spec|test).ts'],
  moduleFileExtensions: ['ts', 'js', 'json'],
  moduleNameMapper: {
    '^matimo$': '<rootDir>/packages/core/src/index.ts',
    '^unpdf$': '<rootDir>/jest.unpdf.cjs',
    'binaryTrie\\.node\\.js$': '<rootDir>/jest.binary-trie.cjs',
    '^#binary-trie$': '<rootDir>/jest.binary-trie.cjs',
    '^@matimo/core$': '<rootDir>/packages/core/src/index.ts',
    '^@matimo/core/runtime$': '<rootDir>/packages/core/src/runtime/index.ts',
    // Map relative .js imports to .ts files for ESM compatibility (only local imports)
    '^(\\.{1,2}/.*)\\.js$': '$1'
  },
  collectCoverageFrom: [
    'packages/*/src/**/*.ts',
    '!packages/*/src/**/*.d.ts',
    '!packages/*/src/**/index.ts'
  ],
  coveragePathIgnorePatterns: [
    '/node_modules/',
    '/dist/',
    '/coverage/',
    'packages/cli/src/bin.ts'
  ],
  coverageThreshold: {
    global: {
      branches: 87,
      functions: 97,
      lines: 95,
      statements: 95
    }
  },
  testPathIgnorePatterns: [
    '/node_modules/',
    '/dist/'
  ],
  setupFiles: ['<rootDir>/jest.setup.js'],
  transform: {
    '^.+\\.ts$': ['ts-jest', {
      isolatedModules: true,
      tsconfig: {
        allowJs: true,
        esModuleInterop: true,
        experimentalDecorators: true,
        emitDecoratorMetadata: true,
        target: 'ES2020',
        module: 'commonjs',
        rootDir: '.',
        paths: {
          '@matimo/core': ['./packages/core/src/index.ts'],
          '@matimo/core/runtime': ['./packages/core/src/runtime/index.ts'],
          'matimo': ['./packages/core/src/index.ts']
        }
      }
    }],
    '^.+\\.(?:js|mjs)$': ['babel-jest', { presets: [['@babel/preset-env', { targets: { node: 'current' } }]] }]
  },
  transformIgnorePatterns: [
    // parse5 8 and its entities dependency are ESM-only; let ts-jest
    // transform them (pnpm layout: node_modules/.pnpm/<pkg>@<version>/...)
    '/node_modules/(?!(\\.pnpm/)?(parse5|entities|marked|unpdf|jsdom|fontkit|pdfkit|unicode-properties|unicode-trie|brotli|@exodus|@csstools|cssstyle|saxes|symbol-tree|tough-cookie|whatwg-url|data-urls|html-encoding-sniffer|@mozilla|bcp-47|is-plain-obj|tr46|webidl-conversions|whatwg-mimetype|decimal.js|@asamuzakjp|@bramus|is-alphanumerical|is-alphabetical|is-decimal|is-hexadecimal|bcp-47-match|character-entities|is-potential-custom-element-name|lru-cache|parse5-parser-stream|w3c-xmlserializer|xml-name-validator|css-tree|mdn-data|source-map-js|rrweb-cssom|@acemir|cssom|nwsapi|symbol-tree|tldts|tldts-core|psl|punycode|ipaddr.js|entities|parse5-htmlparser2-tree-adapter|domhandler|domelementtype|domutils|dom-serializer|htmlparser2|dfa|fflate|restructure|linebreak|png-js|tiny-inflate)[@/+])',
    // Project build output only; must not match parse5/dist inside node_modules
    '/packages/[^/]+/dist/'
  ]
};
