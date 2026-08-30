(() => {
  const PREVIEW_VARIANT = '300x200.jpeg';
  const PREVIEW_LIMIT = 12;
  const IMAGE_ATTEMPTS = 4;
  const STRAGGLER_ATTEMPTS = 2;
  const IMAGE_BACKOFF_MS = [500, 1500, 4000];
  const RETRY_CAP_MS = 15000;

  const form = document.getElementById('search-form');
  const input = document.getElementById('link-input');
  const searchButton = document.getElementById('search-button');
  const status = document.getElementById('status');
  const result = document.getElementById('result');
  const resultTitle = document.getElementById('result-title');
  const resultMeta = document.getElementById('result-meta');
  const preview = document.getElementById('preview');
  const downloadButton = document.getElementById('download-button');
  const progress = document.getElementById('progress');
  const progressBar = document.getElementById('progress-bar');
  const progressLabel = document.getElementById('progress-label');

  const HINTS = {
    'proxy-unreachable':
      'Läuft der Container? Starte ihn mit <code>docker compose up -d</code> und '
      + 'öffne die Seite über seinen Port, nicht als lokale Datei.',
    'api-error':
      'fupa.net hat einen Fehler gemeldet. Versuche es in ein paar Minuten noch einmal.',
    'rate-limited':
      'fupa.net erlaubt nur eine begrenzte Zahl von Anfragen. Warte etwa eine '
      + 'Minute und versuche es dann noch einmal.',
    'zip-too-large':
      'Das Archiv würde die Grenzen des ZIP-Formats sprengen (4 GB oder 65.535 Dateien). '
      + 'Lade einzelne Spiele statt des ganzen Profils.',
  };

  let current = null;

  /**
   * Replaces characters that are not allowed in file names on common operating
   * systems and collapses the remaining whitespace.
   *
   * @param {string} value Raw name.
   * @returns {string} Name that is safe to use inside the archive.
   */
  function sanitize(value) {
    return String(value)
      .replace(/[\\/:*?"<>|]/g, '-')
      .replace(/\s+/g, ' ')
      .replace(/^[.\s]+|[.\s]+$/g, '')
      .trim() || 'Unbenannt';
  }

  /**
   * Formats a byte count as a human readable size.
   *
   * @param {number} bytes Size in bytes.
   * @returns {string} Localised size with unit.
   */
  function formatSize(bytes) {
    const megabytes = bytes / (1024 * 1024);
    if (megabytes >= 1024) {
      return `${(megabytes / 1024).toFixed(1).replace('.', ',')} GB`;
    }
    return `${megabytes.toFixed(1).replace('.', ',')} MB`;
  }

  /**
   * Formats a count with German thousands separators.
   *
   * @param {number} value Count to format.
   * @returns {string} Localised number.
   */
  function formatCount(value) {
    return value.toLocaleString('de-DE');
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
   * Collects the metadata that gets stamped into every photo of a match. The
   * photos arrive from fupa stripped of their capture time, so the kickoff and
   * the venue are written in its place.
   *
   * @param {Object} match Match payload.
   * @param {{home: string, away: string}} names Team display names.
   * @returns {{dateTime: ?string, offset: ?string, date: ?Date, description: string,
   *   gps: ?{lat: number, lon: number}}} Metadata for the archive.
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
   * Writes a message into the status line.
   *
   * @param {string} message Text to show, may be empty to clear the line.
   * @param {string} [code] Error code that selects an additional hint.
   */
  function setStatus(message, code) {
    status.textContent = message || '';
    status.classList.remove('is-warning');
    status.classList.toggle('is-error', Boolean(code));
    if (message && code && HINTS[code]) {
      const hint = document.createElement('span');
      hint.className = 'status-hint';
      hint.innerHTML = HINTS[code];
      status.appendChild(hint);
    }
  }

  /**
   * Writes a message into the status line that reports a partial result rather
   * than a failure.
   *
   * @param {string} message Text to show.
   */
  function setNotice(message) {
    status.textContent = message;
    status.classList.remove('is-error');
    status.classList.add('is-warning');
  }

  /**
   * Hides the result panel and clears everything it holds.
   */
  function resetResult() {
    current = null;
    result.hidden = true;
    preview.innerHTML = '';
    progress.hidden = true;
    progressBar.style.width = '0';
    progressLabel.textContent = '';
    downloadButton.disabled = false;
  }

  /**
   * Runs an async task over a list with a bounded number of parallel lanes,
   * preserving the input order of any results the task stores itself.
   *
   * @param {Array} items Work items.
   * @param {number} limit Maximum number of concurrent tasks.
   * @param {function(*, number): Promise<void>} task Called per item and index.
   * @returns {Promise<void>} Resolves once every item has been processed.
   */
  async function runPool(items, limit, task) {
    let next = 0;
    const lanes = Array.from(
      { length: Math.max(1, Math.min(limit, items.length)) },
      async () => {
        while (next < items.length) {
          const index = next;
          next += 1;
          await task(items[index], index);
        }
      },
    );
    await Promise.all(lanes);
  }

  /**
   * Renders up to a fixed number of thumbnails for the found photos.
   *
   * @param {Array<string>} paths Image base paths.
   */
  function renderPreview(paths) {
    preview.innerHTML = '';
    paths.slice(0, PREVIEW_LIMIT).forEach((path, index) => {
      const image = document.createElement('img');
      image.src = Fupa.imageUrl(path, PREVIEW_VARIANT);
      image.alt = `Vorschau ${index + 1}`;
      image.loading = 'lazy';
      preview.appendChild(image);
    });
  }

  /**
   * Loads every photo of a single match and turns it into one archive job.
   *
   * @param {string} slug Match slug.
   * @returns {Promise<{names: Object, job: (Object|null)}>} Names and job.
   */
  async function collectMatch(slug) {
    const [match, stream] = await Promise.all([
      Fupa.loadMatch(slug),
      Fupa.loadStream(slug),
    ]);

    const names = Fupa.teamNames(match);
    const galleries = [];
    for (const stub of Fupa.extractGalleries(stream)) {
      galleries.push(await Fupa.loadGallery(stub.id));
    }

    const paths = [...new Set(galleries.flatMap((gallery) => Fupa.photoPaths(gallery)))];
    if (!paths.length) {
      return { names, job: null };
    }

    const base = fixtureName(names);
    return {
      names,
      job: { folder: base, fileBase: base, paths, meta: photoMeta(match, names) },
    };
  }

  /**
   * Loads every photo of a single gallery and turns it into one archive job.
   *
   * @param {string} id Gallery id.
   * @returns {Promise<{names: Object, job: (Object|null)}>} Names and job.
   */
  async function collectGallery(id) {
    const gallery = await Fupa.loadGallery(id);
    const slug = gallery.match && gallery.match.slug;
    const match = slug ? await Fupa.loadMatch(slug) : gallery.match;
    const names = Fupa.teamNames(match);

    const paths = Fupa.photoPaths(gallery);
    if (!paths.length) {
      return { names, job: null };
    }

    const base = fixtureName(names);
    return {
      names,
      job: { folder: base, fileBase: base, paths, meta: photoMeta(match, names) },
    };
  }

  /**
   * Walks every season of a referee, checks each match for galleries and builds
   * one archive job per match that actually has photos.
   *
   * @param {string} slug Referee slug.
   * @param {function(string): void} report Progress callback.
   * @returns {Promise<{name: string, jobs: Array<Object>, scanned: number, failed: number}>}
   */
  async function collectReferee(slug, report) {
    const referee = await Fupa.loadReferee(slug);
    const name = referee.name
      || `${referee.firstName || ''} ${referee.lastName || ''}`.trim()
      || slug;

    report(`Suche Spiele von ${name} …`);
    const matches = await Fupa.loadRefereeMatches(slug, (season) => {
      report(`Suche Spiele von ${name} … Saison ${season}`);
    });

    if (!matches.length) {
      return { name, jobs: [], scanned: 0, failed: 0 };
    }

    const jobs = [];
    let checked = 0;
    let failed = 0;

    await runPool(matches, CONFIG.scanConcurrency, async (match) => {
      try {
        const stream = await Fupa.loadStream(match.slug);
        const stubs = Fupa.extractGalleries(stream);

        if (stubs.length) {
          const galleries = [];
          for (const stub of stubs) {
            galleries.push(await Fupa.loadGallery(stub.id));
          }
          const paths = [...new Set(galleries.flatMap((g) => Fupa.photoPaths(g)))];

          if (paths.length) {
            const detail = await Fupa.loadMatch(match.slug);
            const names = Fupa.teamNames(detail);
            const base = fixtureName(names);
            const day = match.kickoff.slice(0, 10);
            jobs.push({
              order: match.kickoff,
              folder: sanitize(day ? `${day} ${base}` : base),
              fileBase: base,
              paths,
              meta: photoMeta(detail, names),
            });
          }
        }
      } catch (error) {
        failed += 1;
      }

      checked += 1;
      const photos = jobs.reduce((total, job) => total + job.paths.length, 0);
      report(
        `${checked} von ${matches.length} Spielen geprüft — `
        + `${jobs.length} mit Fotos, ${formatCount(photos)} Fotos`,
      );
    });

    jobs.sort((a, b) => (a.order < b.order ? -1 : 1));
    return { name, jobs, scanned: matches.length, failed };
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
   * Fetches one image and returns it as a blob together with the checksum the
   * archive needs. Transient failures are repeated with a growing delay, and a
   * throttled host is given the time it asks for.
   *
   * @param {string} url Image URL on this origin.
   * @param {number} [attempts] Number of tries, defaults to IMAGE_ATTEMPTS.
   * @param {Object} [meta] Metadata to stamp into the photo.
   * @returns {Promise<{blob: Blob, crc: number, size: number}>} Image payload.
   */
  async function fetchImage(url, attempts, meta) {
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
        const bytes = meta ? Exif.apply(raw, meta) : raw;
        return { blob: new Blob([bytes]), crc: Zip.crc32(bytes), size: bytes.length };
      } catch (error) {
        lastError = error;
      }
    }

    throw lastError || new Error('unreachable');
  }

  /**
   * Hands a finished archive to the browser as a download.
   *
   * @param {Blob} blob Archive contents.
   * @param {string} fileName Name to suggest.
   */
  function saveBlob(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  /**
   * Fills the result panel from a finished collection.
   *
   * @param {string} title Heading text.
   * @param {string} meta Line below the heading.
   * @param {Array<Object>} jobs Archive jobs.
   * @param {string} zipName File name of the archive without extension.
   */
  function showResult(title, meta, jobs, zipName) {
    current = { zipName, jobs };
    resultTitle.textContent = title;
    resultMeta.textContent = meta;
    renderPreview(jobs.flatMap((job) => job.paths));
    result.hidden = false;
    setStatus('');
  }

  /**
   * Runs the search for a pasted link and fills the result panel.
   *
   * @param {Event} event Submit event of the search form.
   */
  async function onSearch(event) {
    event.preventDefault();
    resetResult();

    const parsed = Fupa.parseInput(input.value);
    if (!parsed) {
      setStatus('Das sieht nicht nach einem fupa.net-Link aus.', 'bad-input');
      return;
    }

    searchButton.disabled = true;
    setStatus('Suche Fotos …');

    try {
      if (parsed.kind === 'referee') {
        const { name, jobs, scanned, failed } = await collectReferee(
          parsed.slug,
          (message) => setStatus(message),
        );

        if (!scanned) {
          setStatus(`Für ${name} sind auf fupa.net keine Spiele eingetragen.`);
          return;
        }
        if (!jobs.length) {
          setStatus(`Zu den ${scanned} Spielen von ${name} gibt es auf fupa.net keine Fotos.`);
          return;
        }

        const photos = jobs.reduce((total, job) => total + job.paths.length, 0);
        const parts = [
          `${formatCount(photos)} Fotos aus ${jobs.length} Spielen`,
          `${scanned} Spiele geprüft`,
        ];
        if (failed) {
          parts.push(`${failed} nicht abrufbar`);
        }
        showResult(name, parts.join(' · '), jobs, sanitize(name));
        return;
      }

      const { names, job } = parsed.kind === 'gallery'
        ? await collectGallery(parsed.id)
        : await collectMatch(parsed.slug);

      if (!job) {
        setStatus(`Für ${names.home} – ${names.away} gibt es auf fupa.net keine Fotos.`);
        return;
      }

      showResult(
        `${names.home} – ${names.away}`,
        `${job.paths.length} Fotos`,
        [job],
        job.folder,
      );
    } catch (error) {
      const known = error instanceof Fupa.FupaError;
      setStatus(
        known ? error.message : 'Beim Laden ist ein Fehler aufgetreten.',
        known ? error.code : 'unknown',
      );
    } finally {
      searchButton.disabled = false;
    }
  }

  /**
   * Downloads every found photo and offers the resulting archive.
   */
  async function onDownload() {
    if (!current) {
      return;
    }

    const { zipName, jobs } = current;
    const targets = jobs.flatMap((job) => job.paths.map((path, index) => ({
      url: Fupa.imageUrl(path, CONFIG.imageVariant),
      name: `${job.folder}/${job.fileBase} - ${String(index + 1).padStart(3, '0')}`
        + `.${CONFIG.fileExtension}`,
      meta: job.meta || null,
    })));

    downloadButton.disabled = true;
    progress.hidden = false;
    progressBar.style.width = '0';
    progressLabel.textContent = `0 von ${formatCount(targets.length)} Fotos geladen`;

    const entries = new Array(targets.length);
    let finished = 0;
    let bytes = 0;

    const report = () => {
      const missing = finished - entries.filter(Boolean).length;
      progressBar.style.width = `${(finished / targets.length) * 100}%`;
      progressLabel.textContent = `${formatCount(finished)} von `
        + `${formatCount(targets.length)} Fotos geladen — ${formatSize(bytes)}`
        + (missing ? ` · ${formatCount(missing)} fehlgeschlagen` : '');
    };

    const load = async (target, index, attempts) => {
      const { blob, crc, size } = await fetchImage(target.url, attempts, target.meta);
      entries[index] = {
        name: target.name,
        data: blob,
        crc,
        size,
        modified: (target.meta && target.meta.date) || undefined,
      };
      bytes += size;
    };

    try {
      await runPool(targets, CONFIG.concurrency, async (target, index) => {
        try {
          await load(target, index);
        } catch (error) {
          entries[index] = undefined;
        }
        finished += 1;
        report();
      });

      const stragglers = targets
        .map((target, index) => ({ target, index }))
        .filter(({ index }) => !entries[index]);

      if (stragglers.length) {
        let retried = 0;
        progressLabel.textContent = `Wiederhole 0 von ${formatCount(stragglers.length)} Fotos …`;

        await runPool(stragglers, CONFIG.concurrency, async ({ target, index }) => {
          try {
            await load(target, index, STRAGGLER_ATTEMPTS);
          } catch (error) {
            entries[index] = undefined;
          }
          retried += 1;
          progressLabel.textContent = `Wiederhole ${formatCount(retried)} von `
            + `${formatCount(stragglers.length)} Fotos …`;
        });
      }

      const usable = entries.filter(Boolean);
      const missing = targets.length - usable.length;

      if (!usable.length) {
        setStatus('Es konnte kein einziges Foto geladen werden.', 'download-failed');
        progressLabel.textContent = '';
        return;
      }

      progressLabel.textContent = 'Packe ZIP …';
      const archive = await Zip.create(usable);
      saveBlob(archive, `${zipName}.zip`);
      progressLabel.textContent = `Fertig — ${formatCount(usable.length)} Fotos in `
        + `${jobs.length} ${jobs.length === 1 ? 'Ordner' : 'Ordnern'}, ${formatSize(archive.size)}`;

      if (missing) {
        setNotice(
          `${formatCount(missing)} von ${formatCount(targets.length)} Fotos waren nicht `
          + 'abrufbar und fehlen im Archiv. Die Nummerierung hat dort eine Lücke.',
        );
      }
    } catch (error) {
      const tooLarge = error && error.message === 'zip-too-large';
      setStatus(
        tooLarge
          ? 'Das Archiv ist zu groß für das ZIP-Format.'
          : 'Das Archiv konnte nicht gebaut werden.',
        tooLarge ? 'zip-too-large' : 'download-failed',
      );
      progressLabel.textContent = '';
    } finally {
      downloadButton.disabled = false;
    }
  }

  Fupa.onThrottle((seconds) => {
    setNotice(
      `fupa.net erlaubt gerade keine weiteren Anfragen. Warte ${seconds} Sekunden `
      + 'und mache dann automatisch weiter …',
    );
  });

  form.addEventListener('submit', onSearch);
  downloadButton.addEventListener('click', onDownload);
  input.addEventListener('input', resetResult);
})();
