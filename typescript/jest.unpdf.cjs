// Jest-only shim: unpdf 3 is ESM-only (.mjs), which Jest CJS runtime cannot
// require. Delegate to the real package via dynamic import.
async function load() {
  return import('unpdf/dist/index.mjs');
}
module.exports = {
  getDocumentProxy: async (...args) => (await load()).getDocumentProxy(...args),
  extractText: async (...args) => (await load()).extractText(...args),
};
