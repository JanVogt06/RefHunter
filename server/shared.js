const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SITE_SCRIPTS = ['config.js', 'exif.js', 'fupa.js', 'collect.js'];
const RATE_LIMIT_RETRIES = 15;

/**
 * Loads the browser scripts of the page into this process exactly the way the
 * page loads them, as classic scripts sharing one global scope. The API client
 * is pointed straight at fupa since a server needs no same-origin relay, and it
 * waits out throttling far longer than the page does, because nobody is
 * watching a nightly run.
 *
 * @param {string} siteDir Directory holding the page, with its scripts in js/.
 * @returns {{CONFIG: Object, Fupa: Object, Exif: Object, Collect: Object}} The loaded modules.
 */
function loadSite(siteDir) {
  SITE_SCRIPTS.forEach((name) => {
    const file = path.join(siteDir, 'js', name);
    vm.runInThisContext(fs.readFileSync(file, 'utf8'), { filename: file });
  });

  const modules = vm.runInThisContext('({ CONFIG, Fupa, Exif, Collect })');
  modules.CONFIG.apiBase = 'https://api.fupa.net/';
  modules.CONFIG.imageBase = 'https://image.fupa.net/';
  modules.CONFIG.rateLimitRetries = RATE_LIMIT_RETRIES;
  return modules;
}

module.exports = { loadSite };
