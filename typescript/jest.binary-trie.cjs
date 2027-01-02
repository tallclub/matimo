// Jest-only shim: unicode-properties loads ./binaryTrie.node.js, which Jest
// treats as a native addon. Same behaviour, plain CommonJS.
const fs = require('fs');
const path = require('path');
function getBinaryTrie() {
  const pnpmDir = path.join(__dirname, 'node_modules', '.pnpm');
  const entry = fs.readdirSync(pnpmDir).find((name) => name.startsWith('unicode-properties@'));
  if (!entry) throw new Error('unicode-properties not found in pnpm layout');
  return fs.readFileSync(path.join(pnpmDir, entry, 'node_modules', 'unicode-properties', 'data.trie'));
}
module.exports = { getBinaryTrie };
