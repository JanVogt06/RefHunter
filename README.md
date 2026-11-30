# RefHunter 📸🎬

A self-hosted archive for football referees. It does two things:

- **fupa.net photos** — downloads all photos of a match, a gallery or a whole
  referee profile as a single ZIP archive, and keeps folders on the server up to
  date every night.
- **NOFV referee portal** — every night it fetches all training clips from
  [nofv.filmwerte.de](https://nofv.filmwerte.de/) and files them by season and
  game situation, each with its model solution, referee and category next to the
  video and embedded in it.

Self-hosted: one container, no third-party services, no build step.

RefHunter was called PicHunter before it learned about the NOFV portal; see
[Updating from PicHunter](#updating-from-pichunter).

## Quick start

### On a server, without a checkout

You do not need the source to run RefHunter — one file is enough. Create
`docker-compose.yml` in an empty directory:

```yaml
services:
  refhunter:
    image: ghcr.io/janvogt06/refhunter:latest
    container_name: refhunter
    restart: unless-stopped
    ports:
      - "${REFHUNTER_PORT:-8002}:80"
    environment:
      TZ: ${TZ:-Europe/Berlin}
      PUID: ${PUID:-0}
      PGID: ${PGID:-0}
    volumes:
      - ${REFHUNTER_PHOTOS_DIR:-./photos}:/photos
      - ${REFHUNTER_NOFV_DIR:-./NOFV-Portal}:/nofv
      - ${REFHUNTER_CONFIG_DIR:-./config}:/config
    healthcheck:
      test: ["CMD", "wget", "-q", "-O", "-", "http://127.0.0.1/api/health"]
      interval: 30s
      timeout: 5s
      retries: 3
```

Then:

```bash
docker compose pull && docker compose up -d
```

Pin a version instead of `latest` if you would rather decide yourself when to
update. Note that the `docker-compose.yml` in this repository additionally
carries `build: .` for local development; on a machine without the source that
key is useless and `--build` would fail, so leave it out there.

Compose is not required at all — a plain container works too, with no file
anywhere:

```bash
docker run -d --name refhunter --restart unless-stopped \
  -p 8002:80 -e TZ=Europe/Berlin \
  -v "$PWD/photos:/photos" -v "$PWD/NOFV-Portal:/nofv" -v "$PWD/config:/config" \
  ghcr.io/janvogt06/refhunter:latest
```

The volumes only matter for the nightly runs; the manual ZIP download works
without them.

### From a checkout

```bash
docker compose up -d --build
```

Then open http://localhost:8002. On other machines in the same network use the
host's address, for example `http://192.168.1.20:8002`.

The port can be changed without touching the Compose file:

```bash
REFHUNTER_PORT=9000 docker compose up -d
```

To keep the site reachable only from the host itself, change the port mapping in
`docker-compose.yml` to `"127.0.0.1:${REFHUNTER_PORT:-8002}:80"`.

### Settings

Everything is set through environment variables, either inline or in a `.env`
file next to `docker-compose.yml`:

| Variable | Default | Meaning |
| --- | --- | --- |
| `REFHUNTER_PORT` | `8002` | Port on the host |
| `REFHUNTER_PHOTOS_DIR` | `./photos` | Host folder mounted as `/photos` for the nightly schedules |
| `REFHUNTER_NOFV_DIR` | `./NOFV-Portal` | Host folder mounted as `/nofv` for the NOFV clips |
| `REFHUNTER_CONFIG_DIR` | `./config` | Host folder holding the schedules and the NOFV account |
| `TZ` | `Europe/Berlin` | Time zone the schedule times refer to |
| `PUID`, `PGID` | `0` | User and group the photos and clips are written as |

For example, on a NAS:

```bash
REFHUNTER_PHOTOS_DIR=/volume1/Fotos/fupa PUID=1000 PGID=10 docker compose up -d
```

With the defaults the photos belong to root. Set `PUID` and `PGID` to your own
user (`id -u`, `id -g`) so you can move or delete them without `sudo`; that
user needs write access to every photo folder. If the host folder does not exist
yet, Docker creates it owned by root, so create it yourself first. The NOFV
folder is the exception: an empty one is handed over to `PUID`/`PGID` at start.

### Several photo folders

A schedule can write into any folder mounted into the container, so completely
different places on the host work side by side. Mount as many as you like, under
any path except `/config` and `/nofv`:

```yaml
    volumes:
      - /volume1/Bilder/Jan/Schiedsrichter/Fupa:/photos-jan
      - /volume1/Bilder/Maik/Schiedsrichter/Fupa:/photos-maik
      - ./NOFV-Portal:/nofv
      - ./config:/config
```

The service reads the container's mount table and offers exactly these folders
as **Ablageort** in the schedule form. Nothing outside of them is written: a
folder that is not mounted is refused, both when saving a schedule and when it
runs, because anything written there would live inside the container and vanish
with the next update.

### Updating from PicHunter

Nothing on disk has to move. In your `docker-compose.yml`:

1. change the image to `ghcr.io/janvogt06/refhunter:latest` (the old
   `pichunter` image receives no updates),
2. add the NOFV folder under `volumes`, for example `./NOFV-Portal:/nofv`,
3. rename `PICHUNTER_*` variables in a `.env` file to `REFHUNTER_*`; inside the
   container the old names are still understood.

Schedules in `/config` are picked up unchanged, and so are the `.pichunter.json`
files in existing photo folders: the next run reads them and writes
`.refhunter.json` instead.

### Network

Nothing in this project opens a port on the internet. As long as your router
does not forward one, the instance is reachable inside your network only.

## What it does

Paste one of these:

| Link | Result |
| --- | --- |
| `fupa.net/match/<slug>` | the photos of that match |
| `fupa.net/photos/<slug>` | the photos of that gallery |
| `fupa.net/referee/<slug>` | the photos of every match that referee officiated |

### A single match

```
VfB Oberweimar vs SV SCHOTT Jena II.zip
└── VfB Oberweimar vs SV SCHOTT Jena II/
    ├── VfB Oberweimar vs SV SCHOTT Jena II - 001.jpg
    ├── VfB Oberweimar vs SV SCHOTT Jena II - 002.jpg
    └── …
```

Matches without photos are reported as such instead of producing an empty
archive. If a match carries several galleries, all photos land in the same
folder with continuous numbering.

### A referee profile

RefHunter walks every season the referee appears in, checks each match for
galleries and packs one folder per match that actually has photos. Matches
without photos get no folder. The folder name is prefixed with the kickoff date
so the archive sorts chronologically and repeated fixtures cannot collide, while
the file names stay short:

```
Jan Vogt.zip
├── 2023-08-19 FC Thüringen Jena vs SV Rositz/
│   ├── FC Thüringen Jena vs SV Rositz - 001.jpg
│   └── …
├── 2025-11-15 SV Blau-Weiß 90 Neustadt-Orla vs FSV 1996 Preußen Bad Langensalza/
└── 2026-07-11 VfB Oberweimar vs SV SCHOTT Jena II/
```

The season list is not part of the API, so the seasons are walked backwards from
the one currently running until three in a row come back without matches.

Be aware of the scale. The match list does not say whether photos exist — that
only shows in each match's stream — so a profile with 220 matches costs 220
stream requests, which takes about ten seconds at the configured concurrency.
Downloading everything can easily reach a gigabyte. Image data is held as blobs
rather than byte arrays so the browser can spill it to disk instead of the
JavaScript heap, but the ZIP format itself caps out at 4 GB and 65,535 files;
beyond that the download is refused with a clear message rather than producing a
broken archive.

Photos are downloaded at `1920xauto` — 1920 pixels wide with the original
aspect ratio preserved. That is the largest variant fupa.net offers; the
photographers' original files are not publicly available.

### Metadata

fupa's resizer strips the photos down to orientation, resolution and colour
space — there is no capture time left in them, so a photo library falls back to
whenever you happened to download the file. RefHunter therefore writes the match
data into every photo before archiving it:

| Field | Value |
| --- | --- |
| `DateTimeOriginal`, `DateTimeDigitized`, `DateTime` | kickoff, local wall clock |
| `OffsetTime*` | the kickoff's UTC offset, `+01:00` or `+02:00` |
| `ImageDescription` | fixture, date, venue and city |
| GPS latitude and longitude | the venue's coordinates |
| ZIP entry timestamp | kickoff, so the extracted files carry it too |

Every photo of a match gets the same kickoff timestamp. The existing
`Orientation` tag is carried over, so portrait photos stay upright, and the ICC
profile is left untouched.

The venue is not always filled in — in a sample of 40 matches, 29 had one, and
whenever a venue exists its coordinates do too. Photos of a match without a
venue simply get no GPS tags.

## Nightly schedules

The **Automatik** tab manages the schedules. Each one names a referee profile, a
time of day, one of the mounted photo folders and optionally a subfolder in it.
Without a subfolder the match folders land directly in the mounted folder. A
profile found on the **Download** tab can be handed over with **Jede Nacht
holen**.

At the set time the container itself does the work — no browser needs to be
open. It walks every season and every match of the profile, exactly as the
manual download does, and writes the photos in the same layout:

```
/volume1/Bilder/Jan/Schiedsrichter/Fupa/      mounted as /photos-jan
└── Saison 2026/                              optional subfolder
    ├── .refhunter.json
    ├── 2023-08-19 FC Thüringen Jena vs SV Rositz/
    │   ├── FC Thüringen Jena vs SV Rositz - 001.jpg
    │   └── …
    └── 2026-07-11 VfB Oberweimar vs SV SCHOTT Jena II/
```

Every run checks **all** matches again, not just recent ones, because fupa adds
galleries to old matches as well. Only photos whose file is missing are
downloaded, so a night without new photos costs the scan and nothing else.

`.refhunter.json` remembers which fupa photo lives in which file. That keeps the
numbering stable: a photo added to a match you already have gets the next free
number instead of shifting the existing files, and the folder name of a match is
kept even if fupa later renames a team. Delete a photo and it comes back on the
next run; to stop that, pause or delete the schedule. Changing the target folder
of a schedule starts a fresh copy there.

A folder extracted from an earlier ZIP can be used as a starting point: put the
match folders into the target folder and the first run adopts the files already
there instead of downloading them again.

Runs are queued and handled one after another, so several profiles at the same
time never hit fupa in parallel. When fupa throttles, a nightly run waits and
retries far more patiently than the page does. Photos that still fail are simply
picked up by the next run; the card of the schedule shows the outcome of the last
runs. **Jetzt holen** starts a run immediately, and a run in progress can be
cancelled without leaving half-written files behind. A run missed because the
container was down is not caught up; the next one happens the following night.

## NOFV referee portal

The **NOFV-Portal** tab signs in to [nofv.filmwerte.de](https://nofv.filmwerte.de/),
the training portal of the Nordostdeutscher Fußballverband, and mirrors every
clip there into the folder mounted as `/nofv`, sorted by season and game
situation:

```
NOFV-Portal/                                     mounted as /nofv
├── .refhunter-nofv.json
└── Saison 2026-2027/
    ├── Persönliche Strafen/
    │   └── Verwarnung/
    │       ├── 2026-11-22 RL 17. Spieltag - BFC Dynamo - Hallescher FC.mp4
    │       └── 2026-11-22 RL 17. Spieltag - BFC Dynamo - Hallescher FC.txt
    └── Zweikämpfe/
        └── Zweikampf - Foulspiel/
            ├── 2026-11-21 RL 17. Spieltag - SV Tasmania Berlin - Hertha BSC II (2).mp4
            └── 2026-11-21 RL 17. Spieltag - SV Tasmania Berlin - Hertha BSC II (2).txt
```

The `.txt` next to each video holds the model solution as written in the portal,
together with date, season, referee, category, length and the link to the clip:

```
RL, 17. Spieltag, 22.11.2026
BFC Dynamo - Hallescher FC

Datum:          22.11.2026
Saison:         2026/2027
Schiedsrichter: Sirko Müke
Kategorie:      Persönliche Strafen › Verwarnung
Dauer:          22 Sek.
Portal:         https://nofv.filmwerte.de/de/sports-videos/rl-17-spieltag-22112026-6

Musterlösung
============
Die 10/BFC versucht mit einem Tackling an der Seitenlinie …
```

The same information is embedded into the MP4, so it shows up in players and
media servers such as VLC, Plex or Infuse:

| Tag | Value |
| --- | --- |
| `title` | matchday and fixture |
| `artist` | referee |
| `album` | season |
| `genre` | game situation |
| `date` | day of the match |
| `description`, `synopsis` | model solution |
| `comment` | game situation, referee and model solution |

Files carry the day of the match as their modification time.

Several scenes of the same match are numbered in the order the portal published
them. A clip filed under several game situations appears in every matching
folder as a hard link, so it takes its space only once; on file systems without
hard links it is copied. Clips without a game situation land in
`Ohne Kategorie`, clips without a season in `Ohne Saison`.

### Account

The portal requires a login. Enter e-mail address and password in the tab; the
service signs in once to check them and stores them only when the portal accepts
them. They live in `nofv.json` in the config folder, readable by the service
user only, and are sent nowhere but to the portal. The password is never shown
again in the interface; to change only the e-mail address or the time, leave the
password field empty. The password has to be stored rather than a token because
the portal's tokens expire and a nightly run has to be able to sign in again on
its own. Removing the access in the tab deletes it from the file; the clips stay.

### Nightly run

The portal sync is one more entry in the queue of the schedules, so it never
runs at the same time as a fupa profile. It starts at 04:00 by default; the time
and the switch to pause it are on its card, and **Jetzt holen** starts it
immediately.

Every run lists all clips and loads the full record of each, because the portal
may file a clip under another situation or revise its solution later. A video is
only downloaded when it is missing. When the category changes, the clip is moved
and empty folders are removed; when the solution changes, the text file is
rewritten and the tags in the video are updated locally without downloading it
again. Delete a video and it comes back on the next run.

### Nothing downloaded is lost

The folder is an archive, not a mirror. Clips the portal takes down, seasons the
account loses access to and records that fail to load are left exactly as they
are; a failed sign-in aborts the run before anything is touched. A file is only
ever replaced by a complete successor — a new version of its tags or a higher
resolution — and the only places that are cleared are those of a moved clip,
after it is in its new place. A category that only changes in upper or lower
case keeps its folder, because on macOS and most NAS shares the old and new
names are the same folder. Files RefHunter did not write are never touched.

### Quality

The portal streams the clips as HLS and DASH at up to 1280×720 and reports them
as standard definition; there is no larger version to get. `ffmpeg`, part of the
image, picks the highest resolution on offer and copies the streams into an MP4
without re-encoding, so the file is bit for bit what the portal plays, and a
clip takes a few seconds. Should the portal start reporting a clip in high or
ultra high definition, the next run downloads it again and replaces the smaller
file once the new one is complete. A season of the portal amounts to a few
gigabytes. `.refhunter-nofv.json` remembers the name, the places and the
resolution of every clip so the numbering stays stable.

## How it works

The container runs nginx, which does three things:

- serves the static page from `site/`
- reverse-proxies `/fupa/…` to `https://api.fupa.net/…`
- forwards `/api/…` to a small Node.js service inside the same container

The service holds the schedules and runs them, the NOFV sync included; the NOFV
portal is reached by the service only, never through the page. It has no dependencies beyond
Node itself and does not duplicate the page logic: it loads the page's own
`fupa.js`, `exif.js` and `collect.js` into its global scope the same way the
browser does, so a nightly photo carries exactly the same metadata as one from a
ZIP. It talks to fupa directly, since a server is not subject to CORS. It listens
on `127.0.0.1` only; nginx is the one door in.

That second part is what makes the whole thing work. Browsers only let
JavaScript read a cross-origin response if the other origin allows it via
`Access-Control-Allow-Origin`, and `api.fupa.net` allows exactly one origin:
`https://www.fupa.net`. Routing the API through the same nginx that serves the
page means the browser never makes a cross-origin request in the first place —
no CORS involved, nothing to configure.

The photos take the same route, for a less obvious reason. `image.fupa.net`
does send `Access-Control-Allow-Origin: *` — but it sits behind CloudFront, and
some cached copies come back **without** that header: HTTP 200, the bytes
arrive, and the browser discards them. Which copy you get depends on request
properties a page cannot control (`Accept-Encoding` is a forbidden header name
in the Fetch spec), a cache-busting query string is ignored by the CDN, and
`mode: 'no-cors'` yields an unreadable opaque response. Retrying is useless
because every attempt lands on the same cached copy. Observed on roughly 1.5% of
photos in a large download, reproducibly, across two machines and both Chrome
and Safari.

Routing the images through nginx as well removes the problem at the root: a
server has no CORS check, so a missing header simply does not matter. The cost
is that the photo bytes pass through the container; nginx streams them with
`proxy_buffering off` instead of holding them.

nginx needs a DNS server to resolve `api.fupa.net`, and which one is correct
depends on how the container is started: Docker's built-in resolver at
`127.0.0.11` exists only on user-defined networks, which Compose creates but a
plain `docker run` does not. The address is therefore not hardcoded — the image
reads it from the container's own `/etc/resolv.conf` at startup, so the proxy
works on either kind of network.

The proxy accepts only the paths the app actually needs and nothing else, so it
cannot be repurposed as a general fupa.net relay:

- `/fupa/v1/matches/<slug>`
- `/fupa/v2/matches/<slug>/stream`
- `/fupa/v1/galleries/<id>`
- `/fupa/v1/referees/<slug>`
- `/fupa/v1/referees/<slug>/seasons/<season>/matches`
- `/img/gallery/<id>/<variant>` to `image.fupa.net`

## Releases

Pushing a tag that starts with `v` builds a multi-architecture image
(`linux/amd64` and `linux/arm64`), pushes it to
`ghcr.io/janvogt06/refhunter` as `<version>`, `<major>.<minor>` and `latest`,
and creates a GitHub release with generated notes.

## Development

The site and the service are baked into the image, so rebuild after editing
anything under `site/` or `server/`:

```bash
docker compose up -d --build
```

Opening `site/index.html` via `file://` shows the page but every search fails —
there is no proxy behind `/fupa/` then.

The service also runs on its own, which is handy for trying the sync without a
container:

```bash
REFHUNTER_TARGETS=./photos REFHUNTER_CONFIG=./config REFHUNTER_NOFV=./NOFV-Portal \
  node server/index.js
```

`REFHUNTER_TARGETS` takes a comma separated list of folders and replaces the
mount detection, which only works on Linux. The NOFV sync needs `ffmpeg` on the
`PATH`.

## Layout

| Path | Purpose |
| --- | --- |
| `site/index.html` | Page markup |
| `site/css/styles.css` | Styling, light and dark |
| `site/js/config.js` | API and image routes, image variant, parallel downloads and scans |
| `site/js/fupa.js` | fupa.net API client and link parsing |
| `site/js/collect.js` | Turns matches, galleries and profiles into photo jobs; shared with the service |
| `site/js/zip.js` | Dependency-free store-only ZIP writer |
| `site/js/exif.js` | Dependency-free EXIF writer |
| `site/js/format.js` | Number, size and date formatting |
| `site/js/nav.js` | Switching between the Download, Automatik and NOFV-Portal tabs |
| `site/js/ui.js` | Service calls and element helpers shared by the tabs |
| `site/js/app.js` | Download tab |
| `site/js/schedules.js` | Automatik tab; polls the service state for both server-side tabs |
| `site/js/nofv.js` | NOFV-Portal tab |
| `server/index.js` | Schedule and NOFV API |
| `server/scheduler.js` | Fires schedules at their time and queues the runs |
| `server/sync.js` | Brings a folder up to date with a profile |
| `server/store.js` | Keeps the schedules in the config volume |
| `server/targets.js` | Finds the photo folders mounted into the container |
| `server/shared.js` | Loads the page scripts into Node |
| `server/nofv/client.js` | NOFV portal client: sign-in, clip list, clip records, streams |
| `server/nofv/library.js` | Folder and file names, text file and video tags of a clip |
| `server/nofv/sync.js` | Brings the NOFV folder up to date with the portal |
| `server/nofv/store.js` | Keeps the NOFV account and its schedule in the config volume |
| `docker/default.conf` | nginx: static site, fupa proxy and the service |
| `docker/resolver.conf.template` | nginx resolver, filled in at container start |
| `docker/start.sh` | Starts the service next to nginx and restarts it if it dies |
| `Dockerfile` | nginx, Node and ffmpeg image with site and service baked in |
| `docker-compose.yml` | Service, port, volumes and health check |
| `.github/workflows/release.yml` | Image build and release on tag push |

No JavaScript dependencies, no CDN, no build tooling — on the server side
neither; the only extra program is `ffmpeg` for the NOFV videos.

## Note on rights

The photos belong to the respective photographers and are protected by
copyright. fupa.net states that use and re-uploads require written consent.
The NOFV clips belong to the Nordostdeutscher Fußballverband and are meant for
the training of its referees; keep them to yourself. RefHunter only makes
downloading easier; obtaining permission is up to you.

## License

MIT — see [LICENSE](LICENSE).
