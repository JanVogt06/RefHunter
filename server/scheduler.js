const path = require('node:path');
const { syncReferee } = require('./sync');

const TICK_MS = 15000;
const HISTORY_LIMIT = 10;

/**
 * Resolves a folder given relative to the photo root and refuses anything that
 * would end up outside of it.
 *
 * @param {string} root Photo root inside the container.
 * @param {string} folder Folder relative to the root.
 * @returns {?string} Absolute path, or null when the folder escapes the root.
 */
function resolveFolder(root, folder) {
  const target = path.resolve(root, String(folder || '').replace(/^[/\\]+/, ''));
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    return null;
  }
  return target;
}

/**
 * Computes the next moment a daily time of day comes around, in the time zone
 * of the container.
 *
 * @param {string} time Time of day as HH:MM.
 * @param {Date} [after] Reference moment, defaults to now.
 * @returns {Date} The next occurrence strictly after the reference.
 */
function nextOccurrence(time, after) {
  const from = after || new Date();
  const [hours, minutes] = time.split(':').map(Number);
  const candidate = new Date(from);
  candidate.setHours(hours, minutes, 0, 0);
  if (candidate <= from) {
    candidate.setDate(candidate.getDate() + 1);
    candidate.setHours(hours, minutes, 0, 0);
  }
  return candidate;
}

/**
 * Derives the outcome of a finished run from its summary.
 *
 * @param {Object} summary Summary returned by the sync.
 * @returns {string} One of ok, partial or cancelled.
 */
function outcome(summary) {
  if (summary.cancelled) {
    return 'cancelled';
  }
  return summary.failedPhotos || summary.failedMatches ? 'partial' : 'ok';
}

/**
 * Fires the stored schedules at their time of day and works through the
 * resulting runs one after another, so a night with several profiles never
 * hits fupa with more than one scan at a time.
 */
class Scheduler {
  /**
   * @param {{store: Object, site: Object, photosRoot: string,
   *   log: function(string): void}} options Collaborators.
   */
  constructor(options) {
    this.store = options.store;
    this.site = options.site;
    this.photosRoot = options.photosRoot;
    this.log = options.log;
    this.next = new Map();
    this.queue = [];
    this.running = null;
    this.controller = null;
    this.draining = false;

    this.site.Fupa.onThrottle((seconds) => {
      if (this.running) {
        this.running.throttledUntil = new Date(Date.now() + seconds * 1000).toISOString();
      }
    });
  }

  /**
   * Plans every schedule and starts checking the clock.
   */
  start() {
    this.store.schedules.forEach((schedule) => this.plan(schedule));
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  /**
   * Stops checking the clock and cancels a running sync.
   */
  stop() {
    clearInterval(this.timer);
    this.cancel();
  }

  /**
   * Computes when a schedule fires next. Runs missed while the container was
   * down are not caught up.
   *
   * @param {Object} schedule The schedule.
   */
  plan(schedule) {
    if (schedule.enabled) {
      this.next.set(schedule.id, nextOccurrence(schedule.time));
    } else {
      this.next.delete(schedule.id);
    }
  }

  /**
   * Forgets a deleted schedule and drops it from the queue.
   *
   * @param {string} id Schedule id.
   */
  forget(id) {
    this.next.delete(id);
    this.queue = this.queue.filter((item) => item.id !== id);
    if (this.running && this.running.id === id) {
      this.cancel();
    }
  }

  /**
   * Queues every schedule whose time has come.
   */
  tick() {
    const now = new Date();
    this.store.schedules.forEach((schedule) => {
      const due = this.next.get(schedule.id);
      if (schedule.enabled && due && due <= now) {
        this.next.set(schedule.id, nextOccurrence(schedule.time, now));
        this.enqueue(schedule.id, 'schedule');
      }
    });
  }

  /**
   * Queues a run unless the schedule is already running or waiting.
   *
   * @param {string} id Schedule id.
   * @param {string} trigger Either schedule or manual.
   * @returns {boolean} Whether the run was queued.
   */
  enqueue(id, trigger) {
    const busy = (this.running && this.running.id === id)
      || this.queue.some((item) => item.id === id);
    if (busy || !this.store.get(id)) {
      return false;
    }
    this.queue.push({ id, trigger, queuedAt: new Date().toISOString() });
    this.drain();
    return true;
  }

  /**
   * Cancels the run in progress. Photos already written stay in place.
   *
   * @returns {boolean} Whether a run was cancelled.
   */
  cancel() {
    if (!this.controller) {
      return false;
    }
    this.controller.abort();
    return true;
  }

  /**
   * Works through the queue until it is empty.
   */
  async drain() {
    if (this.draining) {
      return;
    }
    this.draining = true;
    while (this.queue.length) {
      await this.execute(this.queue.shift());
    }
    this.draining = false;
  }

  /**
   * Runs one sync and records its outcome in the history of the schedule.
   *
   * @param {{id: string, trigger: string}} item Queued run.
   */
  async execute(item) {
    const schedule = this.store.get(item.id);
    if (!schedule) {
      return;
    }

    const startedAt = new Date().toISOString();
    this.controller = new AbortController();
    this.running = {
      id: schedule.id,
      trigger: item.trigger,
      startedAt,
      progress: { stage: 'profile', name: schedule.name },
      throttledUntil: null,
    };
    this.log(`Starte ${schedule.name} nach ${schedule.folder} (${item.trigger})`);

    let entry;
    try {
      const root = resolveFolder(this.photosRoot, schedule.folder);
      if (!root) {
        throw new Error('Der Zielordner liegt außerhalb des Foto-Verzeichnisses.');
      }
      const summary = await syncReferee(this.site, {
        slug: schedule.slug,
        root,
        signal: this.controller.signal,
        onProgress: (progress) => {
          this.running.progress = progress;
        },
      });
      entry = { ...summary, status: outcome(summary) };
      this.log(`${summary.cancelled ? 'Abgebrochen' : 'Fertig'} ${schedule.name}: `
        + `${summary.downloaded} neu, ${summary.failedPhotos} fehlend, `
        + `${summary.present} vorhanden`);
    } catch (error) {
      const cancelled = this.controller.signal.aborted;
      entry = {
        status: cancelled ? 'cancelled' : 'error',
        message: cancelled ? null : error.message,
      };
      this.log(`${cancelled ? 'Abgebrochen' : 'Fehler bei'} ${schedule.name}`
        + `${cancelled ? '' : `: ${error.message}`}`);
    }

    const run = {
      trigger: item.trigger,
      startedAt,
      finishedAt: new Date().toISOString(),
      ...entry,
    };
    delete run.name;

    if (this.store.get(schedule.id)) {
      this.store.update(schedule.id, {
        history: [run, ...(schedule.history || [])].slice(0, HISTORY_LIMIT),
      });
    }
    this.running = null;
    this.controller = null;
  }

  /**
   * Describes what is going on right now.
   *
   * @returns {{running: ?Object, queue: Array<Object>}} Current run and waiting runs.
   */
  status() {
    return { running: this.running, queue: this.queue };
  }

  /**
   * Tells when a schedule fires next.
   *
   * @param {string} id Schedule id.
   * @returns {?string} ISO timestamp, or null when it is disabled.
   */
  nextRun(id) {
    const due = this.next.get(id);
    return due ? due.toISOString() : null;
  }
}

module.exports = { Scheduler, resolveFolder, nextOccurrence };
