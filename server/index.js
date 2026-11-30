const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { loadSite } = require('./shared');
const { Store } = require('./store');
const { Scheduler, resolveFolder, location } = require('./scheduler');
const { listTargets, isWritable, isMounted } = require('./targets');
const { NofvClient } = require('./nofv/client');
const { NofvStore, NOFV_ID } = require('./nofv/store');

/**
 * Reads a setting from the environment under its current name, falling back
 * to the name it had before the project was renamed.
 *
 * @param {string} name Setting name without prefix.
 * @returns {string|undefined} The value.
 */
function setting(name) {
  return process.env[`REFHUNTER_${name}`] || process.env[`PICHUNTER_${name}`];
}

const PORT = Number(setting('API_PORT')) || 8080;
const HOST = setting('API_HOST') || '127.0.0.1';
const CONFIG_DIR = path.resolve(setting('CONFIG') || '/config');
const SITE_DIR = path.resolve(setting('SITE') || path.join(__dirname, '..', 'site'));
const NOFV_DIR = path.resolve(setting('NOFV') || '/nofv');
const BODY_LIMIT = 64 * 1024;
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const SAVE_RATE_LIMIT_RETRIES = 1;
const LEGACY_TARGET = '/photos';

/**
 * Writes a line to the container log.
 *
 * @param {string} message Text to log.
 */
function log(message) {
  process.stdout.write(`${new Date().toISOString()} ${message}\n`);
}

class HttpError extends Error {
  /**
   * @param {number} status HTTP status to answer with.
   * @param {string} message Message meant for display in the interface.
   */
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const site = loadSite(SITE_DIR);
const store = new Store(CONFIG_DIR);
const nofvStore = new NofvStore(CONFIG_DIR);
const targets = () => listTargets(CONFIG_DIR, [NOFV_DIR]);
let scheduler = null;
const nofvClient = new NofvClient({
  account: () => nofvStore.account,
  onThrottle: (seconds) => scheduler && scheduler.throttled(seconds),
});

/**
 * Tells why the NOFV library folder cannot be used.
 *
 * @returns {?string} Message for the interface, null when the folder is fine.
 */
function nofvProblem() {
  if (!isMounted(NOFV_DIR, CONFIG_DIR)) {
    return `Der Ordner ${NOFV_DIR} für die NOFV-Clips ist nicht eingebunden. Trage in der `
      + `docker-compose.yml unter volumes etwa ./NOFV-Portal:${NOFV_DIR} ein.`;
  }
  if (!isWritable(NOFV_DIR)) {
    return `Keine Schreibrechte in ${NOFV_DIR}. PUID und PGID in der docker-compose.yml `
      + 'müssen zu einem Benutzer passen, der dort schreiben darf.';
  }
  return null;
}

scheduler = new Scheduler({
  store,
  site,
  targets,
  log,
  nofv: {
    store: nofvStore, client: nofvClient, root: NOFV_DIR, check: nofvProblem,
  },
});

if (store.schedules.some((schedule) => !schedule.target)) {
  store.schedules.forEach((schedule) => {
    schedule.target = schedule.target || LEGACY_TARGET;
  });
  store.save();
}

/**
 * Sends a JSON response that is never cached.
 *
 * @param {http.ServerResponse} response Response to write.
 * @param {number} status HTTP status.
 * @param {*} payload Value to serialise.
 */
function send(response, status, payload) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(payload));
}

/**
 * Reads and parses a JSON request body.
 *
 * @param {http.IncomingMessage} request Incoming request.
 * @returns {Promise<Object>} Parsed body, empty when there is none.
 */
function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        reject(new HttpError(413, 'Die Anfrage ist zu groß.'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (!chunks.length) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        reject(new HttpError(400, 'Die Anfrage war kein gültiges JSON.'));
      }
    });
    request.on('error', reject);
  });
}

/**
 * Normalises a folder entered by the user into a relative path whose segments
 * are safe file names.
 *
 * @param {string} folder Folder as entered.
 * @returns {string} Cleaned relative folder, empty when nothing usable is left.
 */
function cleanFolder(folder) {
  return String(folder || '')
    .split(/[/\\]+/)
    .map((segment) => segment.trim())
    .filter((segment) => segment && segment !== '.' && segment !== '..')
    .map((segment) => site.Collect.sanitize(segment))
    .join('/');
}

/**
 * Lists the folders directly below a target, as suggestions for the folder
 * field.
 *
 * @param {string} target Target folder, must be one of the mounted targets.
 * @returns {Array<string>} Folder names, sorted.
 */
function listFolders(target) {
  if (!targets().includes(target)) {
    return [];
  }
  try {
    return fs.readdirSync(target, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b, 'de'));
  } catch (error) {
    return [];
  }
}

/**
 * Validates the fields of a schedule and resolves the referee behind its link.
 *
 * @param {Object} body Request body.
 * @param {?Object} existing Schedule being edited, null when creating one.
 * @returns {Promise<Object>} Fields to store.
 */
async function scheduleFields(body, existing) {
  const fields = {};

  if (body.link !== undefined || !existing) {
    const parsed = site.Fupa.parseInput(body.link);
    if (!parsed || parsed.kind !== 'referee') {
      throw new HttpError(400, 'Bitte den Link zu einem Schiedsrichterprofil angeben.');
    }
    if (!existing || existing.slug !== parsed.slug) {
      let referee;
      try {
        referee = await site.Fupa.loadReferee(parsed.slug, SAVE_RATE_LIMIT_RETRIES);
      } catch (error) {
        throw new HttpError(
          error.code === 'not-found' ? 404 : 502,
          error.code === 'not-found'
            ? 'Dieses Schiedsrichterprofil gibt es auf fupa.net nicht.'
            : `fupa.net ist gerade nicht erreichbar: ${error.message}`,
        );
      }
      fields.slug = parsed.slug;
      fields.name = site.Collect.refereeName(referee, parsed.slug);
      fields.link = `https://www.fupa.net/referee/${parsed.slug}`;
    }
  }

  if (body.time !== undefined || !existing) {
    if (!TIME_PATTERN.test(String(body.time || ''))) {
      throw new HttpError(400, 'Die Uhrzeit muss im Format HH:MM angegeben werden.');
    }
    fields.time = body.time;
  }

  if (body.target !== undefined || !existing) {
    const mounted = targets();
    const target = body.target === undefined && mounted.length === 1
      ? mounted[0]
      : String(body.target || '');
    if (!mounted.length) {
      throw new HttpError(400, 'Es ist kein Fotoordner in den Container eingebunden.');
    }
    if (!mounted.includes(target)) {
      throw new HttpError(400, `Der Ablageort ${target || '(leer)'} ist im Container nicht eingebunden.`);
    }
    fields.target = target;
  }

  if (body.folder !== undefined || !existing) {
    const folder = cleanFolder(body.folder);
    if (!resolveFolder(fields.target || existing.target, folder)) {
      throw new HttpError(400, 'Dieser Ordner ist nicht erlaubt.');
    }
    fields.folder = folder;
  }

  if (body.enabled !== undefined) {
    fields.enabled = Boolean(body.enabled);
  } else if (!existing) {
    fields.enabled = true;
  }

  const merged = { ...existing, ...fields };
  const duplicate = store.schedules.find((schedule) => schedule !== existing
    && schedule.slug === merged.slug && location(schedule) === location(merged));
  if (duplicate) {
    throw new HttpError(409, 'Dieses Profil wird bereits in diesen Ordner geholt.');
  }

  return fields;
}

/**
 * Adds the planning data to a stored schedule for the interface.
 *
 * @param {Object} schedule Stored schedule.
 * @returns {Object} Schedule with its next run.
 */
function present(schedule) {
  return { ...schedule, history: schedule.history || [], nextRun: scheduler.nextRun(schedule.id) };
}

/**
 * Describes the NOFV account and its schedule for the interface. The password
 * never leaves the service.
 *
 * @returns {Object} Account name, schedule, library folder and its problem.
 */
function presentNofv() {
  const account = nofvStore.account;
  return {
    account: account ? { username: account.username, savedAt: account.savedAt || null } : null,
    schedule: present(nofvStore.schedule),
    root: NOFV_DIR,
    problem: nofvProblem(),
  };
}

/**
 * Checks the account entered in the interface by signing in with it, and
 * stores it when the portal accepts it. An empty password keeps the stored one.
 *
 * @param {Object} body Request body with username and password.
 * @returns {Promise<void>} Resolves once stored.
 */
async function saveNofvAccount(body) {
  const username = String(body.username || '').trim();
  const stored = nofvStore.account;
  const password = String(body.password || '')
    || (stored && stored.username === username ? stored.password : '');
  if (!username || !password) {
    throw new HttpError(400, 'Bitte E-Mail-Adresse und Passwort angeben.');
  }
  if (scheduler.status().running && scheduler.status().running.id === NOFV_ID) {
    throw new HttpError(409, 'Während eines Abgleichs lassen sich die Zugangsdaten nicht ändern.');
  }
  try {
    await nofvClient.signIn(username, password);
  } catch (error) {
    throw new HttpError(error.code === 'credentials' ? 400 : 502, error.message);
  }
  nofvStore.setAccount({ username, password, savedAt: new Date().toISOString() });
  scheduler.plan(nofvStore.schedule);
  log(`NOFV-Zugang gespeichert für ${username}`);
}

/**
 * Validates changes to the NOFV schedule.
 *
 * @param {Object} body Request body with time and enabled.
 * @returns {Object} Fields to store.
 */
function nofvScheduleFields(body) {
  const fields = {};
  if (body.time !== undefined) {
    if (!TIME_PATTERN.test(String(body.time || ''))) {
      throw new HttpError(400, 'Die Uhrzeit muss im Format HH:MM angegeben werden.');
    }
    fields.time = body.time;
  }
  if (body.enabled !== undefined) {
    fields.enabled = Boolean(body.enabled);
  }
  return fields;
}

/**
 * Routes one API request.
 *
 * @param {http.IncomingMessage} request Incoming request.
 * @param {http.ServerResponse} response Response to write.
 */
async function handle(request, response) {
  const url = new URL(request.url, 'http://localhost');
  const parts = url.pathname.replace(/^\/api\/?/, '').split('/').filter(Boolean);
  const method = request.method;

  if (method === 'GET' && parts[0] === 'health') {
    send(response, 200, { ok: true });
    return;
  }

  if (method === 'GET' && parts[0] === 'state') {
    send(response, 200, {
      now: new Date().toISOString(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      targets: targets().map((target) => ({ path: target, writable: isWritable(target) })),
      user: typeof process.getuid === 'function'
        ? { uid: process.getuid(), gid: process.getgid() }
        : null,
      schedules: store.schedules.map(present),
      nofv: presentNofv(),
      ...scheduler.status(),
    });
    return;
  }

  if (method === 'GET' && parts[0] === 'folders') {
    send(response, 200, { folders: listFolders(url.searchParams.get('target') || '') });
    return;
  }

  if (method === 'POST' && parts[0] === 'cancel') {
    send(response, 200, { cancelled: scheduler.cancel() });
    return;
  }

  if (parts[0] === 'nofv') {
    if (parts[1] === 'account' && method === 'PUT') {
      await saveNofvAccount(await readBody(request));
      send(response, 200, presentNofv());
      return;
    }
    if (parts[1] === 'account' && method === 'DELETE') {
      scheduler.forget(NOFV_ID);
      nofvClient.forget();
      nofvStore.setAccount(null);
      log('NOFV-Zugang entfernt');
      send(response, 200, presentNofv());
      return;
    }
    if (parts[1] === 'schedule' && method === 'PUT') {
      const schedule = nofvStore.update(NOFV_ID, nofvScheduleFields(await readBody(request)));
      scheduler.plan(schedule);
      send(response, 200, presentNofv());
      return;
    }
    if (parts[1] === 'run' && method === 'POST') {
      if (!nofvStore.account) {
        throw new HttpError(400, 'Bitte zuerst die Zugangsdaten für das NOFV-Portal speichern.');
      }
      send(response, 202, { queued: scheduler.enqueue(NOFV_ID, 'manual') });
      return;
    }
  }

  if (parts[0] === 'schedules' && parts.length === 1 && method === 'POST') {
    const fields = await scheduleFields(await readBody(request), null);
    const schedule = store.add({
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      history: [],
      ...fields,
    });
    scheduler.plan(schedule);
    log(`Zeitplan angelegt: ${schedule.name} um ${schedule.time} nach ${location(schedule)}`);
    send(response, 201, present(schedule));
    return;
  }

  if (parts[0] === 'schedules' && parts.length >= 2) {
    const existing = store.get(parts[1]);
    if (!existing) {
      throw new HttpError(404, 'Diesen Zeitplan gibt es nicht mehr.');
    }

    if (parts.length === 2 && method === 'PUT') {
      const fields = await scheduleFields(await readBody(request), existing);
      const schedule = store.update(existing.id, fields);
      scheduler.plan(schedule);
      send(response, 200, present(schedule));
      return;
    }

    if (parts.length === 2 && method === 'DELETE') {
      scheduler.forget(existing.id);
      store.remove(existing.id);
      log(`Zeitplan gelöscht: ${existing.name}`);
      send(response, 200, { deleted: true });
      return;
    }

    if (parts.length === 3 && parts[2] === 'run' && method === 'POST') {
      send(response, 202, { queued: scheduler.enqueue(existing.id, 'manual') });
      return;
    }
  }

  throw new HttpError(404, 'Unbekannter Pfad.');
}

const server = http.createServer((request, response) => {
  handle(request, response).catch((error) => {
    const status = error instanceof HttpError ? error.status : 500;
    if (status === 500) {
      log(`Fehler: ${error.stack || error.message}`);
    }
    send(response, status, {
      error: status === 500 ? 'Interner Fehler im RefHunter-Dienst.' : error.message,
    });
  });
});

/**
 * Stops accepting requests and cancels a running sync before exiting.
 */
function shutdown() {
  scheduler.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

server.listen(PORT, HOST, () => {
  scheduler.start();
  const mounted = targets();
  log(`RefHunter-Dienst lauscht auf ${HOST}:${PORT}, `
    + `Ablageorte ${mounted.length ? mounted.join(', ') : 'keine'}, `
    + `NOFV-Ordner ${NOFV_DIR}${nofvProblem() ? ' (nicht nutzbar)' : ''}, `
    + `NOFV-Zugang ${nofvStore.account ? 'hinterlegt' : 'fehlt'}, `
    + `Zeitzone ${Intl.DateTimeFormat().resolvedOptions().timeZone}, `
    + `${store.schedules.length} Zeitpläne`);
});
