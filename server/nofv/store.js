const fs = require('node:fs');
const path = require('node:path');

const ID = 'nofv';
const DEFAULT_TIME = '04:00';

/**
 * Keeps the NOFV account and the schedule of the portal sync in the config
 * volume. The file is readable by the service user only, since it holds the
 * password needed to sign in again every night. It offers the same lookup
 * methods as the schedule store, so the scheduler can treat the portal sync
 * like any other schedule.
 */
class NofvStore {
  /**
   * @param {string} dir Config directory.
   */
  constructor(dir) {
    this.file = path.join(dir, 'nofv.json');
    fs.mkdirSync(dir, { recursive: true });
    const stored = this.read();
    this.account = stored.account || null;
    this.schedule = {
      id: ID,
      kind: 'nofv',
      name: 'NOFV-Portal',
      time: DEFAULT_TIME,
      enabled: true,
      history: [],
      ...(stored.schedule || {}),
    };
  }

  /**
   * Reads the stored data.
   *
   * @returns {{account: ?Object, schedule: ?Object}} Stored data, empty when there is no file yet.
   */
  read() {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8')) || {};
    } catch (error) {
      if (error.code === 'ENOENT') {
        return {};
      }
      throw error;
    }
  }

  /**
   * Writes the data to disk through a temporary file, readable by the owner only.
   */
  save() {
    const temp = `${this.file}.part`;
    const data = { account: this.account, schedule: this.schedule };
    fs.writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, this.file);
  }

  /**
   * Stores the account of the portal.
   *
   * @param {?{username: string, password: string}} account Account, null to remove it.
   */
  setAccount(account) {
    this.account = account;
    this.save();
  }

  /**
   * Lists the portal sync as a schedule while an account is stored.
   *
   * @returns {Array<Object>} The schedule, or nothing.
   */
  get schedules() {
    return this.account ? [this.schedule] : [];
  }

  /**
   * Looks up the portal schedule.
   *
   * @param {string} id Schedule id.
   * @returns {?Object} The schedule when the id is the portal's.
   */
  get(id) {
    return id === ID ? this.schedule : null;
  }

  /**
   * Merges changes into the portal schedule and persists it.
   *
   * @param {string} id Schedule id.
   * @param {Object} changes Fields to overwrite.
   * @returns {?Object} The updated schedule.
   */
  update(id, changes) {
    if (id !== ID) {
      return null;
    }
    Object.assign(this.schedule, changes);
    this.save();
    return this.schedule;
  }
}

module.exports = { NofvStore, NOFV_ID: ID };
