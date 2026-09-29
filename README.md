# PicHunter 📸

Downloads all photos of a fupa.net match as a single ZIP archive. Paste the
match link, get a folder named after the fixture with the photos numbered
inside it — no logos, no page furniture, just the match photos at the highest
resolution fupa.net serves.

Referee profiles can also be put on a schedule: every night at a time you pick,
PicHunter walks the whole profile and fills a folder on the server with whatever
is still missing there — including photos fupa added to old matches later.

Self-hosted: one container, no accounts, no third-party services, no build step.

## Quick start

### On a server, without a checkout

You do not need the source to run PicHunter — one file is enough. Create
`docker-compose.yml` in an empty directory:

```yaml
services:
  pichunter:
    image: ghcr.io/janvogt06/pichunter:latest
    container_name: pichunter
    restart: unless-stopped
    ports:
      - "${PICHUNTER_PORT:-8002}:80"
    environment:
      TZ: ${TZ:-Europe/Berlin}
      PUID: ${PUID:-0}
      PGID: ${PGID:-0}
    volumes:
      - ${PICHUNTER_PHOTOS_DIR:-./photos}:/photos
      - ${PICHUNTER_CONFIG_DIR:-./config}:/config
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
docker run -d --name pichunter --restart unless-stopped \
  -p 8002:80 -e TZ=Europe/Berlin \
  -v "$PWD/photos:/photos" -v "$PWD/config:/config" \
  ghcr.io/janvogt06/pichunter:latest
```

The two volumes only matter for the nightly schedules; the manual ZIP download
works without them.

### From a checkout

```bash
docker compose up -d --build
```

Then open http://localhost:8002. On other machines in the same network use the
host's address, for example `http://192.168.1.20:8002`.

The port can be changed without touching the Compose file:

```bash
PICHUNTER_PORT=9000 docker compose up -d
```

To keep the site reachable only from the host itself, change the port mapping in
`docker-compose.yml` to `"127.0.0.1:${PICHUNTER_PORT:-8002}:80"`.

### Settings

Everything is set through environment variables, either inline or in a `.env`
file next to `docker-compose.yml`:

| Variable | Default | Meaning |
| --- | --- | --- |
| `PICHUNTER_PORT` | `8002` | Port on the host |
| `PICHUNTER_PHOTOS_DIR` | `./photos` | Host folder mounted as `/photos` for the nightly schedules |
| `PICHUNTER_CONFIG_DIR` | `./config` | Host folder holding the schedules |
| `TZ` | `Europe/Berlin` | Time zone the schedule times refer to |
| `PUID`, `PGID` | `0` | User and group the photos are written as |

For example, on a NAS:

```bash
PICHUNTER_PHOTOS_DIR=/volume1/Fotos/fupa PUID=1000 PGID=10 docker compose up -d
```

With the defaults the photos belong to root. Set `PUID` and `PGID` to your own
user (`id -u`, `id -g`) so you can move or delete them without `sudo`; that
user needs write access to every photo folder. If the host folder does not exist
yet, Docker creates it owned by root, so create it yourself first.

### Several photo folders

A schedule can write into any folder mounted into the container, so completely
different places on the host work side by side. Mount as many as you like, under
any path except `/config`:

```yaml
    volumes:
      - /volume1/Bilder/Jan/Schiedsrichter/Fupa:/photos-jan
      - /volume1/Bilder/Maik/Schiedsrichter/Fupa:/photos-maik
      - ./config:/config
```

The service reads the container's mount table and offers exactly these folders
as **Ablageort** in the schedule form. Nothing outside of them is written: a
folder that is not mounted is refused, both when saving a schedule and when it
runs, because anything written there would live inside the container and vanish
with the next update.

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

PicHunter walks every season the referee appears in, checks each match for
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
whenever you happened to download the file. PicHunter therefore writes the match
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
    ├── .pichunter.json
    ├── 2023-08-19 FC Thüringen Jena vs SV Rositz/
    │   ├── FC Thüringen Jena vs SV Rositz - 001.jpg
    │   └── …
    └── 2026-07-11 VfB Oberweimar vs SV SCHOTT Jena II/
```

Every run checks **all** matches again, not just recent ones, because fupa adds
galleries to old matches as well. Only photos whose file is missing are
downloaded, so a night without new photos costs the scan and nothing else.

`.pichunter.json` remembers which fupa photo lives in which file. That keeps the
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

## How it works

The container runs nginx, which does three things:

- serves the static page from `site/`
- reverse-proxies `/fupa/…` to `https://api.fupa.net/…`
- forwards `/api/…` to a small Node.js service inside the same container

The service holds the schedules and runs them. It has no dependencies beyond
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
`ghcr.io/janvogt06/pichunter` as `<version>`, `<major>.<minor>` and `latest`,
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
PICHUNTER_TARGETS=./photos PICHUNTER_CONFIG=./config node server/index.js
```

`PICHUNTER_TARGETS` takes a comma separated list of folders and replaces the
mount detection, which only works on Linux.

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
| `site/js/nav.js` | Switching between the Download and Automatik tabs |
| `site/js/app.js` | Download tab |
| `site/js/schedules.js` | Automatik tab |
| `server/index.js` | Schedule API |
| `server/scheduler.js` | Fires schedules at their time and queues the runs |
| `server/sync.js` | Brings a folder up to date with a profile |
| `server/store.js` | Keeps the schedules in the config volume |
| `server/targets.js` | Finds the photo folders mounted into the container |
| `server/shared.js` | Loads the page scripts into Node |
| `docker/default.conf` | nginx: static site, fupa proxy and the service |
| `docker/resolver.conf.template` | nginx resolver, filled in at container start |
| `docker/start.sh` | Starts the service next to nginx and restarts it if it dies |
| `Dockerfile` | nginx and Node image with site and service baked in |
| `docker-compose.yml` | Service, port, volumes and health check |
| `.github/workflows/release.yml` | Image build and release on tag push |

No JavaScript dependencies, no CDN, no build tooling — on the server side
neither.

## Note on rights

The photos belong to the respective photographers and are protected by
copyright. fupa.net states that use and re-uploads require written consent.
PicHunter only makes downloading easier; obtaining permission is up to you.

## License

MIT — see [LICENSE](LICENSE).
