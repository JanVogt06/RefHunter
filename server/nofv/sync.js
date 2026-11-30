const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const Library = require('./library');

const MANIFEST = '.refhunter-nofv.json';
const DETAIL_CONCURRENCY = 4;
const DOWNLOAD_CONCURRENCY = 2;
const STORAGE_ERRORS = new Set(['EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'EDQUOT']);
const FFMPEG = process.env.REFHUNTER_FFMPEG || 'ffmpeg';
const QUALITY_RANK = { StandardDefinition: 1, HighDefinition: 2, UltraHighDefinition: 3 };

/**
 * Runs tasks with a fixed number of lanes until the list is done or the
 * signal aborts.
 *
 * @param {Array} items Work items.
 * @param {number} limit Number of lanes.
 * @param {function(*, number): Promise<void>} task Handles one item.
 * @param {AbortSignal} signal Stops picking up new items.
 */
async function runPool(items, limit, task, signal) {
  let next = 0;
  const lanes = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length && !signal.aborted) {
      const index = next;
      next += 1;
      await task(items[index], index);
    }
  });
  await Promise.all(lanes);
}

/**
 * Writes a file through a temporary sibling and a rename.
 *
 * @param {string} file Target path.
 * @param {string} data Contents.
 */
function writeAtomic(file, data) {
  const temp = `${file}.part`;
  fs.writeFileSync(temp, data);
  fs.renameSync(temp, file);
}

/**
 * Reads the manifest, which remembers the file name and the places of every
 * clip so names stay stable and moved clips can be cleaned up.
 *
 * @param {string} root Library folder.
 * @returns {{version: number, clips: Object<string, {name: string,
 *   files: Array<string>, tags: string}>}} The manifest.
 */
function readManifest(root) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(root, MANIFEST), 'utf8'));
    if (parsed && typeof parsed.clips === 'object') {
      return parsed;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error;
    }
  }
  return { version: 1, clips: {} };
}

/**
 * Tells whether a file exists.
 *
 * @param {string} file Path to check.
 * @returns {boolean} Whether it exists.
 */
function exists(file) {
  try {
    fs.statSync(file);
    return true;
  } catch (error) {
    return false;
  }
}

/**
 * Tells whether two relative paths may name the same file. File systems that
 * ignore case or Unicode normalisation, as on macOS and many NAS shares, treat
 * such paths as one, so removing one of them would remove the other.
 *
 * @param {string} a Relative path.
 * @param {string} b Relative path.
 * @returns {boolean} Whether the paths could collide.
 */
function samePath(a, b) {
  return a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase();
}

/**
 * Tells whether two paths are the very same file on disk.
 *
 * @param {string} a Absolute path.
 * @param {string} b Absolute path.
 * @returns {boolean} Whether both exist and share their inode.
 */
function sameInode(a, b) {
  try {
    const first = fs.statSync(a);
    const second = fs.statSync(b);
    return first.ino === second.ino && first.dev === second.dev;
  } catch (error) {
    return false;
  }
}

/**
 * Ranks the resolution class the portal reports for a clip.
 *
 * @param {?string} value Resolution class such as StandardDefinition.
 * @returns {number} Rank, 0 when unknown.
 */
function qualityRank(value) {
  return QUALITY_RANK[value] || 0;
}

/**
 * Removes a file if it exists and then every folder above it that became
 * empty, up to the library root.
 *
 * @param {string} root Library folder.
 * @param {string} file Absolute path of the file.
 */
function removeWithFolders(root, file) {
  fs.rmSync(file, { force: true });
  let dir = path.dirname(file);
  while (dir.startsWith(`${root}${path.sep}`)) {
    try {
      fs.rmdirSync(dir);
    } catch (error) {
      return;
    }
    dir = path.dirname(dir);
  }
}

/**
 * Removes temporary files an interrupted run left in a folder tree.
 *
 * @param {string} dir Folder to clean.
 */
function removeLeftovers(dir) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    return;
  }
  entries.forEach((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      removeLeftovers(full);
    } else if (entry.name.endsWith('.part')) {
      fs.rmSync(full, { force: true });
    }
  });
}

/**
 * Runs ffmpeg and resolves once it exits cleanly. It is killed when the signal
 * aborts.
 *
 * @param {Array<string>} args Arguments after the program name.
 * @param {AbortSignal} signal Cancels the run.
 * @returns {Promise<void>} Resolves on success.
 */
function ffmpeg(args, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    const abort = () => child.kill('SIGKILL');
    signal.addEventListener('abort', abort, { once: true });
    child.on('error', (error) => {
      signal.removeEventListener('abort', abort);
      reject(error.code === 'ENOENT' ? new Error('ffmpeg ist im Container nicht installiert.') : error);
    });
    child.on('close', (code) => {
      signal.removeEventListener('abort', abort);
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(signal.aborted ? 'Abgebrochen.' : `ffmpeg: ${stderr.trim() || `Exit ${code}`}`));
      }
    });
  });
}

/**
 * Builds the ffmpeg arguments that copy the streams of an input into an MP4
 * file with the clip's tags. Without explicit stream mapping ffmpeg picks the
 * highest resolution of an HLS ladder.
 *
 * @param {string} input Stream manifest or existing file.
 * @param {string} output Target file.
 * @param {Array<[string, string]>} tagList Tags to embed.
 * @returns {Array<string>} Arguments.
 */
function muxArgs(input, output, tagList) {
  const args = ['-i', input, '-c', 'copy', '-map_metadata', '-1'];
  tagList.forEach(([name, value]) => args.push('-metadata', `${name}=${value}`));
  args.push('-movflags', '+faststart', '-f', 'mp4', output);
  return args;
}

/**
 * Places a file at another path as a hard link, so a clip that belongs to
 * several categories takes its space only once. File systems without hard
 * links get a copy.
 *
 * @param {string} source Existing file.
 * @param {string} target New path.
 */
function linkOrCopy(source, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try {
    fs.linkSync(source, target);
  } catch (error) {
    if (error.code === 'EEXIST') {
      return;
    }
    if (STORAGE_ERRORS.has(error.code) && error.code !== 'EPERM') {
      throw error;
    }
    fs.copyFileSync(source, target);
  }
}

/**
 * Gives a clip a file name that no other clip of the library uses yet.
 * Several scenes of the same match are numbered in the order they appear.
 *
 * @param {Object} manifest The manifest.
 * @param {Object} clip Clip record.
 * @returns {string} File name without extension.
 */
function assignName(manifest, clip) {
  const taken = new Set(Object.values(manifest.clips).map((entry) => entry.name));
  const base = Library.baseName(clip);
  if (!taken.has(base)) {
    return base;
  }
  let number = 2;
  while (taken.has(`${base} (${number})`)) {
    number += 1;
  }
  return `${base} (${number})`;
}

/**
 * Sorts clips oldest first and by their slug, so the scenes of a match are
 * numbered in the order the portal published them.
 *
 * @param {Object} a Clip record.
 * @param {Object} b Clip record.
 * @returns {number} Sort order.
 */
function byPublication(a, b) {
  return String(a.date).localeCompare(String(b.date))
    || String(a.uriId).localeCompare(String(b.uriId), 'de', { numeric: true });
}

/**
 * Brings the library folder up to date with the NOFV portal. Every clip is
 * listed and its full record loaded on every run, because the portal can add
 * categories or change the explanation later. Videos are downloaded only when
 * missing or when the portal starts offering a higher resolution; moved clips
 * are relinked, and a changed explanation is rewritten into the existing video
 * without downloading it again. Nothing that was downloaded is ever lost:
 * clips the portal removes or no longer shows stay untouched, a file is only
 * replaced once its successor is complete, and only places the manifest
 * records are ever cleared, after the clip is in its new place.
 *
 * @param {Object} client Portal client.
 * @param {{root: string, signal: AbortSignal, onProgress: function(Object): void}} options
 *   Library folder, cancellation and progress reporting.
 * @returns {Promise<Object>} Summary of the run.
 */
async function syncNofv(client, options) {
  const { root, signal, onProgress } = options;

  onProgress({ stage: 'login' });
  await client.authorization(signal);

  onProgress({ stage: 'list', done: 0, total: null });
  const listed = await client.listClips(signal, (done, total) => {
    onProgress({ stage: 'list', done, total });
  });

  const clips = [];
  let failedDetails = 0;
  let checked = 0;
  onProgress({ stage: 'details', done: 0, total: listed.length });
  await runPool(listed, DETAIL_CONCURRENCY, async (entry) => {
    try {
      clips.push(await client.clip(entry.uriId, signal));
    } catch (error) {
      if (error.code === 'credentials') {
        throw error;
      }
      failedDetails += 1;
    }
    checked += 1;
    onProgress({ stage: 'details', done: checked, total: listed.length });
  }, signal);

  const summary = {
    clips: listed.length,
    present: 0,
    missing: 0,
    downloaded: 0,
    retagged: 0,
    moved: 0,
    failedClips: failedDetails,
    bytes: 0,
    cancelled: false,
  };
  if (signal.aborted) {
    summary.cancelled = true;
    return summary;
  }

  fs.mkdirSync(root, { recursive: true });
  removeLeftovers(root);
  const manifest = readManifest(root);
  const saveManifest = () => writeAtomic(path.join(root, MANIFEST),
    `${JSON.stringify(manifest, null, 1)}\n`);

  clips.sort(byPublication);
  const plans = clips.map((clip) => {
    if (!manifest.clips[clip.id]) {
      manifest.clips[clip.id] = { name: assignName(manifest, clip), files: [], tags: null };
    }
    const entry = manifest.clips[clip.id];
    const info = Library.describe(clip);
    const tagList = Library.tags(info);
    const wanted = Library.folders(clip).map((folder) => `${folder}/${entry.name}.mp4`);
    const source = [...wanted, ...entry.files].find((file) => exists(path.join(root, file)));
    const upgrade = Boolean(source) && qualityRank(clip.resolution) > qualityRank(entry.quality)
      && qualityRank(entry.quality) > 0;
    return {
      clip, entry, info, tagList, wanted, source, upgrade, stamp: Library.fingerprint(tagList),
    };
  });
  saveManifest();

  const downloads = plans.filter((plan) => !plan.source || plan.upgrade);
  summary.present = plans.filter((plan) => plan.source).length;
  summary.missing = plans.length - summary.present;
  summary.upgraded = 0;

  let storageError = null;
  const settle = (plan) => {
    const primary = path.join(root, plan.source);
    if (plan.entry.tags && plan.entry.tags !== plan.stamp) {
      return 'retag';
    }
    plan.wanted.forEach((file) => {
      const target = path.join(root, file);
      if (!exists(target)) {
        linkOrCopy(primary, target);
      }
    });
    return 'ok';
  };

  const finish = (plan) => {
    const text = Library.textFile(plan.info);
    const when = plan.info.day ? new Date(`${plan.info.day}T12:00:00`) : null;
    plan.wanted.forEach((file) => {
      const video = path.join(root, file);
      const note = video.replace(/\.mp4$/, '.txt');
      let current = null;
      try {
        current = fs.readFileSync(note, 'utf8');
      } catch (error) {
        current = null;
      }
      if (current !== text) {
        writeAtomic(note, text);
      }
      if (when && !Number.isNaN(when.getTime())) {
        fs.utimesSync(note, when, when);
        fs.utimesSync(video, when, when);
      }
    });
    const stale = plan.entry.files.filter((file) => !plan.wanted.some((kept) => samePath(file, kept)));
    stale.forEach((file) => {
      const video = path.join(root, file);
      removeWithFolders(root, video.replace(/\.mp4$/, '.txt'));
      removeWithFolders(root, video);
    });
    if (stale.length || (plan.entry.files.length
      && plan.wanted.some((file) => !plan.entry.files.includes(file)))) {
      summary.moved += 1;
    }
    plan.entry.files = [...plan.wanted];
    plan.entry.tags = plan.stamp;
    plan.entry.uriId = plan.clip.uriId;
    if (qualityRank(plan.clip.resolution) >= qualityRank(plan.entry.quality)) {
      plan.entry.quality = plan.clip.resolution || plan.entry.quality || null;
    }
  };

  const install = (plan, fresh) => {
    plan.wanted.slice(1).forEach((file) => {
      const other = path.join(root, file);
      if (!sameInode(other, fresh)) {
        fs.rmSync(other, { force: true });
        linkOrCopy(fresh, other);
      }
    });
    plan.source = plan.wanted[0];
  };

  const retag = async (plan) => {
    const primary = path.join(root, plan.source);
    const target = path.join(root, plan.wanted[0]);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    await ffmpeg(muxArgs(primary, `${target}.part`, plan.tagList), signal);
    fs.renameSync(`${target}.part`, target);
    install(plan, target);
    summary.retagged += 1;
  };

  for (const plan of plans.filter((item) => item.source && !item.upgrade)) {
    if (signal.aborted) {
      break;
    }
    try {
      if (settle(plan) === 'retag') {
        await retag(plan);
      }
      finish(plan);
    } catch (error) {
      if (STORAGE_ERRORS.has(error.code)) {
        storageError = error;
        break;
      }
      summary.failedClips += 1;
    }
  }
  saveManifest();
  if (storageError) {
    throw storageError;
  }

  let done = 0;
  const report = () => onProgress({
    stage: 'download',
    done,
    total: downloads.length,
    downloaded: summary.downloaded,
    failed: done - summary.downloaded - summary.upgraded,
    bytes: summary.bytes,
  });
  report();

  await runPool(downloads, DOWNLOAD_CONCURRENCY, async (plan) => {
    if (storageError) {
      return;
    }
    const target = path.join(root, plan.wanted[0]);
    try {
      const streams = await client.streams(plan.clip.id, signal);
      const input = streams.hls || streams.mpegDash;
      if (!input) {
        throw new Error('Kein Videostream angegeben.');
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      await ffmpeg(muxArgs(input, `${target}.part`, plan.tagList), signal);
      fs.renameSync(`${target}.part`, target);
      summary.bytes += fs.statSync(target).size;
      plan.entry.tags = plan.stamp;
      install(plan, target);
      settle(plan);
      finish(plan);
      if (plan.upgrade) {
        summary.upgraded += 1;
      } else {
        summary.downloaded += 1;
      }
    } catch (error) {
      fs.rmSync(`${target}.part`, { force: true });
      if (error.code === 'credentials') {
        throw error;
      }
      if (STORAGE_ERRORS.has(error.code)) {
        storageError = error;
      } else if (!signal.aborted) {
        summary.failedClips += 1;
      }
    }
    done += 1;
    report();
    if (summary.downloaded % 10 === 0) {
      saveManifest();
    }
  }, signal);

  saveManifest();
  if (storageError) {
    throw storageError;
  }
  summary.cancelled = signal.aborted;
  return summary;
}

module.exports = { syncNofv, MANIFEST };
