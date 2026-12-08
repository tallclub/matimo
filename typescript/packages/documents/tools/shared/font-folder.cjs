// CommonJS so that require.resolve works whether the caller is an ES module or not.
const path = require('path');

module.exports = path.join(path.dirname(require.resolve('dejavu-fonts-ttf/package.json')), 'ttf');
