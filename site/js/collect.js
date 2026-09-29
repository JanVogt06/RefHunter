const Collect = (() => {
  const IMAGE_ATTEMPTS = 4;
  const IMAGE_BACKOFF_MS = [500, 1500, 4000];
  const RETRY_CAP_MS = 15000;

  /**
   * Replaces characters that are not allowed in file names on common operating
   * systems and collapses the remaining whitespace.
   *
   * @param {string} value Raw name.
   * @returns {string} Name that is safe to use as a file or folder name.
   */
  function sanitize(value) {
    return String(value)
      .replace(/[\\/:*?"<>|]/g, '-')
      .replace(/\s+/g, ' ')
      .replace(/^[.\s]+|[.\s]+$/g, '')
      .trim() || 'Unbenannt';
  }

  /**
   * Builds the archive name of a fixture. Team names may already contain a
   * hyphen once a slash has been replaced, so the two sides are separated by a
   * word instead.
   *
   * @param {{home: string, away: string}} names Team display names.
   * @returns {string} Name safe to use as a folder and file prefix.
   */
  function fixtureName(names) {
    return sanitize(`${names.home} vs ${names.away}`);
  }

  /**
   * Builds the file name of the photo at a one based position.
   *
   * @param {string} fileBase Prefix shared by every photo of a match.
   * @param {number} number Position of the photo.
   * @returns {string} File name including the extension.
   */
  function photoName(fileBase, number) {
    return `${fileBase} - ${String(number).padStart(3, '0')}.${CONFIG.fileExtension}`;
  }

  /**
   * Collects the metadata that gets stamped into every photo of a match. The
   * photos arrive from fupa stripped of their capture time, so the kickoff and
   * the venue are written in its place.
   *
   * @param {Object} match Match payload.
   * @param {{home: string, away: string}} names Team display names.
   * @returns {{dateTime: ?string, offset: ?string, date: ?Date, description: string,
   *   gps: ?{lat: number, lon: number}}} Metadata for the photos.
   */
  function photoMeta(match, names) {
    const kickoff = Fupa.parseKickoff(match && match.kickoff);
    const place = Fupa.venue(match);

    const parts = [`${names.home} vs ${names.away}`];
    if (kickoff) {
      parts.push(kickoff.day);
    }
    if (place && place.name) {
      parts.push(place.name);
    }
    if (place && place.city && !place.name.includes(place.city)) {
      parts.push(place.city);
    }

    return {
      dateTime: kickoff ? kickoff.exif : null,
      offset: kickoff ? kickoff.offset : null,
      date: kickoff ? kickoff.date : null,
      description: parts.join(', '),
      gps: place ? place.gps : null,
    };
  }

  /**
   * Runs an async task over a list with a bounded number of parallel lanes,
   * preserving the input order of any results the task stores itself. Once the
   * signal aborts, no further items are started.
   *
   * @param {Array} items Work items.
   * @param {number} limit Maximum number of concurrent tasks.
   * @param {function(*, number): Promise<void>} task Called per item and index.
   * @param {AbortSignal} [signal] Stops handing out new items when aborted.
   * @returns {Promise<void>} Resolves once every started item has finished.
   */
  async function runPool(items, limit, task, signal) {
    let next = 0;
    const lanes = Array.from(
      { length: Math.max(1, Math.min(limit, items.length)) },
      async () => {
        while (next < items.length && !(signal && signal.aborted)) {
          const index = next;
          next += 1;
          await task(items[index], index);
        }
      },
    );
    await Promise.all(lanes);
  }

  /**
   * Waits for the given number of milliseconds.
   *
   * @param {number} ms Delay.
   * @returns {Promise<void>} Resolves once the delay has passed.
   */
  function wait(ms) {
    return new Promise((resolve) => { setTimeout(resolve, ms); });
  }

  /**
   * Fetches one photo and stamps the match metadata into it. Transient failures
   * are repeated with a growing delay, and a throttled host is given the time
   * it asks for.
   *
   * @param {string} url Image URL.
   * @param {number} [attempts] Number of tries, defaults to IMAGE_ATTEMPTS.
   * @param {Object} [meta] Metadata to stamp into the photo.
   * @returns {Promise<Uint8Array>} The photo bytes.
   */
  async function fetchPhoto(url, attempts, meta) {
    const budget = attempts || IMAGE_ATTEMPTS;
    let lastError = null;

    for (let attempt = 0; attempt < budget; attempt += 1) {
      if (attempt > 0) {
        await wait(IMAGE_BACKOFF_MS[Math.min(attempt - 1, IMAGE_BACKOFF_MS.length - 1)]);
      }

      try {
        const response = await fetch(url);

        if (response.status === 429 || response.status === 503) {
          const seconds = Number(response.headers.get('Retry-After'));
          if (Number.isFinite(seconds) && seconds > 0) {
            await wait(Math.min(seconds * 1000, RETRY_CAP_MS));
          }
          throw new Error(`Status ${response.status}`);
        }

        if (!response.ok) {
          throw new Error(`Status ${response.status}`);
        }

        const raw = new Uint8Array(await response.arrayBuffer());
        return meta ? Exif.apply(raw, meta) : raw;
      } catch (error) {
        lastError = error;
      }
    }

    throw lastError || new Error('unreachable');
  }

  /**
   * Loads the galleries behind a list of stream stubs and returns the distinct
   * photo paths they contain.
   *
   * @param {Array<Object>} stubs Gallery stubs from a match stream.
   * @returns {Promise<Array<string>>} Image base paths.
   */
  async function galleryPaths(stubs) {
    const galleries = [];
    for (const stub of stubs) {
      galleries.push(await Fupa.loadGallery(stub.id));
    }
    return [...new Set(galleries.flatMap((gallery) => Fupa.photoPaths(gallery)))];
  }

  /**
   * Loads every photo of a single match and turns it into one job.
   *
   * @param {string} slug Match slug.
   * @returns {Promise<{names: Object, job: (Object|null)}>} Names and job.
   */
  async function match(slug) {
    const [detail, stream] = await Promise.all([
      Fupa.loadMatch(slug),
      Fupa.loadStream(slug),
    ]);

    const names = Fupa.teamNames(detail);
    const paths = await galleryPaths(Fupa.extractGalleries(stream));
    if (!paths.length) {
      return { names, job: null };
    }

    const base = fixtureName(names);
    return {
      names,
      job: {
        slug,
        kickoff: detail.kickoff || '',
        folder: base,
        fileBase: base,
        paths,
        meta: photoMeta(detail, names),
      },
    };
  }

  /**
   * Loads every photo of a single gallery and turns it into one job.
   *
   * @param {string} id Gallery id.
   * @returns {Promise<{names: Object, job: (Object|null)}>} Names and job.
   */
  async function gallery(id) {
    const payload = await Fupa.loadGallery(id);
    const slug = payload.match && payload.match.slug;
    const detail = slug ? await Fupa.loadMatch(slug) : payload.match;
    const names = Fupa.teamNames(detail);

    const paths = Fupa.photoPaths(payload);
    if (!paths.length) {
      return { names, job: null };
    }

    const base = fixtureName(names);
    return {
      names,
      job: {
        slug: slug || `gallery-${id}`,
        kickoff: (detail && detail.kickoff) || '',
        folder: base,
        fileBase: base,
        paths,
        meta: photoMeta(detail, names),
      },
    };
  }

  /**
   * Reads the display name of a referee profile.
   *
   * @param {Object} referee Referee payload.
   * @param {string} slug Fallback when the profile carries no name.
   * @returns {string} Display name.
   */
  function refereeName(referee, slug) {
    return (referee && referee.name)
      || `${(referee && referee.firstName) || ''} ${(referee && referee.lastName) || ''}`.trim()
      || slug;
  }

  /**
   * Walks every season of a referee, checks each match for galleries and builds
   * one job per match that actually has photos.
   *
   * @param {string} slug Referee slug.
   * @param {{onProgress: (function(Object): void|undefined),
   *   signal: (AbortSignal|undefined)}} [options] Progress callback, which is
   *   told about the stages profile, season and scan, and a signal that stops
   *   the scan early.
   * @returns {Promise<{name: string, jobs: Array<Object>, scanned: number, failed: number}>}
   */
  async function referee(slug, options) {
    const { onProgress, signal } = options || {};
    const report = onProgress || (() => {});

    const name = refereeName(await Fupa.loadReferee(slug), slug);
    report({ stage: 'profile', name });

    const matches = await Fupa.loadRefereeMatches(slug, (season) => {
      report({ stage: 'season', name, season });
    });

    if (!matches.length) {
      return { name, jobs: [], scanned: 0, failed: 0 };
    }

    const jobs = [];
    let checked = 0;
    let failed = 0;

    await runPool(matches, CONFIG.scanConcurrency, async (entry) => {
      try {
        const stubs = Fupa.extractGalleries(await Fupa.loadStream(entry.slug));
        const paths = stubs.length ? await galleryPaths(stubs) : [];

        if (paths.length) {
          const detail = await Fupa.loadMatch(entry.slug);
          const names = Fupa.teamNames(detail);
          const base = fixtureName(names);
          const day = entry.kickoff.slice(0, 10);
          jobs.push({
            slug: entry.slug,
            kickoff: entry.kickoff,
            title: `${names.home} – ${names.away}`,
            folder: sanitize(day ? `${day} ${base}` : base),
            fileBase: base,
            paths,
            meta: photoMeta(detail, names),
          });
        }
      } catch (error) {
        failed += 1;
      }

      checked += 1;
      report({
        stage: 'scan',
        name,
        checked,
        total: matches.length,
        matches: jobs.length,
        photos: jobs.reduce((total, job) => total + job.paths.length, 0),
      });
    }, signal);

    if (signal && signal.aborted) {
      throw new Error('cancelled');
    }

    jobs.sort((a, b) => (a.kickoff < b.kickoff ? -1 : 1));
    return { name, jobs, scanned: matches.length, failed };
  }

  return {
    sanitize,
    fixtureName,
    photoName,
    photoMeta,
    runPool,
    fetchPhoto,
    match,
    gallery,
    referee,
    refereeName,
  };
})();
