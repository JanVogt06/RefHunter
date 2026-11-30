const Nav = (() => {
  const VIEWS = {
    download: { tab: 'tab-download', panel: 'view-download' },
    automatik: { tab: 'tab-auto', panel: 'view-auto' },
    nofv: { tab: 'tab-nofv', panel: 'view-nofv' },
  };
  const listeners = [];

  /**
   * Reads the view named in the address, falling back to the download view.
   *
   * @returns {string} Key of the active view.
   */
  function current() {
    const key = window.location.hash.replace('#', '');
    return VIEWS[key] ? key : 'download';
  }

  /**
   * Shows the view named in the address and hides the others.
   */
  function render() {
    const active = current();
    Object.entries(VIEWS).forEach(([key, view]) => {
      const selected = key === active;
      document.getElementById(view.tab).setAttribute('aria-selected', String(selected));
      document.getElementById(view.panel).hidden = !selected;
    });
    listeners.forEach((listener) => listener(active));
  }

  /**
   * Switches to a view.
   *
   * @param {string} key Key of the view.
   */
  function show(key) {
    if (current() === key && window.location.hash) {
      render();
      return;
    }
    window.location.hash = key;
  }

  /**
   * Registers a callback that is told whenever the active view changes.
   *
   * @param {function(string): void} listener Called with the key of the view.
   */
  function onChange(listener) {
    listeners.push(listener);
  }

  window.addEventListener('hashchange', render);
  document.addEventListener('DOMContentLoaded', render);

  return { current, show, onChange };
})();
