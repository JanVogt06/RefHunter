const fs = require('node:fs');
const path = require('node:path');

const MOUNTINFO = '/proc/self/mountinfo';
const SYSTEM_DIRS = ['/proc', '/sys', '/dev', '/etc', '/usr', '/lib', '/bin', '/sbin'];
const PSEUDO_TYPES = new Set([
  'proc', 'sysfs', 'tmpfs', 'devtmpfs', 'devpts', 'mqueue', 'cgroup', 'cgroup2',
  'overlay', 'shm', 'securityfs', 'debugfs', 'tracefs', 'nsfs', 'binfmt_misc',
  'fusectl', 'pstore', 'bpf', 'autofs', 'hugetlbfs', 'configfs',
]);

/**
 * Decodes the octal escapes the kernel uses for blanks and other special
 * characters in mount points.
 *
 * @param {string} value Escaped mount point.
 * @returns {string} Plain path.
 */
function unescapeMount(value) {
  return value.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
}

/**
 * Tells whether a path is the given directory or lies inside it.
 *
 * @param {string} candidate Path to check.
 * @param {string} dir Directory.
 * @returns {boolean} Whether the path is within the directory.
 */
function within(candidate, dir) {
  return candidate === dir || candidate.startsWith(`${dir}/`);
}

/**
 * Tells whether a path is an existing directory.
 *
 * @param {string} candidate Path to check.
 * @returns {boolean} Whether it is a directory.
 */
function isDirectory(candidate) {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch (error) {
    return false;
  }
}

/**
 * Finds the folders mounted into the container from outside, which are the
 * only places where photos survive a container update. System mounts and the
 * config folder are left out.
 *
 * @param {string} configDir Config folder, never offered as a target.
 * @returns {?Array<string>} Mount points, or null when the mount table cannot be read.
 */
function detectMounts(configDir) {
  let table;
  try {
    table = fs.readFileSync(MOUNTINFO, 'utf8');
  } catch (error) {
    return null;
  }

  return table.split('\n').filter(Boolean)
    .map((line) => {
      const [left, right = ''] = line.split(' - ');
      return { point: unescapeMount(left.split(' ')[4] || ''), type: right.split(' ')[0] };
    })
    .filter(({ point, type }) => point && point !== '/'
      && !PSEUDO_TYPES.has(type)
      && !SYSTEM_DIRS.some((dir) => within(point, dir))
      && !within(point, configDir)
      && isDirectory(point))
    .map(({ point }) => point);
}

/**
 * Lists the folders a schedule may write into. REFHUNTER_TARGETS names them
 * explicitly as a comma separated list; otherwise they are the folders mounted
 * into the container.
 *
 * @param {string} configDir Config folder, never offered as a target.
 * @param {Array<string>} [reserved] Folders kept for other purposes, such as
 *   the NOFV library, never offered either.
 * @returns {Array<string>} Absolute paths, sorted.
 */
function listTargets(configDir, reserved) {
  const explicit = String(process.env.REFHUNTER_TARGETS || process.env.PICHUNTER_TARGETS || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => path.resolve(entry));
  const found = explicit.length ? explicit : (detectMounts(configDir) || []);
  const skip = (reserved || []).map((entry) => path.resolve(entry));
  return [...new Set(found)]
    .filter((entry) => !skip.some((dir) => within(entry, dir)))
    .sort((a, b) => a.localeCompare(b, 'de'));
}

/**
 * Tells whether a folder is mounted into the container from outside, so files
 * written there survive an update. Outside of Linux, where the mount table
 * cannot be read, an existing folder counts as mounted.
 *
 * @param {string} dir Folder to check.
 * @param {string} configDir Config folder.
 * @returns {boolean} Whether the folder is usable.
 */
function isMounted(dir, configDir) {
  if (!isDirectory(dir)) {
    return false;
  }
  const mounts = detectMounts(configDir);
  return mounts === null || mounts.includes(path.resolve(dir));
}

/**
 * Checks whether the service may write into a folder.
 *
 * @param {string} dir Folder to check.
 * @returns {boolean} Whether files can be created there.
 */
function isWritable(dir) {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch (error) {
    return false;
  }
}

module.exports = { listTargets, isWritable, isMounted };
