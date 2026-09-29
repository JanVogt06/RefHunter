const fs = require('node:fs');
const path = require('node:path');

/**
 * Keeps the schedules in a JSON file in the config volume, so they survive
 * container restarts and image updates.
 */
class Store {
  /**
   * @param {string} dir Config directory.
   */
  constructor(dir) {
    this.file = path.join(dir, 'schedules.json');
    fs.mkdirSync(dir, { recursive: true });
    this.schedules = this.read();
  }

  /**
   * Reads the schedules from disk.
   *
   * @returns {Array<Object>} Stored schedules, empty when there is no file yet.
   */
  read() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return Array.isArray(parsed.schedules) ? parsed.schedules : [];
    } catch (error) {
      if (error.code === 'ENOENT') {
        return [];
      }
      throw error;
    }
  }

  /**
   * Writes the schedules to disk through a temporary file.
   */
  save() {
    const temp = `${this.file}.part`;
    fs.writeFileSync(temp, `${JSON.stringify({ schedules: this.schedules }, null, 2)}\n`);
    fs.renameSync(temp, this.file);
  }

  /**
   * Looks up a schedule.
   *
   * @param {string} id Schedule id.
   * @returns {?Object} The schedule.
   */
  get(id) {
    return this.schedules.find((schedule) => schedule.id === id) || null;
  }

  /**
   * Adds a schedule and persists it.
   *
   * @param {Object} schedule Schedule to add.
   * @returns {Object} The stored schedule.
   */
  add(schedule) {
    this.schedules.push(schedule);
    this.save();
    return schedule;
  }

  /**
   * Merges changes into a schedule and persists it.
   *
   * @param {string} id Schedule id.
   * @param {Object} changes Fields to overwrite.
   * @returns {?Object} The updated schedule.
   */
  update(id, changes) {
    const schedule = this.get(id);
    if (!schedule) {
      return null;
    }
    Object.assign(schedule, changes);
    this.save();
    return schedule;
  }

  /**
   * Removes a schedule and persists the change.
   *
   * @param {string} id Schedule id.
   * @returns {boolean} Whether a schedule was removed.
   */
  remove(id) {
    const before = this.schedules.length;
    this.schedules = this.schedules.filter((schedule) => schedule.id !== id);
    if (this.schedules.length === before) {
      return false;
    }
    this.save();
    return true;
  }
}

module.exports = { Store };
