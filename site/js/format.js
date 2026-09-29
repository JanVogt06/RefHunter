const Format = (() => {
  const WEEKDAYS = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];
  const DAY_MS = 24 * 60 * 60 * 1000;

  /**
   * Formats a count with German thousands separators.
   *
   * @param {number} value Count to format.
   * @returns {string} Localised number.
   */
  function count(value) {
    return Number(value || 0).toLocaleString('de-DE');
  }

  /**
   * Formats a byte count as a human readable size.
   *
   * @param {number} bytes Size in bytes.
   * @returns {string} Localised size with unit.
   */
  function size(bytes) {
    const megabytes = (bytes || 0) / (1024 * 1024);
    if (megabytes >= 1024) {
      return `${(megabytes / 1024).toFixed(1).replace('.', ',')} GB`;
    }
    return `${megabytes.toFixed(1).replace('.', ',')} MB`;
  }

  /**
   * Picks the singular or plural form of a noun.
   *
   * @param {number} value Count the noun refers to.
   * @param {string} one Singular form.
   * @param {string} many Plural form.
   * @returns {string} Count followed by the matching form.
   */
  function plural(value, one, many) {
    return `${count(value)} ${value === 1 ? one : many}`;
  }

  /**
   * Formats the time of day of a moment.
   *
   * @param {Date} date Moment to format.
   * @returns {string} Time such as 03:00.
   */
  function clock(date) {
    return date.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
  }

  /**
   * Describes a moment relative to today, falling back to the weekday and date
   * when it is further away than a day.
   *
   * @param {string|Date} value Moment to describe.
   * @param {Date} [now] Reference moment.
   * @returns {string} Text such as heute 03:00 or Mo, 28.09. 03:00.
   */
  function when(value, now) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      return '';
    }
    const reference = now || new Date();
    const startOf = (moment) => new Date(
      moment.getFullYear(), moment.getMonth(), moment.getDate(),
    ).getTime();
    const days = Math.round((startOf(date) - startOf(reference)) / DAY_MS);
    const names = { '-1': 'gestern', 0: 'heute', 1: 'morgen' };
    if (names[days] !== undefined) {
      return `${names[days]} ${clock(date)}`;
    }
    const day = `${String(date.getDate()).padStart(2, '0')}.${String(date.getMonth() + 1).padStart(2, '0')}.`;
    return `${WEEKDAYS[date.getDay()]}, ${day} ${clock(date)}`;
  }

  /**
   * Formats a duration compactly.
   *
   * @param {number} ms Duration in milliseconds.
   * @returns {string} Text such as 42 s or 3 min.
   */
  function duration(ms) {
    const seconds = Math.max(0, Math.round(ms / 1000));
    if (seconds < 60) {
      return `${seconds} s`;
    }
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) {
      return `${minutes} min`;
    }
    return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  }

  /**
   * Formats a kickoff timestamp as a German date.
   *
   * @param {string} kickoff Timestamp such as 2025-11-15T14:00:00+01:00.
   * @returns {string} Date such as 15.11.2025, empty when unknown.
   */
  function day(kickoff) {
    const parts = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(kickoff || ''));
    return parts ? `${parts[3]}.${parts[2]}.${parts[1]}` : '';
  }

  return { count, size, plural, clock, when, duration, day };
})();
