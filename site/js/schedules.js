(() => {
  const API = '/api/';
  const POLL_IDLE_MS = 10000;
  const POLL_BUSY_MS = 1500;
  const CONFIRM_MS = 3500;

  const STATUS_LABELS = {
    ok: 'Aktuell',
    partial: 'Teilweise',
    error: 'Fehler',
    cancelled: 'Abgebrochen',
  };

  const list = document.getElementById('schedule-list');
  const empty = document.getElementById('schedule-empty');
  const alert = document.getElementById('auto-alert');
  const foot = document.getElementById('auto-foot');
  const pulse = document.getElementById('tab-auto-pulse');
  const addButton = document.getElementById('add-schedule');
  const form = document.getElementById('schedule-form');
  const formTitle = document.getElementById('schedule-form-title');
  const linkInput = document.getElementById('schedule-link');
  const timeInput = document.getElementById('schedule-time');
  const folderInput = document.getElementById('schedule-folder');
  const folderOptions = document.getElementById('folder-options');
  const enabledInput = document.getElementById('schedule-enabled');
  const targetSelect = document.getElementById('schedule-target');
  const pathHint = document.getElementById('schedule-path');
  const formError = document.getElementById('schedule-error');
  const cancelButton = document.getElementById('schedule-cancel');
  const saveButton = document.getElementById('schedule-save');

  const cards = new Map();
  let state = null;
  let editing = null;
  let timer = null;
  let reachable = null;

  class ApiError extends Error {}

  /**
   * Calls the PicHunter service.
   *
   * @param {string} path Path below /api/.
   * @param {{method: string, body: Object}} [options] Method and JSON body.
   * @returns {Promise<Object>} Parsed response.
   */
  async function api(path, options) {
    const { method = 'GET', body } = options || {};
    let response;
    try {
      response = await fetch(API + path, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (error) {
      throw new ApiError('offline');
    }

    let payload = null;
    try {
      payload = await response.json();
    } catch (error) {
      throw new ApiError('offline');
    }
    if (!response.ok) {
      throw new ApiError((payload && payload.error) || `Status ${response.status}`);
    }
    return payload;
  }

  /**
   * Creates an element with a class and optional text.
   *
   * @param {string} tag Tag name.
   * @param {string} [className] Class attribute.
   * @param {string} [text] Text content.
   * @returns {HTMLElement} The element.
   */
  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) {
      node.className = className;
    }
    if (text !== undefined) {
      node.textContent = text;
    }
    return node;
  }

  /**
   * Creates an icon that refers to the sprite in the page.
   *
   * @param {string} name Icon name without the i- prefix.
   * @returns {SVGElement} The icon.
   */
  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `#i-${name}`);
    svg.appendChild(use);
    return svg;
  }

  /**
   * Creates a button with an icon and a label.
   *
   * @param {string} className Class attribute.
   * @param {string} iconName Icon name.
   * @param {string} label Visible label, or the accessible name of an icon-only button.
   * @param {boolean} [iconOnly] Whether the label is hidden.
   * @returns {HTMLButtonElement} The button.
   */
  function button(className, iconName, label, iconOnly) {
    const node = element('button', className);
    node.type = 'button';
    node.appendChild(icon(iconName));
    if (iconOnly) {
      node.setAttribute('aria-label', label);
      node.title = label;
    } else {
      node.appendChild(element('span', '', label));
    }
    return node;
  }

  /**
   * Normalises a folder the way the service does, for the path preview.
   *
   * @param {string} folder Folder as entered.
   * @returns {string} Folder without empty or parent segments.
   */
  function cleanFolder(folder) {
    return String(folder || '')
      .split(/[/\\]+/)
      .map((segment) => segment.trim())
      .filter((segment) => segment && segment !== '.' && segment !== '..')
      .join('/');
  }

  /**
   * Joins the target and the folder of a schedule for display.
   *
   * @param {{target: string, folder: string}} schedule The schedule.
   * @returns {string} Absolute path inside the container.
   */
  function location(schedule) {
    return schedule.folder ? `${schedule.target}/${schedule.folder}` : schedule.target;
  }

  /**
   * Tells whether a target is currently mounted into the container.
   *
   * @param {string} target Target path.
   * @returns {boolean} Whether the service may write there.
   */
  function isMounted(target) {
    return Boolean(state && state.targets.some((entry) => entry.path === target));
  }

  /**
   * Shows or clears the alert above the schedule list.
   *
   * @param {string} [message] Text to show, empty to hide the alert.
   * @param {string} [hint] Additional line, may contain markup.
   */
  function setAlert(message, hint) {
    alert.hidden = !message;
    alert.innerHTML = '';
    if (!message) {
      return;
    }
    alert.appendChild(icon('alert'));
    const body = element('div');
    body.appendChild(element('strong', '', message));
    if (hint) {
      const line = element('span');
      line.innerHTML = hint;
      body.appendChild(line);
    }
    alert.appendChild(body);
  }

  /**
   * Summarises a finished run in one line.
   *
   * @param {Object} run History entry.
   * @returns {string} Text such as 12 neue Fotos · 360 in 9 Spielen.
   */
  function describeRun(run) {
    if (run.status === 'error') {
      return run.message || 'Unbekannter Fehler';
    }
    const parts = [];
    if (run.status === 'cancelled') {
      parts.push(`nach ${Format.plural(run.downloaded || 0, 'neuem Foto', 'neuen Fotos')}`);
    } else {
      parts.push(run.downloaded
        ? Format.plural(run.downloaded, 'neues Foto', 'neue Fotos')
        : 'nichts Neues');
      parts.push(`${Format.plural(run.photos || 0, 'Foto', 'Fotos')} in `
        + `${Format.plural(run.matches || 0, 'Spiel', 'Spielen')}`);
      if (run.failedPhotos) {
        parts.push(`${Format.count(run.failedPhotos)} Fotos folgen beim nächsten Lauf`);
      }
      if (run.failedMatches) {
        parts.push(`${Format.plural(run.failedMatches, 'Spiel', 'Spiele')} nicht abrufbar`);
      }
    }
    return parts.join(' · ');
  }

  /**
   * Turns the progress of a running sync into a label and a completed share.
   *
   * @param {Object} running Running sync as reported by the service.
   * @param {Date} now Current time of the service.
   * @returns {{label: string, share: ?number}} Label and share between 0 and 1,
   *   null while the size of the work is still unknown.
   */
  function describeProgress(running, now) {
    const event = running.progress || {};
    const throttled = running.throttledUntil && new Date(running.throttledUntil) > now;
    const suffix = throttled
      ? ` · fupa.net bremst, warte noch ${Format.duration(new Date(running.throttledUntil) - now)}`
      : '';

    if (event.stage === 'scan') {
      return {
        label: `${event.checked} von ${event.total} Spielen geprüft — `
          + `${event.matches} mit Fotos${suffix}`,
        share: event.total ? event.checked / event.total : null,
      };
    }
    if (event.stage === 'download') {
      if (!event.total) {
        return { label: 'Alles vorhanden, nichts zu laden', share: 1 };
      }
      return {
        label: `${Format.count(event.done)} von ${Format.count(event.total)} fehlenden `
          + `Fotos geladen — ${Format.size(event.bytes)}`
          + (event.failed ? ` · ${Format.count(event.failed)} fehlgeschlagen` : '') + suffix,
        share: event.done / event.total,
      };
    }
    if (event.stage === 'retry') {
      return {
        label: `Wiederhole ${Format.count(event.done)} von ${Format.count(event.total)} Fotos …`,
        share: event.total ? event.done / event.total : null,
      };
    }
    if (event.stage === 'season') {
      return { label: `Suche Spiele … Saison ${event.season}${suffix}`, share: null };
    }
    return { label: `Lade Profil …${suffix}`, share: null };
  }

  /**
   * Builds the card of one schedule. The card is rebuilt only when the stored
   * data changes; the progress of a run is updated in place.
   *
   * @param {Object} schedule Schedule as reported by the service.
   * @param {{running: boolean, queued: boolean}} activity Whether it runs or waits.
   * @param {Date} now Current time of the service.
   * @returns {HTMLElement} The card.
   */
  function buildCard(schedule, activity, now) {
    const card = element('article', 'card schedule');
    card.classList.toggle('is-disabled', !schedule.enabled);
    card.classList.toggle('is-running', activity.running);

    const head = element('div', 'schedule-head');
    const titleBlock = element('div', 'schedule-title');
    const title = element('h2', '', schedule.name);
    const profile = element('a', 'schedule-link');
    profile.href = schedule.link;
    profile.target = '_blank';
    profile.rel = 'noopener';
    profile.append('fupa-Profil', icon('external'));
    titleBlock.append(title, profile);

    const toggle = element('label', 'switch');
    toggle.title = schedule.enabled ? 'Zeitplan ist aktiv' : 'Zeitplan ist pausiert';
    const toggleInput = element('input');
    toggleInput.type = 'checkbox';
    toggleInput.checked = schedule.enabled;
    toggleInput.setAttribute('aria-label', 'Jede Nacht ausführen');
    toggleInput.addEventListener('change', () => update(schedule.id, { enabled: toggleInput.checked }));
    toggle.append(toggleInput, element('span', 'switch-track'));
    head.append(titleBlock, toggle);

    const facts = element('div', 'facts');
    const fact = (iconName, text, className) => {
      const node = element('span', `fact${className ? ` ${className}` : ''}`);
      node.append(icon(iconName), element('span', '', text));
      facts.appendChild(node);
    };
    fact('clock', `täglich ${schedule.time} Uhr`);
    fact('folder', location(schedule));
    if (!activity.mounted) {
      fact('alert', 'Ablageort nicht eingebunden', 'fact-warning');
    }
    if (activity.running) {
      fact('play', 'läuft gerade', 'fact-accent');
    } else if (activity.queued) {
      fact('calendar', 'wartet auf den laufenden Abgleich', 'fact-accent');
    } else if (schedule.enabled && schedule.nextRun) {
      fact('calendar', `nächster Lauf ${Format.when(schedule.nextRun, now)}`);
    } else {
      fact('calendar', 'pausiert');
    }

    card.append(head, facts);

    const progressBlock = element('div', 'schedule-progress');
    progressBlock.hidden = !activity.running;
    const bar = element('div', 'progress');
    bar.appendChild(element('div', 'progress-bar'));
    progressBlock.append(bar, element('p', 'progress-label'));
    card.appendChild(progressBlock);

    const last = schedule.history[0];
    if (last && !activity.running) {
      const line = element('p', 'schedule-last');
      line.append(
        element('span', `badge badge-${last.status}`, STATUS_LABELS[last.status] || last.status),
        element('span', 'schedule-last-when', Format.when(last.finishedAt, now)),
        element('span', '', describeRun(last)),
      );
      card.appendChild(line);
    }

    const actions = element('div', 'schedule-actions');
    if (activity.running) {
      const stop = button('button button-ghost button-danger', 'stop', 'Abbrechen');
      stop.addEventListener('click', () => post('cancel'));
      actions.appendChild(stop);
    } else {
      const run = button('button button-ghost', 'play', activity.queued ? 'Wartet …' : 'Jetzt holen');
      run.disabled = activity.queued;
      run.addEventListener('click', () => post(`schedules/${schedule.id}/run`));
      actions.appendChild(run);
    }

    const edit = button('button button-icon', 'edit', 'Bearbeiten', true);
    edit.addEventListener('click', () => openForm(schedule));
    const remove = button('button button-icon', 'trash', 'Löschen', true);
    remove.addEventListener('click', () => confirmRemove(remove, schedule));
    actions.append(edit, remove);

    if (schedule.history.length) {
      const history = element('details', 'history');
      const summary = element('summary', '', 'Verlauf');
      const items = element('ol');
      schedule.history.forEach((run) => {
        const item = element('li');
        const took = new Date(run.finishedAt) - new Date(run.startedAt);
        item.append(
          element('span', `badge badge-${run.status}`, STATUS_LABELS[run.status] || run.status),
          element('span', 'history-when', `${Format.when(run.startedAt, now)} · `
            + `${run.trigger === 'manual' ? 'von Hand' : 'Zeitplan'} · ${Format.duration(took)}`),
          element('span', 'history-what', describeRun(run)),
        );
        items.appendChild(item);
      });
      history.append(summary, items);
      history.open = cards.has(schedule.id) && cards.get(schedule.id).historyOpen;
      history.addEventListener('toggle', () => {
        const entry = cards.get(schedule.id);
        if (entry) {
          entry.historyOpen = history.open;
        }
      });
      card.append(actions, history);
    } else {
      card.appendChild(actions);
    }

    return card;
  }

  /**
   * Asks for a second click before deleting a schedule.
   *
   * @param {HTMLButtonElement} trigger The delete button.
   * @param {Object} schedule The schedule.
   */
  function confirmRemove(trigger, schedule) {
    if (trigger.classList.contains('is-confirming')) {
      remove(schedule.id);
      return;
    }
    trigger.classList.add('is-confirming');
    trigger.appendChild(element('span', '', 'Wirklich löschen?'));
    setTimeout(() => {
      trigger.classList.remove('is-confirming');
      const label = trigger.querySelector('span');
      if (label) {
        label.remove();
      }
    }, CONFIRM_MS);
  }

  /**
   * Updates the progress bar of the running card without rebuilding it.
   *
   * @param {HTMLElement} card Card of the running schedule.
   * @param {Object} running Running sync.
   * @param {Date} now Current time of the service.
   */
  function paintProgress(card, running, now) {
    const { label, share } = describeProgress(running, now);
    const bar = card.querySelector('.progress');
    bar.classList.toggle('is-indeterminate', share === null);
    card.querySelector('.progress-bar').style.width = share === null ? '' : `${share * 100}%`;
    card.querySelector('.progress-label').textContent = label;
  }

  /**
   * Renders the schedule list from the latest state.
   */
  function render() {
    const now = new Date(state.now);
    const runningId = state.running && state.running.id;
    const queued = new Set(state.queue.map((item) => item.id));
    const seen = new Set();

    state.schedules.forEach((schedule, index) => {
      seen.add(schedule.id);
      const activity = {
        running: schedule.id === runningId,
        queued: queued.has(schedule.id),
        mounted: isMounted(schedule.target),
      };
      const signature = JSON.stringify([
        schedule, activity, Format.when(schedule.nextRun || 0, now),
        schedule.history[0] && Format.when(schedule.history[0].finishedAt, now),
      ]);

      let entry = cards.get(schedule.id);
      if (!entry || entry.signature !== signature) {
        const card = buildCard(schedule, activity, now);
        if (entry) {
          entry.node.replaceWith(card);
          entry.node = card;
          entry.signature = signature;
        } else {
          entry = { node: card, signature, historyOpen: false };
          cards.set(schedule.id, entry);
        }
      }
      if (list.children[index] !== entry.node) {
        list.insertBefore(entry.node, list.children[index] || null);
      }
      if (activity.running) {
        paintProgress(entry.node, state.running, now);
      }
    });

    cards.forEach((entry, id) => {
      if (!seen.has(id)) {
        entry.node.remove();
        cards.delete(id);
      }
    });

    empty.hidden = state.schedules.length > 0 || !form.hidden;
    pulse.hidden = !state.running;
    const paths = state.targets.map((entry) => entry.path);
    foot.textContent = `${paths.length === 1 ? 'Ablageort' : 'Ablageorte'} `
      + `${paths.length ? paths.join(', ') : 'keine'} · Zeitzone ${state.timeZone}`;

    const locked = state.targets.filter((entry) => !entry.writable).map((entry) => entry.path);
    const user = state.user ? ` (Benutzer ${state.user.uid}:${state.user.gid})` : '';
    if (!paths.length) {
      setAlert(
        'Es ist kein Fotoordner in den Container eingebunden.',
        'Trage in der <code>docker-compose.yml</code> unter <code>volumes</code> mindestens '
        + 'einen Ordner ein, etwa <code>/volume1/Bilder/Fupa:/photos</code>, und starte '
        + 'den Container neu.',
      );
    } else if (locked.length) {
      setAlert(
        `PicHunter darf nicht in ${locked.join(', ')} schreiben${user}.`,
        '<code>PUID</code> und <code>PGID</code> in der <code>docker-compose.yml</code> '
        + 'müssen zu einem Benutzer passen, der in diesem Ordner schreiben darf.',
      );
    } else {
      setAlert('');
    }
  }

  /**
   * Fetches the state of the service and schedules the next poll.
   */
  async function refresh() {
    clearTimeout(timer);
    try {
      state = await api('state');
      reachable = true;
      render();
    } catch (error) {
      reachable = false;
      pulse.hidden = true;
      setAlert(
        'Der Automatik-Dienst ist nicht erreichbar.',
        'Die Automatik läuft im Container neben der Seite. Läuft das aktuelle Image? '
        + 'Aktualisiere mit <code>docker compose pull &amp;&amp; docker compose up -d</code>.',
      );
      empty.hidden = true;
    }

    const visible = Nav.current() === 'automatik' && document.visibilityState === 'visible';
    const busy = state && (state.running || state.queue.length);
    timer = setTimeout(refresh, visible && busy ? POLL_BUSY_MS : POLL_IDLE_MS);
  }

  /**
   * Sends an action to the service and refreshes the view.
   *
   * @param {string} path Path below /api/.
   */
  async function post(path) {
    try {
      await api(path, { method: 'POST' });
    } catch (error) {
      setAlert(error.message === 'offline' ? 'Der Automatik-Dienst ist nicht erreichbar.' : error.message);
    }
    refresh();
  }

  /**
   * Changes fields of a schedule.
   *
   * @param {string} id Schedule id.
   * @param {Object} changes Fields to change.
   */
  async function update(id, changes) {
    try {
      await api(`schedules/${id}`, { method: 'PUT', body: changes });
    } catch (error) {
      setAlert(error.message);
    }
    refresh();
  }

  /**
   * Deletes a schedule. The photos in its folder stay where they are.
   *
   * @param {string} id Schedule id.
   */
  async function remove(id) {
    try {
      await api(`schedules/${id}`, { method: 'DELETE' });
    } catch (error) {
      setAlert(error.message);
    }
    if (editing && editing.id === id) {
      closeForm();
    }
    refresh();
  }

  /**
   * Fills the target choice with the mounted folders. A target that is no
   * longer mounted stays selectable while editing, marked as such, so the form
   * shows what is stored.
   *
   * @param {string} [selected] Target to preselect.
   */
  function fillTargets(selected) {
    targetSelect.innerHTML = '';
    const entries = state ? [...state.targets] : [];
    if (selected && !entries.some((entry) => entry.path === selected)) {
      entries.push({ path: selected, missing: true });
    }
    entries.forEach((entry) => {
      const option = element('option', '', entry.path
        + (entry.missing ? ' (nicht eingebunden)' : '')
        + (entry.writable === false ? ' (keine Schreibrechte)' : ''));
      option.value = entry.path;
      targetSelect.appendChild(option);
    });
    if (selected) {
      targetSelect.value = selected;
    }
  }

  /**
   * Shows where the photos of the schedule in the form will end up.
   */
  function showPath() {
    pathHint.innerHTML = '';
    if (!targetSelect.value) {
      return;
    }
    const folder = cleanFolder(folderInput.value);
    const where = element('code', '', `${location({ target: targetSelect.value, folder })}/`
      + '2024-08-17 Heim vs Gast/');
    pathHint.append('Fotos landen z. B. in ', where);
  }

  /**
   * Fills the folder suggestions with the folders below the chosen target.
   */
  async function loadFolders() {
    try {
      const { folders } = await api(`folders?target=${encodeURIComponent(targetSelect.value)}`);
      folderOptions.innerHTML = '';
      folders.forEach((name) => {
        const option = element('option');
        option.value = name;
        folderOptions.appendChild(option);
      });
    } catch (error) {
      folderOptions.innerHTML = '';
    }
  }

  /**
   * Opens the form, either empty or filled with a schedule to edit.
   *
   * @param {?Object} schedule Schedule to edit, null for a new one.
   * @param {string} [link] Profile link to prefill a new schedule with.
   */
  function openForm(schedule, link) {
    editing = schedule || null;
    formTitle.textContent = editing ? `${editing.name} bearbeiten` : 'Neuer Zeitplan';
    linkInput.value = editing ? editing.link : (link || '');
    timeInput.value = editing ? editing.time : '03:00';
    folderInput.value = editing ? editing.folder : '';
    fillTargets(editing ? editing.target : '');
    showPath();
    enabledInput.checked = editing ? editing.enabled : true;
    formError.textContent = '';
    form.hidden = false;
    empty.hidden = true;
    addButton.hidden = true;
    loadFolders();
    form.scrollIntoView({ behavior: 'smooth', block: 'center' });
    (linkInput.value ? timeInput : linkInput).focus({ preventScroll: true });
  }

  /**
   * Closes the form without saving.
   */
  function closeForm() {
    editing = null;
    form.hidden = true;
    addButton.hidden = false;
    if (state) {
      empty.hidden = state.schedules.length > 0;
    }
  }

  /**
   * Saves the form as a new or an edited schedule.
   *
   * @param {Event} event Submit event of the form.
   */
  async function onSubmit(event) {
    event.preventDefault();
    formError.textContent = '';

    const parsed = Fupa.parseInput(linkInput.value);
    if (!parsed || parsed.kind !== 'referee') {
      formError.textContent = 'Bitte den Link zu einem Schiedsrichterprofil einfügen, '
        + 'etwa https://www.fupa.net/referee/…';
      linkInput.focus();
      return;
    }
    if (!timeInput.value) {
      formError.textContent = 'Bitte eine Uhrzeit wählen.';
      timeInput.focus();
      return;
    }

    if (!targetSelect.value) {
      formError.textContent = 'Es ist kein Ablageort eingebunden. Trage erst einen Ordner '
        + 'in der docker-compose.yml ein.';
      return;
    }

    const body = {
      link: linkInput.value,
      time: timeInput.value.slice(0, 5),
      target: targetSelect.value,
      folder: folderInput.value,
      enabled: enabledInput.checked,
    };

    saveButton.disabled = true;
    saveButton.classList.add('is-busy');
    try {
      if (editing) {
        await api(`schedules/${editing.id}`, { method: 'PUT', body });
      } else {
        await api('schedules', { method: 'POST', body });
      }
      closeForm();
      refresh();
    } catch (error) {
      formError.textContent = error.message === 'offline'
        ? 'Der Automatik-Dienst ist nicht erreichbar.'
        : error.message;
    } finally {
      saveButton.disabled = false;
      saveButton.classList.remove('is-busy');
    }
  }

  addButton.addEventListener('click', () => openForm(null));
  targetSelect.addEventListener('change', () => {
    showPath();
    loadFolders();
  });
  folderInput.addEventListener('input', showPath);
  cancelButton.addEventListener('click', closeForm);
  form.addEventListener('submit', onSubmit);

  document.addEventListener('pichunter:schedule', (event) => {
    Nav.show('automatik');
    openForm(null, event.detail && event.detail.link);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      refresh();
    }
  });

  Nav.onChange((view) => {
    if (view === 'automatik' && reachable !== null) {
      refresh();
    }
  });

  refresh();
})();
