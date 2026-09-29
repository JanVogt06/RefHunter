const Fupa = (() => {
  const GALLERY_STREAM_TYPE = 'galerie';
  const SEASON_FLOOR = 2005;
  const RATE_LIMIT_FALLBACK_MS = 5000;
  const RATE_LIMIT_CAP_MS = 60000;
  const EMPTY_SEASON_LIMIT = 3;
  const IMAGE_HOST = 'https://image.fupa.net/';

  let throttleReporter = null;

  /**
   * Registers a callback that is told how long a throttled request has to wait,
   * so the interface can say why it is standing still.
   *
   * @param {?function(number): void} callback Called with the delay in seconds.
   */
  function onThrottle(callback) {
    throttleReporter = callback;
  }

  class FupaError extends Error {
    /**
     * @param {string} message Message meant for display in the interface.
     * @param {string} code Machine readable reason, used to pick a hint.
     */
    constructor(message, code) {
      super(message);
      this.name = 'FupaError';
      this.code = code || 'unknown';
    }
  }

  /**
   * Determines which fupa.net resource a pasted string points at. Accepts full
   * match and photo URLs as well as a bare match slug.
   *
   * @param {string} input Text entered by the user.
   * @returns {{kind: string, slug: string}|{kind: string, id: string}|null}
   */
  function parseInput(input) {
    const cleaned = String(input || '').trim().split('#')[0].split('?')[0];
    if (!cleaned) {
      return null;
    }

    const matchUrl = cleaned.match(/fupa\.net\/match\/([a-z0-9-]+)\/?$/i);
    if (matchUrl) {
      return { kind: 'match', slug: matchUrl[1] };
    }

    const photosUrl = cleaned.match(/fupa\.net\/photos\/[a-z0-9-]*?(\d+)\/?$/i);
    if (photosUrl) {
      return { kind: 'gallery', id: photosUrl[1] };
    }

    const refereeUrl = cleaned.match(/fupa\.net\/referee\/([a-z0-9-]+)\/?$/i);
    if (refereeUrl) {
      return { kind: 'referee', slug: refereeUrl[1] };
    }

    if (/^[a-z0-9-]+$/i.test(cleaned) && /\d/.test(cleaned)) {
      return { kind: 'match', slug: cleaned };
    }

    return null;
  }

  /**
   * Reads how long to wait before repeating a throttled request.
   *
   * @param {Response} response Response carrying a Retry-After header.
   * @returns {number} Delay in milliseconds.
   */
  function retryDelay(response) {
    const seconds = Number(response.headers.get('Retry-After'));
    if (!Number.isFinite(seconds) || seconds <= 0) {
      return RATE_LIMIT_FALLBACK_MS;
    }
    return Math.min(seconds * 1000, RATE_LIMIT_CAP_MS);
  }

  /**
   * Fetches a fupa API path through the same-origin reverse proxy that serves
   * this page, waiting and repeating while fupa throttles the request.
   *
   * @param {string} path API path relative to the fupa API root.
   * @param {number} [retries] How often to wait out throttling, defaults to
   *   CONFIG.rateLimitRetries.
   * @returns {Promise<Object|Array>} Parsed JSON payload.
   */
  async function request(path, retries) {
    const budget = retries === undefined ? CONFIG.rateLimitRetries : retries;
    for (let attempt = 0; ; attempt += 1) {
      let response;
      try {
        response = await fetch(CONFIG.apiBase + path, {
          headers: { Accept: 'application/json' },
        });
      } catch (error) {
        throw new FupaError('Der API-Proxy ist nicht erreichbar.', 'proxy-unreachable');
      }

      if (response.status === 429) {
        if (attempt >= budget) {
          throw new FupaError(
            'fupa.net bremst die Anfragen gerade aus.',
            'rate-limited',
          );
        }
        const delay = retryDelay(response);
        if (throttleReporter) {
          throttleReporter(Math.round(delay / 1000));
        }
        await new Promise((resolve) => { setTimeout(resolve, delay); });
        continue;
      }

      if (response.status === 404) {
        throw new FupaError('Diese Seite gibt es auf fupa.net nicht.', 'not-found');
      }

      if (!response.ok) {
        throw new FupaError(
          `Die fupa-API hat mit Status ${response.status} geantwortet.`,
          'api-error',
        );
      }

      try {
        return await response.json();
      } catch (error) {
        throw new FupaError('Die Antwort war kein gültiges JSON.', 'bad-response');
      }
    }
  }

  /**
   * Loads the core data of a match, including the display names of both teams.
   *
   * @param {string} slug Match slug taken from the fupa.net URL.
   * @returns {Promise<Object>} Match payload.
   */
  function loadMatch(slug) {
    return request(`v1/matches/${encodeURIComponent(slug)}`);
  }

  /**
   * Loads the activity stream of a match, which is where photo galleries are
   * announced.
   *
   * @param {string} slug Match slug taken from the fupa.net URL.
   * @returns {Promise<Array>} Stream items.
   */
  function loadStream(slug) {
    return request(`v2/matches/${encodeURIComponent(slug)}/stream`);
  }

  /**
   * Loads a single gallery with its list of photos.
   *
   * @param {string|number} id Numeric gallery id.
   * @returns {Promise<Object>} Gallery payload.
   */
  function loadGallery(id) {
    return request(`v1/galleries/${encodeURIComponent(id)}`);
  }

  /**
   * Picks the gallery entries out of a match stream, ignoring goals, news and
   * every other item type.
   *
   * @param {Array} stream Stream items as returned by the API.
   * @returns {Array<Object>} Gallery stubs in stream order.
   */
  function extractGalleries(stream) {
    if (!Array.isArray(stream)) {
      return [];
    }
    return stream
      .filter((item) => item && item.type === GALLERY_STREAM_TYPE && item.entity)
      .map((item) => item.entity);
  }

  /**
   * Collects the image base paths of all photos in a gallery, skipping entries
   * that do not point at the fupa image host.
   *
   * @param {Object} gallery Gallery payload.
   * @returns {Array<string>} Image base paths ending in a slash.
   */
  function photoPaths(gallery) {
    const items = (gallery && gallery.items) || [];
    return items
      .map((item) => item && item.image && item.image.path)
      .filter((path) => typeof path === 'string' && path.startsWith(IMAGE_HOST));
  }

  /**
   * Turns an image base path into a URL for one size variant, routed through
   * the same-origin relay. The images are not fetched from fupa directly
   * because their CDN sometimes serves cached copies without the CORS header,
   * which no browser-side workaround can repair.
   *
   * @param {string} path Image base path from the API.
   * @param {string} variant Variant file name, for example 1920xauto.jpeg.
   * @returns {string} Relative image URL on this origin.
   */
  function imageUrl(path, variant) {
    return `${CONFIG.imageBase}${path.slice(IMAGE_HOST.length)}${variant}`;
  }

  /**
   * Builds the fupa season name for a season that starts in the given year.
   *
   * @param {number} startYear Year the season starts in.
   * @returns {string} Season name such as 2025-26.
   */
  function seasonName(startYear) {
    return `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`;
  }

  /**
   * Determines the start year of the season that is currently running. German
   * football seasons start in July.
   *
   * @param {Date} [today] Reference date.
   * @returns {number} Start year of the current season.
   */
  function currentSeasonStart(today) {
    const date = today || new Date();
    return date.getMonth() >= 6 ? date.getFullYear() : date.getFullYear() - 1;
  }

  /**
   * Loads the profile of a referee.
   *
   * @param {string} slug Referee slug taken from the fupa.net URL.
   * @param {number} [retries] How often to wait out throttling.
   * @returns {Promise<Object>} Referee payload.
   */
  function loadReferee(slug, retries) {
    return request(`v1/referees/${encodeURIComponent(slug)}`, retries);
  }

  /**
   * Loads the matches a referee officiated in one season, grouped by
   * competition.
   *
   * @param {string} slug Referee slug.
   * @param {string} season Season name such as 2025-26.
   * @returns {Promise<Array>} Competition groups.
   */
  function loadRefereeSeason(slug, season) {
    return request(
      `v1/referees/${encodeURIComponent(slug)}/seasons/${encodeURIComponent(season)}/matches`,
    );
  }

  /**
   * Flattens the competition groups of a season into a plain match list.
   *
   * @param {Array} groups Competition groups as returned by the API.
   * @returns {Array<{slug: string, kickoff: string}>} Matches.
   */
  function flattenSeason(groups) {
    if (!Array.isArray(groups)) {
      return [];
    }
    return groups
      .flatMap((group) => (group && Array.isArray(group.matches) ? group.matches : []))
      .filter((match) => match && match.slug)
      .map((match) => ({ slug: match.slug, kickoff: match.kickoff || '' }));
  }

  /**
   * Walks the seasons of a referee backwards from the one currently running and
   * collects every match, stopping once several seasons in a row come back
   * without data.
   *
   * @param {string} slug Referee slug.
   * @param {function(string, number): void} [onSeason] Called per season with
   *   its name and match count.
   * @returns {Promise<Array<{slug: string, kickoff: string, season: string}>>} Matches.
   */
  async function loadRefereeMatches(slug, onSeason) {
    const matches = [];
    const seen = new Set();
    let year = currentSeasonStart();
    let empty = 0;

    while (empty < EMPTY_SEASON_LIMIT && year >= SEASON_FLOOR) {
      const season = seasonName(year);
      let groups = null;
      try {
        groups = await loadRefereeSeason(slug, season);
      } catch (error) {
        if (error.code !== 'not-found') {
          throw error;
        }
      }

      const found = flattenSeason(groups);
      empty = found.length ? 0 : empty + 1;
      found.forEach((match) => {
        if (!seen.has(match.slug)) {
          seen.add(match.slug);
          matches.push({ ...match, season });
        }
      });

      if (onSeason) {
        onSeason(season, found.length);
      }
      year -= 1;
    }

    return matches;
  }

  /**
   * Splits a kickoff timestamp into the pieces the archive needs. The literal
   * wall clock is taken from the string so the result does not depend on the
   * time zone the browser happens to run in.
   *
   * @param {string} kickoff Timestamp such as 2025-11-15T14:00:00+01:00.
   * @returns {?{exif: string, offset: ?string, date: Date, day: string}} Parsed parts.
   */
  function parseKickoff(kickoff) {
    const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})([+-]\d{2}:\d{2})?/
      .exec(String(kickoff || ''));
    if (!parts) {
      return null;
    }

    const [, year, month, day, hour, minute, second, offset] = parts;
    return {
      exif: `${year}:${month}:${day} ${hour}:${minute}:${second}`,
      offset: offset || null,
      date: new Date(
        Number(year), Number(month) - 1, Number(day),
        Number(hour), Number(minute), Number(second),
      ),
      day: `${day}.${month}.${year}`,
    };
  }

  /**
   * Reads the venue of a match, keeping only the parts that are actually set.
   *
   * @param {Object} match Match payload.
   * @returns {?{name: string, city: string, gps: ?{lat: number, lon: number}}} Venue.
   */
  function venue(match) {
    const place = match && match.venue;
    if (!place) {
      return null;
    }

    const lat = Number(place.lat);
    const lon = Number(place.long);
    return {
      name: String(place.name || '').trim(),
      city: String(place.city || '').trim(),
      gps: Number.isFinite(lat) && Number.isFinite(lon) && (lat || lon) ? { lat, lon } : null,
    };
  }

  /**
   * Reads the home and away team names of a match, falling back to the names
   * nested inside a gallery payload.
   *
   * @param {Object} match Match or gallery match payload.
   * @returns {{home: string, away: string}} Team display names.
   */
  function teamNames(match) {
    const fallback = (team) => (team && team.name && team.name.full) || '';
    return {
      home: (match && match.homeTeamName) || fallback(match && match.homeTeam) || 'Heim',
      away: (match && match.awayTeamName) || fallback(match && match.awayTeam) || 'Gast',
    };
  }

  return {
    FupaError,
    onThrottle,
    parseInput,
    loadMatch,
    loadStream,
    loadReferee,
    loadRefereeMatches,
    seasonName,
    currentSeasonStart,
    loadGallery,
    extractGalleries,
    photoPaths,
    imageUrl,
    teamNames,
    parseKickoff,
    venue,
  };
})();
