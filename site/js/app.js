(() => {
  const PREVIEW_VARIANT = '300x200.jpeg';
  const PREVIEW_LIMIT = 12;
  const STRAGGLER_ATTEMPTS = 2;

  const form = document.getElementById('search-form');
  const input = document.getElementById('link-input');
  const searchButton = document.getElementById('search-button');
  const status = document.getElementById('status');
  const result = document.getElementById('result');
  const resultTitle = document.getElementById('result-title');
  const resultMeta = document.getElementById('result-meta');
  const scheduleButton = document.getElementById('schedule-button');
  const preview = document.getElementById('preview');
  const matchList = document.getElementById('match-list');
  const matchListSummary = document.getElementById('match-list-summary');
  const matchListItems = document.getElementById('match-list-items');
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
      + 'Lade einzelne Spiele statt des ganzen Profils – oder lass die Automatik das '
      + 'Profil direkt in einen Ordner holen.',
  };

  let current = null;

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
    matchList.hidden = true;
    matchList.open = false;
    matchListItems.innerHTML = '';
    scheduleButton.hidden = true;
    progress.hidden = true;
    progressBar.style.width = '0';
    progressLabel.textContent = '';
    downloadButton.disabled = false;
  }

  /**
   * Renders up to a fixed number of thumbnails for the found photos, with a
   * closing tile that tells how many more there are.
   *
   * @param {Array<string>} paths Image base paths.
   */
  function renderPreview(paths) {
    preview.innerHTML = '';
    const shown = paths.length > PREVIEW_LIMIT ? PREVIEW_LIMIT - 1 : PREVIEW_LIMIT;
    paths.slice(0, shown).forEach((path, index) => {
      const image = document.createElement('img');
      image.src = Fupa.imageUrl(path, PREVIEW_VARIANT);
      image.alt = `Vorschau ${index + 1}`;
      image.loading = 'lazy';
      image.addEventListener('load', () => image.classList.add('is-loaded'));
      preview.appendChild(image);
    });
    if (paths.length > shown) {
      const more = document.createElement('div');
      more.className = 'preview-more';
      more.textContent = `+${Format.count(paths.length - shown)}`;
      preview.appendChild(more);
    }
  }

  /**
   * Lists the matches of a profile result with their date and photo count.
   *
   * @param {Array<Object>} jobs Jobs of the profile.
   */
  function renderMatches(jobs) {
    matchListItems.innerHTML = '';
    jobs.forEach((job) => {
      const item = document.createElement('li');
      const date = document.createElement('span');
      date.className = 'match-date';
      date.textContent = Format.day(job.kickoff);
      const title = document.createElement('span');
      title.className = 'match-title';
      title.textContent = job.title;
      const photos = document.createElement('span');
      photos.className = 'match-count';
      photos.textContent = Format.plural(job.paths.length, 'Foto', 'Fotos');
      item.append(date, title, photos);
      matchListItems.appendChild(item);
    });
    matchListSummary.textContent = `${Format.plural(jobs.length, 'Spiel', 'Spiele')} mit Fotos anzeigen`;
    matchList.hidden = false;
  }

  /**
   * Fills the chip row below the result heading.
   *
   * @param {Array<string>} chips Chip texts, the first one is highlighted.
   */
  function renderChips(chips) {
    resultMeta.innerHTML = '';
    chips.forEach((text, index) => {
      const chip = document.createElement('span');
      chip.className = index === 0 ? 'chip chip-accent' : 'chip';
      chip.textContent = text;
      resultMeta.appendChild(chip);
    });
  }

  /**
   * Fills the result panel from a finished collection.
   *
   * @param {string} title Heading text.
   * @param {Array<string>} chips Facts shown below the heading.
   * @param {Array<Object>} jobs Archive jobs.
   * @param {string} zipName File name of the archive without extension.
   */
  function showResult(title, chips, jobs, zipName) {
    current = { zipName, jobs };
    resultTitle.textContent = title;
    renderChips(chips);
    renderPreview(jobs.flatMap((job) => job.paths));
    result.hidden = false;
    setStatus('');
  }

  /**
   * Turns a progress event of a profile scan into a status line.
   *
   * @param {Object} event Progress event from Collect.referee.
   * @returns {string} Text to show.
   */
  function describeScan(event) {
    if (event.stage === 'profile') {
      return `Suche Spiele von ${event.name} …`;
    }
    if (event.stage === 'season') {
      return `Suche Spiele von ${event.name} … Saison ${event.season}`;
    }
    return `${event.checked} von ${event.total} Spielen geprüft — `
      + `${event.matches} mit Fotos, ${Format.plural(event.photos, 'Foto', 'Fotos')}`;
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
    searchButton.classList.add('is-busy');
    setStatus('Suche Fotos …');

    try {
      if (parsed.kind === 'referee') {
        const { name, jobs, scanned, failed } = await Collect.referee(parsed.slug, {
          onProgress: (progressEvent) => setStatus(describeScan(progressEvent)),
        });

        if (!scanned) {
          setStatus(`Für ${name} sind auf fupa.net keine Spiele eingetragen.`);
          return;
        }
        if (!jobs.length) {
          setStatus(`Zu den ${scanned} Spielen von ${name} gibt es auf fupa.net keine Fotos.`);
          return;
        }

        const photos = jobs.reduce((total, job) => total + job.paths.length, 0);
        const chips = [
          Format.plural(photos, 'Foto', 'Fotos'),
          `${Format.plural(jobs.length, 'Spiel', 'Spiele')} mit Fotos`,
          `${scanned} geprüft`,
        ];
        if (failed) {
          chips.push(`${failed} nicht abrufbar`);
        }
        showResult(name, chips, jobs, Collect.sanitize(name));
        renderMatches(jobs);
        scheduleButton.hidden = false;
        scheduleButton.dataset.link = `https://www.fupa.net/referee/${parsed.slug}`;
        return;
      }

      const { names, job } = parsed.kind === 'gallery'
        ? await Collect.gallery(parsed.id)
        : await Collect.match(parsed.slug);

      if (!job) {
        setStatus(`Für ${names.home} – ${names.away} gibt es auf fupa.net keine Fotos.`);
        return;
      }

      const chips = [Format.plural(job.paths.length, 'Foto', 'Fotos')];
      if (job.kickoff) {
        chips.push(Format.day(job.kickoff));
      }
      showResult(`${names.home} – ${names.away}`, chips, [job], job.folder);
    } catch (error) {
      const known = error instanceof Fupa.FupaError;
      setStatus(
        known ? error.message : 'Beim Laden ist ein Fehler aufgetreten.',
        known ? error.code : 'unknown',
      );
    } finally {
      searchButton.disabled = false;
      searchButton.classList.remove('is-busy');
    }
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
   * Downloads every found photo and offers the resulting archive.
   */
  async function onDownload() {
    if (!current) {
      return;
    }

    const { zipName, jobs } = current;
    const targets = jobs.flatMap((job) => job.paths.map((path, index) => ({
      url: Fupa.imageUrl(path, CONFIG.imageVariant),
      name: `${job.folder}/${Collect.photoName(job.fileBase, index + 1)}`,
      meta: job.meta || null,
    })));

    downloadButton.disabled = true;
    progress.hidden = false;
    progress.classList.remove('is-done');
    progressBar.style.width = '0';
    progressLabel.textContent = `0 von ${Format.count(targets.length)} Fotos geladen`;

    const entries = new Array(targets.length);
    let finished = 0;
    let bytes = 0;

    const report = () => {
      const missing = finished - entries.filter(Boolean).length;
      progressBar.style.width = `${(finished / targets.length) * 100}%`;
      progressLabel.textContent = `${Format.count(finished)} von `
        + `${Format.count(targets.length)} Fotos geladen — ${Format.size(bytes)}`
        + (missing ? ` · ${Format.count(missing)} fehlgeschlagen` : '');
    };

    const load = async (target, index, attempts) => {
      const data = await Collect.fetchPhoto(target.url, attempts, target.meta);
      entries[index] = {
        name: target.name,
        data: new Blob([data]),
        crc: Zip.crc32(data),
        size: data.length,
        modified: (target.meta && target.meta.date) || undefined,
      };
      bytes += data.length;
    };

    try {
      await Collect.runPool(targets, CONFIG.concurrency, async (target, index) => {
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
        progressLabel.textContent = `Wiederhole 0 von ${Format.count(stragglers.length)} Fotos …`;

        await Collect.runPool(stragglers, CONFIG.concurrency, async ({ target, index }) => {
          try {
            await load(target, index, STRAGGLER_ATTEMPTS);
          } catch (error) {
            entries[index] = undefined;
          }
          retried += 1;
          progressLabel.textContent = `Wiederhole ${Format.count(retried)} von `
            + `${Format.count(stragglers.length)} Fotos …`;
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
      progress.classList.add('is-done');
      progressLabel.textContent = `Fertig — ${Format.count(usable.length)} Fotos in `
        + `${jobs.length} ${jobs.length === 1 ? 'Ordner' : 'Ordnern'}, ${Format.size(archive.size)}`;

      if (missing) {
        setNotice(
          `${Format.count(missing)} von ${Format.count(targets.length)} Fotos waren nicht `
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

  /**
   * Hands the profile of the current result over to the schedule form.
   */
  function onSchedule() {
    document.dispatchEvent(new CustomEvent('refhunter:schedule', {
      detail: { link: scheduleButton.dataset.link },
    }));
  }

  Fupa.onThrottle((seconds) => {
    setNotice(
      `fupa.net erlaubt gerade keine weiteren Anfragen. Warte ${seconds} Sekunden `
      + 'und mache dann automatisch weiter …',
    );
  });

  form.addEventListener('submit', onSearch);
  downloadButton.addEventListener('click', onDownload);
  scheduleButton.addEventListener('click', onSchedule);
  input.addEventListener('input', () => {
    if (current) {
      resetResult();
    }
  });
})();
