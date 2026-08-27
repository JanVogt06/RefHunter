(() => {
  const PREVIEW_VARIANT = '300x200.jpeg';
  const PREVIEW_LIMIT = 12;
  const RETRY_DELAY_MS = 400;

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
   * Writes a message into the status line.
   *
   * @param {string} message Text to show, may be empty to clear the line.
   * @param {string} [code] Error code that selects an additional hint.
   */
  function setStatus(message, code) {
    status.textContent = message || '';
    status.classList.toggle('is-error', Boolean(code));
    if (message && code && HINTS[code]) {
      const hint = document.createElement('span');
      hint.className = 'status-hint';
      hint.innerHTML = HINTS[code];
      status.appendChild(hint);
    }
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
    return { names, job: { folder: base, fileBase: base, paths } };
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
    return { names, job: { folder: base, fileBase: base, paths } };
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
   * Fetches one image and returns it as a blob together with the checksum the
   * archive needs, retrying once on failure.
   *
   * @param {string} url Absolute image URL.
   * @returns {Promise<{blob: Blob, crc: number, size: number}>} Image payload.
   */
  async function fetchImage(url) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const response = await fetch(url);
        if (!response.ok) {
          throw new Error(`Status ${response.status}`);
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        return { blob: new Blob([bytes]), crc: Zip.crc32(bytes), size: bytes.length };
      } catch (error) {
        if (attempt === 1) {
          throw error;
        }
        await new Promise((resolve) => { setTimeout(resolve, RETRY_DELAY_MS); });
      }
    }
    throw new Error('unreachable');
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
    })));

    downloadButton.disabled = true;
    progress.hidden = false;
    progressBar.style.width = '0';
    progressLabel.textContent = `0 von ${formatCount(targets.length)} Fotos geladen`;

    try {
      const entries = new Array(targets.length);
      let finished = 0;
      let bytes = 0;

      await runPool(targets, CONFIG.concurrency, async (target, index) => {
        const { blob, crc, size } = await fetchImage(target.url);
        entries[index] = { name: target.name, data: blob, crc, size };
        finished += 1;
        bytes += size;
        progressBar.style.width = `${(finished / targets.length) * 100}%`;
        progressLabel.textContent = `${formatCount(finished)} von `
          + `${formatCount(targets.length)} Fotos geladen — ${formatSize(bytes)}`;
      });

      progressLabel.textContent = 'Packe ZIP …';
      const archive = await Zip.create(entries);
      saveBlob(archive, `${zipName}.zip`);
      progressLabel.textContent = `Fertig — ${formatCount(entries.length)} Fotos in `
        + `${jobs.length} ${jobs.length === 1 ? 'Ordner' : 'Ordnern'}, ${formatSize(archive.size)}`;
    } catch (error) {
      const tooLarge = error && error.message === 'zip-too-large';
      setStatus(
        tooLarge
          ? 'Das Archiv ist zu groß für das ZIP-Format.'
          : 'Mindestens ein Foto konnte nicht geladen werden.',
        tooLarge ? 'zip-too-large' : 'download-failed',
      );
      progressLabel.textContent = '';
    } finally {
      downloadButton.disabled = false;
    }
  }

  form.addEventListener('submit', onSearch);
  downloadButton.addEventListener('click', onDownload);
  input.addEventListener('input', resetResult);
})();
