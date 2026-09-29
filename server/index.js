const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { loadSite } = require('./shared');
const { Store } = require('./store');
const { Scheduler, resolveFolder, location } = require('./scheduler');
const { listTargets, isWritable } = require('./targets');

const PORT = Number(process.env.PICHUNTER_API_PORT) || 8080;
const HOST = process.env.PICHUNTER_API_HOST || '127.0.0.1';
const CONFIG_DIR = path.resolve(process.env.PICHUNTER_CONFIG || '/config');
const SITE_DIR = path.resolve(process.env.PICHUNTER_SITE || path.join(__dirname, '..', 'site'));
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
const targets = () => listTargets(CONFIG_DIR);
const scheduler = new Scheduler({ store, site, targets, log });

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
      error: status === 500 ? 'Interner Fehler im PicHunter-Dienst.' : error.message,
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
  log(`PicHunter-Dienst lauscht auf ${HOST}:${PORT}, `
    + `Ablageorte ${mounted.length ? mounted.join(', ') : 'keine'}, `
    + `Zeitzone ${Intl.DateTimeFormat().resolvedOptions().timeZone}, `
    + `${store.schedules.length} Zeitpläne`);
});
