const crypto = require('node:crypto');

const PORTAL = 'https://nofv.filmwerte.de/de/sports-videos/';
const SEASON_PATTERN = /^Saison\s+(\d{4})\s*\/\s*(\d{4})$/i;
const DATE_PART = /^\d{1,2}\.\s*(\d{1,2}|xx)\.\s*\d{4}$/i;
const NO_SEASON = 'Ohne Saison';
const NO_CATEGORY = 'Ohne Kategorie';

/**
 * Turns any text into a safe file or folder name.
 *
 * @param {string} value Raw text.
 * @returns {string} Name without characters file systems refuse.
 */
function sanitize(value) {
  return String(value || '')
    .replace(/\s*:\s+/g, ' - ')
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/[\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .trim();
}

/**
 * Finds the season of a clip among its portal categories.
 *
 * @param {Object} clip Clip record.
 * @returns {?string} Season such as 2026/2027.
 */
function season(clip) {
  for (const category of clip.categories || []) {
    const match = SEASON_PATTERN.exec(String(category.name || '').trim());
    if (match) {
      return `${match[1]}/${match[2]}`;
    }
  }
  return null;
}

/**
 * Lists the game situations of a clip as paths of main and sub category.
 *
 * @param {Object} clip Clip record.
 * @returns {Array<Array<string>>} One entry per situation, never empty.
 */
function situations(clip) {
  const paths = [];
  (clip.gameSituations || []).forEach((group) => {
    const main = sanitize(group.name);
    if (!main) {
      return;
    }
    const subs = (group.gameSituations || []).map((sub) => sanitize(sub.name)).filter(Boolean);
    if (subs.length) {
      subs.forEach((sub) => paths.push([main, sub]));
    } else {
      paths.push([main]);
    }
  });
  const unique = new Map(paths.map((entry) => [entry.join('/'), entry]));
  return unique.size ? [...unique.values()] : [[NO_CATEGORY]];
}

/**
 * Lists the referees of a clip.
 *
 * @param {Object} clip Clip record.
 * @returns {Array<string>} Full names.
 */
function referees(clip) {
  const names = (clip.participants || [])
    .filter((entry) => entry.kind === 'Referee' && entry.person)
    .map((entry) => [entry.person.firstName, entry.person.lastName].filter(Boolean).join(' ').trim())
    .filter(Boolean);
  return [...new Set(names)];
}

/**
 * Takes the calendar day of a clip from its date.
 *
 * @param {Object} clip Clip record.
 * @returns {?string} Day as YYYY-MM-DD.
 */
function day(clip) {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(clip.date || ''));
  return match ? match[1] : null;
}

/**
 * Shortens the portal title, which repeats the date, to competition and
 * matchday, for example RL, 17. Spieltag, 22.11.2026 to RL 17. Spieltag.
 *
 * @param {string} title Portal title.
 * @returns {string} Short title.
 */
function shortTitle(title) {
  return String(title || '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part && !DATE_PART.test(part))
    .join(' ');
}

/**
 * Builds the file name of a clip without extension and without the number
 * that keeps several scenes of the same match apart.
 *
 * @param {Object} clip Clip record.
 * @returns {string} Base name such as 2026-11-22 RL 17. Spieltag - Heim - Gast.
 */
function baseName(clip) {
  const parts = [day(clip), shortTitle(clip.title)].filter(Boolean).join(' ');
  const name = [parts, clip.teaser && String(clip.teaser).trim()].filter(Boolean).join(' - ');
  return sanitize(name) || sanitize(clip.uriId) || clip.id;
}

/**
 * Lists the folders a clip belongs in, relative to the library root: one per
 * game situation, below the season.
 *
 * @param {Object} clip Clip record.
 * @returns {Array<string>} Relative folders.
 */
function folders(clip) {
  const seasonName = season(clip);
  const top = seasonName ? `Saison ${seasonName.replace('/', '-')}` : NO_SEASON;
  return situations(clip).map((entry) => [top, ...entry].join('/'));
}

/**
 * Formats a day for people.
 *
 * @param {?string} value Day as YYYY-MM-DD.
 * @returns {string} Day as DD.MM.YYYY.
 */
function germanDay(value) {
  if (!value) {
    return '';
  }
  const [year, month, date] = value.split('-');
  return `${date}.${month}.${year}`;
}

/**
 * Collects what is written into the video file and next to it.
 *
 * @param {Object} clip Clip record.
 * @returns {Object} Title, teaser, day, season, referees, categories, runtime,
 *   explanation and link.
 */
function describe(clip) {
  return {
    title: String(clip.title || '').trim(),
    teaser: String(clip.teaser || '').trim(),
    day: day(clip),
    season: season(clip),
    referees: referees(clip),
    categories: situations(clip).map((entry) => entry.join(' › ')),
    runtime: Number(clip.runtime) || null,
    solution: String(clip.synopsis || '').replace(/\r\n/g, '\n').trim(),
    link: `${PORTAL}${clip.uriId}`,
  };
}

/**
 * Writes the text file that sits next to each video.
 *
 * @param {Object} info Result of describe.
 * @returns {string} Contents of the text file.
 */
function textFile(info) {
  const rows = [
    ['Datum', germanDay(info.day)],
    ['Saison', info.season || ''],
    ['Schiedsrichter', info.referees.join(', ')],
    [info.categories.length > 1 ? 'Kategorien' : 'Kategorie', info.categories.join('; ')],
    ['Dauer', info.runtime ? `${info.runtime} Sek.` : ''],
    ['Portal', info.link],
  ].filter(([, value]) => value);
  const width = Math.max(...rows.map(([label]) => label.length)) + 2;
  const lines = [
    info.title,
    info.teaser,
    '',
    ...rows.map(([label, value]) => `${`${label}:`.padEnd(width)}${value}`),
    '',
    'Musterlösung',
    '============',
    info.solution || '(im Portal ohne Text)',
    '',
  ];
  return lines.filter((line, index) => index > 1 || line).join('\n');
}

/**
 * Lists the metadata tags embedded into the MP4 file.
 *
 * @param {Object} info Result of describe.
 * @returns {Array<[string, string]>} Tag name and value pairs for ffmpeg.
 */
function tags(info) {
  const title = [shortTitle(info.title), info.teaser].filter(Boolean).join(' - ');
  const comment = [
    info.categories.join('; '),
    info.referees.length ? `Schiedsrichter: ${info.referees.join(', ')}` : '',
    '',
    info.solution,
  ].join('\n').trim();
  return [
    ['title', title || info.title],
    ['artist', info.referees.join(', ')],
    ['album', info.season ? `Saison ${info.season}` : ''],
    ['genre', info.categories.join('; ')],
    ['date', info.day || ''],
    ['description', info.solution],
    ['synopsis', info.solution],
    ['comment', comment],
  ].filter(([, value]) => value);
}

/**
 * Fingerprints the embedded tags, so a changed explanation is noticed.
 *
 * @param {Array<[string, string]>} list Result of tags.
 * @returns {string} Short hash.
 */
function fingerprint(list) {
  return crypto.createHash('sha1').update(JSON.stringify(list)).digest('hex').slice(0, 16);
}

module.exports = {
  sanitize,
  season,
  situations,
  referees,
  baseName,
  folders,
  describe,
  textFile,
  tags,
  fingerprint,
  shortTitle,
};
