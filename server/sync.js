const fs = require('node:fs');
const path = require('node:path');

const MANIFEST = '.refhunter.json';
const LEGACY_MANIFEST = '.pichunter.json';
const STRAGGLER_ATTEMPTS = 2;
const STORAGE_ERRORS = new Set(['EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'EDQUOT']);

/**
 * Writes a file through a temporary sibling and a rename, so an interrupted
 * run never leaves a truncated photo or manifest behind.
 *
 * @param {string} file Target path.
 * @param {Uint8Array|string} data Contents.
 */
function writeAtomic(file, data) {
  const temp = `${file}.part`;
  fs.writeFileSync(temp, data);
  fs.renameSync(temp, file);
}

/**
 * Reads the manifest of a target folder, which remembers which fupa photo
 * lives in which file so numbering stays stable when galleries grow. A
 * manifest written under the project's former name is picked up as well.
 *
 * @param {string} root Target folder.
 * @returns {{version: number, matches: Object<string, {folder: string,
 *   fileBase: string, photos: Object<string, string>}>}} The manifest.
 */
function readManifest(root) {
  for (const name of [MANIFEST, LEGACY_MANIFEST]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
      if (parsed && typeof parsed.matches === 'object') {
        return parsed;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    }
  }
  return { version: 1, matches: {} };
}

/**
 * Persists the manifest of a target folder.
 *
 * @param {string} root Target folder.
 * @param {Object} manifest The manifest.
 */
function writeManifest(root, manifest) {
  writeAtomic(path.join(root, MANIFEST), `${JSON.stringify(manifest, null, 1)}\n`);
  fs.rmSync(path.join(root, LEGACY_MANIFEST), { force: true });
}

/**
 * Removes temporary files an interrupted run left in a folder.
 *
 * @param {string} dir Folder to clean.
 */
function removeLeftovers(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    return;
  }
  names
    .filter((name) => name.endsWith('.part'))
    .forEach((name) => fs.rmSync(path.join(dir, name), { force: true }));
}

/**
 * Registers a match in the manifest the first time it is seen. When its folder
 * already exists, for example from an extracted archive, the files in it are
 * adopted by their number so they are not downloaded a second time.
 *
 * @param {Object} manifest The manifest.
 * @param {string} root Target folder.
 * @param {Object} job Job describing the match.
 * @param {function(string, number): string} photoName Builds numbered file names.
 * @returns {Object} The manifest entry of the match.
 */
function matchEntry(manifest, root, job, photoName) {
  const known = manifest.matches[job.slug];
  if (known) {
    return known;
  }

  const entry = { folder: job.folder, fileBase: job.fileBase, photos: {} };
  const dir = path.join(root, entry.folder);
  if (fs.existsSync(dir)) {
    job.paths.forEach((photo, index) => {
      const file = photoName(entry.fileBase, index + 1);
      if (fs.existsSync(path.join(dir, file))) {
        entry.photos[photo] = file;
      }
    });
  }
  manifest.matches[job.slug] = entry;
  return entry;
}

/**
 * Brings a target folder up to date with a referee profile. Every match of the
 * profile is checked on every run, because fupa adds photos to old matches as
 * well; only photos whose file is missing are downloaded. New photos of a known
 * match get the next free number instead of shifting the existing files.
 *
 * @param {Object} site Modules loaded from the page.
 * @param {{slug: string, root: string, signal: AbortSignal,
 *   onProgress: function(Object): void}} options Profile, target folder,
 *   cancellation and progress reporting.
 * @returns {Promise<Object>} Summary of the run.
 */
async function syncReferee(site, options) {
  const { Collect, Fupa, CONFIG } = site;
  const { slug, root, signal, onProgress } = options;

  const collected = await Collect.referee(slug, { onProgress, signal });
  fs.mkdirSync(root, { recursive: true });
  const manifest = readManifest(root);

  const targets = [];
  let present = 0;
  let newMatches = 0;

  collected.jobs.forEach((job) => {
    const isNew = !manifest.matches[job.slug];
    const entry = matchEntry(manifest, root, job, Collect.photoName);
    const dir = path.join(root, entry.folder);
    removeLeftovers(dir);

    const taken = new Set(Object.values(entry.photos));
    let next = 1;
    const freeName = () => {
      let file = Collect.photoName(entry.fileBase, next);
      while (taken.has(file) || fs.existsSync(path.join(dir, file))) {
        next += 1;
        file = Collect.photoName(entry.fileBase, next);
      }
      taken.add(file);
      return file;
    };

    let missing = 0;
    job.paths.forEach((photo) => {
      if (!entry.photos[photo]) {
        entry.photos[photo] = freeName();
      }
      const file = path.join(dir, entry.photos[photo]);
      if (fs.existsSync(file)) {
        present += 1;
      } else {
        missing += 1;
        targets.push({ job, dir, file, url: Fupa.imageUrl(photo, CONFIG.imageVariant) });
      }
    });

    if (isNew && missing === job.paths.length) {
      newMatches += 1;
    }
  });

  writeManifest(root, manifest);

  const summary = {
    name: collected.name,
    scanned: collected.scanned,
    failedMatches: collected.failed,
    matches: collected.jobs.length,
    newMatches,
    photos: present + targets.length,
    present,
    missing: targets.length,
    downloaded: 0,
    failedPhotos: 0,
    bytes: 0,
  };

  let done = 0;
  let retried = 0;
  const failed = [];
  const report = (stage) => onProgress({
    stage,
    name: collected.name,
    done: stage === 'retry' ? retried : done,
    total: stage === 'retry' ? failed.length : targets.length,
    downloaded: summary.downloaded,
    failed: stage === 'retry' ? summary.failedPhotos : failed.length,
    bytes: summary.bytes,
  });

  const store = async (target, attempts) => {
    const bytes = await Collect.fetchPhoto(target.url, attempts, target.job.meta);
    fs.mkdirSync(target.dir, { recursive: true });
    writeAtomic(target.file, bytes);
    const kickoff = new Date(target.job.kickoff);
    if (!Number.isNaN(kickoff.getTime())) {
      fs.utimesSync(target.file, kickoff, kickoff);
    }
    summary.downloaded += 1;
    summary.bytes += bytes.length;
  };

  let storageError = null;
  const attempt = async (target, attempts) => {
    if (storageError) {
      return true;
    }
    try {
      await store(target, attempts);
      return true;
    } catch (error) {
      if (STORAGE_ERRORS.has(error.code)) {
        storageError = error;
        return true;
      }
      return false;
    }
  };

  report('download');
  await Collect.runPool(targets, CONFIG.concurrency, async (target) => {
    if (!await attempt(target)) {
      failed.push(target);
    }
    done += 1;
    report('download');
  }, signal);

  await Collect.runPool(failed, CONFIG.concurrency, async (target) => {
    if (!await attempt(target, STRAGGLER_ATTEMPTS)) {
      summary.failedPhotos += 1;
    }
    retried += 1;
    report('retry');
  }, signal);

  if (storageError) {
    throw storageError;
  }

  summary.failedPhotos = targets.length - summary.downloaded;
  summary.cancelled = signal.aborted;
  return summary;
}

module.exports = { syncReferee, MANIFEST };
