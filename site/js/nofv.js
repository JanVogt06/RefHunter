(() => {
  const CONFIRM_MS = 3500;
  const STATUS_LABELS = {
    ok: 'Aktuell',
    partial: 'Teilweise',
    error: 'Fehler',
    cancelled: 'Abgebrochen',
  };

  const { api, element, icon, button } = Ui;
  const alertBox = document.getElementById('nofv-alert');
  const slot = document.getElementById('nofv-slot');
  const foot = document.getElementById('nofv-foot');
  const pulse = document.getElementById('tab-nofv-pulse');
  const form = document.getElementById('nofv-form');
  const formTitle = document.getElementById('nofv-form-title');
  const usernameInput = document.getElementById('nofv-username');
  const passwordInput = document.getElementById('nofv-password');
  const passwordNote = document.getElementById('nofv-password-note');
  const formError = document.getElementById('nofv-form-error');
  const cancelButton = document.getElementById('nofv-cancel');
  const saveButton = document.getElementById('nofv-save');

  let state = null;
  let editing = false;
  let card = null;
  let signature = null;
  let historyOpen = false;

  /**
   * Asks the Automatik tab to fetch the state again, which it then shares.
   */
  function refresh() {
    document.dispatchEvent(new CustomEvent('refhunter:refresh'));
  }

  /**
   * Shows or clears the alert of the tab.
   *
   * @param {string} [message] Text to show, empty to hide the alert.
   * @param {string} [hint] Additional line, may contain markup.
   */
  function setAlert(message, hint) {
    Ui.setAlert(alertBox, message, hint);
  }

  /**
   * Summarises a finished run in one line.
   *
   * @param {Object} run History entry.
   * @returns {string} Text such as 3 neue Clips · 399 Clips im Portal.
   */
  function describeRun(run) {
    if (run.status === 'error') {
      return run.message || 'Unbekannter Fehler';
    }
    if (run.status === 'cancelled') {
      return `nach ${Format.plural(run.downloaded || 0, 'neuem Clip', 'neuen Clips')}`;
    }
    const parts = [
      run.downloaded ? Format.plural(run.downloaded, 'neuer Clip', 'neue Clips') : 'nichts Neues',
      `${Format.plural(run.clips || 0, 'Clip', 'Clips')} im Portal`,
    ];
    if (run.moved) {
      parts.push(`${Format.count(run.moved)} umsortiert`);
    }
    if (run.upgraded) {
      parts.push(`${Format.count(run.upgraded)} in höherer Auflösung neu geladen`);
    }
    if (run.retagged) {
      parts.push(`${Format.plural(run.retagged, 'Musterlösung', 'Musterlösungen')} aktualisiert`);
    }
    if (run.failedClips) {
      parts.push(`${Format.count(run.failedClips)} folgen beim nächsten Lauf`);
    }
    return parts.join(' · ');
  }

  /**
   * Turns the progress of a running sync into a label and a completed share.
   *
   * @param {Object} running Running sync as reported by the service.
   * @param {Date} now Current time of the service.
   * @returns {{label: string, share: ?number}} Label and share between 0 and 1,
   *   null while the size of the work is unknown.
   */
  function describeProgress(running, now) {
    const event = running.progress || {};
    const throttled = running.throttledUntil && new Date(running.throttledUntil) > now;
    const suffix = throttled
      ? ` · das Portal bremst, warte noch ${Format.duration(new Date(running.throttledUntil) - now)}`
      : '';

    if (event.stage === 'list') {
      return {
        label: event.total
          ? `Lese die Clipliste … ${Format.count(event.done)} von ${Format.count(event.total)}${suffix}`
          : `Lese die Clipliste …${suffix}`,
        share: event.total ? event.done / event.total : null,
      };
    }
    if (event.stage === 'details') {
      return {
        label: `${Format.count(event.done)} von ${Format.count(event.total)} Clips geprüft${suffix}`,
        share: event.total ? event.done / event.total : null,
      };
    }
    if (event.stage === 'download') {
      if (!event.total) {
        return { label: 'Alle Clips vorhanden, nichts zu laden', share: 1 };
      }
      return {
        label: `${Format.count(event.done)} von ${Format.count(event.total)} fehlenden Clips `
          + `geladen — ${Format.size(event.bytes)}`
          + (event.failed ? ` · ${Format.count(event.failed)} fehlgeschlagen` : '') + suffix,
        share: event.done / event.total,
      };
    }
    return { label: `Melde beim Portal an …${suffix}`, share: null };
  }

  /**
   * Sends a change to the service and shows a failure in the alert.
   *
   * @param {string} path Path below /api/.
   * @param {string} method HTTP method.
   * @param {Object} [body] JSON body.
   */
  async function call(path, method, body) {
    try {
      await api(path, { method, body });
    } catch (error) {
      setAlert(error.message === 'offline' ? 'Der RefHunter-Dienst ist nicht erreichbar.' : error.message);
    }
    refresh();
  }

  /**
   * Asks for a second click before removing the stored account.
   *
   * @param {HTMLButtonElement} trigger The remove button.
   */
  function confirmRemove(trigger) {
    if (trigger.classList.contains('is-confirming')) {
      call('nofv/account', 'DELETE');
      return;
    }
    trigger.classList.add('is-confirming');
    trigger.appendChild(element('span', '', 'Zugang wirklich entfernen?'));
    setTimeout(() => {
      trigger.classList.remove('is-confirming');
      const label = trigger.querySelector('span');
      if (label) {
        label.remove();
      }
    }, CONFIRM_MS);
  }

  /**
   * Builds the card of the portal sync.
   *
   * @param {Object} nofv Portal state as reported by the service.
   * @param {{running: boolean, queued: boolean}} activity Whether it runs or waits.
   * @param {Date} now Current time of the service.
   * @returns {HTMLElement} The card.
   */
  function buildCard(nofv, activity, now) {
    const { schedule, account } = nofv;
    const node = element('article', 'card schedule');
    node.classList.toggle('is-disabled', !schedule.enabled);
    node.classList.toggle('is-running', activity.running);

    const head = element('div', 'schedule-head');
    const titleBlock = element('div', 'schedule-title');
    const portal = element('a', 'schedule-link');
    portal.href = 'https://nofv.filmwerte.de/';
    portal.target = '_blank';
    portal.rel = 'noopener';
    portal.append('nofv.filmwerte.de', icon('external'));
    titleBlock.append(element('h2', '', 'Alle Clips des Portals'), portal);

    const toggle = element('label', 'switch');
    toggle.title = schedule.enabled ? 'Abgleich ist aktiv' : 'Abgleich ist pausiert';
    const toggleInput = element('input');
    toggleInput.type = 'checkbox';
    toggleInput.checked = schedule.enabled;
    toggleInput.setAttribute('aria-label', 'Jede Nacht ausführen');
    toggleInput.addEventListener('change', () => call('nofv/schedule', 'PUT', { enabled: toggleInput.checked }));
    toggle.append(toggleInput, element('span', 'switch-track'));
    head.append(titleBlock, toggle);

    const facts = element('div', 'facts');
    const fact = (iconName, content, className) => {
      const item = element('span', `fact${className ? ` ${className}` : ''}`);
      item.append(icon(iconName), typeof content === 'string' ? element('span', '', content) : content);
      facts.appendChild(item);
    };
    fact('user', account.username);
    const time = element('input', 'fact-time');
    time.type = 'time';
    time.value = schedule.time;
    time.required = true;
    time.setAttribute('aria-label', 'Uhrzeit des täglichen Abgleichs');
    time.addEventListener('change', () => {
      if (time.value) {
        call('nofv/schedule', 'PUT', { time: time.value.slice(0, 5) });
      }
    });
    const timeLabel = element('span');
    timeLabel.append('täglich ', time, ' Uhr');
    fact('clock', timeLabel);
    fact('folder', nofv.root);
    if (nofv.problem) {
      fact('alert', 'Ordner nicht nutzbar', 'fact-warning');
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
    node.append(head, facts);

    const progressBlock = element('div', 'schedule-progress');
    progressBlock.hidden = !activity.running;
    const bar = element('div', 'progress');
    bar.appendChild(element('div', 'progress-bar'));
    progressBlock.append(bar, element('p', 'progress-label'));
    node.appendChild(progressBlock);

    const last = schedule.history[0];
    if (last && !activity.running) {
      const line = element('p', 'schedule-last');
      line.append(
        element('span', `badge badge-${last.status}`, STATUS_LABELS[last.status] || last.status),
        element('span', 'schedule-last-when', Format.when(last.finishedAt, now)),
        element('span', '', describeRun(last)),
      );
      node.appendChild(line);
    }

    const actions = element('div', 'schedule-actions');
    if (activity.running) {
      const stop = button('button button-ghost button-danger', 'stop', 'Abbrechen');
      stop.addEventListener('click', () => call('cancel', 'POST'));
      actions.appendChild(stop);
    } else {
      const run = button('button button-ghost', 'play', activity.queued ? 'Wartet …' : 'Jetzt holen');
      run.disabled = activity.queued || Boolean(nofv.problem);
      run.addEventListener('click', () => call('nofv/run', 'POST'));
      actions.appendChild(run);
    }
    const edit = button('button button-icon', 'edit', 'Zugangsdaten ändern', true);
    edit.addEventListener('click', () => openForm());
    const remove = button('button button-icon', 'trash', 'Zugang entfernen', true);
    remove.addEventListener('click', () => confirmRemove(remove));
    actions.append(edit, remove);
    node.appendChild(actions);

    if (schedule.history.length) {
      const history = element('details', 'history');
      const items = element('ol');
      schedule.history.forEach((entry) => {
        const item = element('li');
        const took = new Date(entry.finishedAt) - new Date(entry.startedAt);
        item.append(
          element('span', `badge badge-${entry.status}`, STATUS_LABELS[entry.status] || entry.status),
          element('span', 'history-when', `${Format.when(entry.startedAt, now)} · `
            + `${entry.trigger === 'manual' ? 'von Hand' : 'Zeitplan'} · ${Format.duration(took)}`),
          element('span', 'history-what', describeRun(entry)),
        );
        items.appendChild(item);
      });
      history.append(element('summary', '', 'Verlauf'), items);
      history.open = historyOpen;
      history.addEventListener('toggle', () => {
        historyOpen = history.open;
      });
      node.appendChild(history);
    }
    return node;
  }

  /**
   * Updates the progress bar of the card without rebuilding it.
   *
   * @param {Object} running Running sync.
   * @param {Date} now Current time of the service.
   */
  function paintProgress(running, now) {
    const { label, share } = describeProgress(running, now);
    const bar = card.querySelector('.progress');
    bar.classList.toggle('is-indeterminate', share === null);
    card.querySelector('.progress-bar').style.width = share === null ? '' : `${share * 100}%`;
    card.querySelector('.progress-label').textContent = label;
  }

  /**
   * Renders the tab from the latest state.
   */
  function render() {
    if (!state) {
      pulse.hidden = true;
      setAlert(
        'Der RefHunter-Dienst ist nicht erreichbar.',
        'Der Abgleich läuft im Container neben der Seite. Läuft das aktuelle Image? '
        + 'Aktualisiere mit <code>docker compose pull &amp;&amp; docker compose up -d</code>.',
      );
      return;
    }
    const { nofv } = state;
    if (!nofv) {
      setAlert('Dieser RefHunter-Dienst kennt das NOFV-Portal noch nicht.',
        'Aktualisiere das Image mit <code>docker compose pull &amp;&amp; docker compose up -d</code>.');
      return;
    }
    const now = new Date(state.now);
    const running = Boolean(state.running && state.running.id === 'nofv');
    const queued = state.queue.some((item) => item.id === 'nofv');
    pulse.hidden = !running;

    if (nofv.problem) {
      setAlert(nofv.problem);
    } else {
      setAlert('');
    }

    if (!nofv.account || editing) {
      if (card) {
        card.remove();
        card = null;
        signature = null;
      }
      if (!nofv.account && form.hidden) {
        openForm();
      }
    } else {
      const activity = { running, queued };
      const next = JSON.stringify([
        nofv, activity, Format.when(nofv.schedule.nextRun || 0, now),
        nofv.schedule.history[0] && Format.when(nofv.schedule.history[0].finishedAt, now),
      ]);
      const focused = card && card.contains(document.activeElement)
        && document.activeElement.type === 'time';
      if (!card || (signature !== next && !focused)) {
        const fresh = buildCard(nofv, activity, now);
        if (card) {
          card.replaceWith(fresh);
        } else {
          slot.appendChild(fresh);
        }
        card = fresh;
        signature = next;
      }
      if (running) {
        paintProgress(state.running, now);
      }
    }

    foot.textContent = `Ablage ${nofv.root} · Zeitzone ${state.timeZone}`;
  }

  /**
   * Opens the account form, prefilled with the stored e-mail address.
   */
  function openForm() {
    const account = state && state.nofv && state.nofv.account;
    editing = Boolean(account);
    formTitle.textContent = account ? 'Zugangsdaten ändern' : 'Zugang zum NOFV-Portal';
    usernameInput.value = account ? account.username : usernameInput.value;
    passwordInput.value = '';
    passwordInput.placeholder = account ? 'leer = unverändert' : '';
    passwordNote.textContent = account ? 'nur bei Änderung' : '';
    cancelButton.hidden = !account;
    formError.textContent = '';
    form.hidden = false;
    if (card) {
      card.remove();
      card = null;
      signature = null;
    }
    if (Nav.current() === 'nofv') {
      (usernameInput.value ? passwordInput : usernameInput).focus({ preventScroll: true });
    }
  }

  /**
   * Closes the account form.
   */
  function closeForm() {
    editing = false;
    form.hidden = true;
    render();
  }

  /**
   * Checks the entered account with the portal and stores it.
   *
   * @param {Event} event Submit event of the form.
   */
  async function onSubmit(event) {
    event.preventDefault();
    formError.textContent = '';
    const hasAccount = Boolean(state && state.nofv && state.nofv.account);
    if (!usernameInput.value.trim()) {
      formError.textContent = 'Bitte die E-Mail-Adresse angeben.';
      usernameInput.focus();
      return;
    }
    if (!passwordInput.value && !hasAccount) {
      formError.textContent = 'Bitte das Passwort angeben.';
      passwordInput.focus();
      return;
    }

    saveButton.disabled = true;
    saveButton.classList.add('is-busy');
    try {
      state.nofv = await api('nofv/account', {
        method: 'PUT',
        body: { username: usernameInput.value.trim(), password: passwordInput.value },
      });
      passwordInput.value = '';
      editing = false;
      form.hidden = true;
      render();
      refresh();
    } catch (error) {
      formError.textContent = error.message === 'offline'
        ? 'Der RefHunter-Dienst ist nicht erreichbar.'
        : error.message;
    } finally {
      saveButton.disabled = false;
      saveButton.classList.remove('is-busy');
    }
  }

  form.addEventListener('submit', onSubmit);
  cancelButton.addEventListener('click', closeForm);

  document.addEventListener('refhunter:state', (event) => {
    state = event.detail;
    render();
  });
})();
