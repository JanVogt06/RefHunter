const Exif = (() => {
  const SOI = 0xffd8;
  const APP0 = 0xffe0;
  const APP1 = 0xffe1;
  const EXIF_PREFIX = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00];
  const ORIENTATION_TAG = 0x0112;

  const TYPE_BYTE = 1;
  const TYPE_ASCII = 2;
  const TYPE_SHORT = 3;
  const TYPE_LONG = 4;
  const TYPE_RATIONAL = 5;
  const TYPE_UNDEFINED = 7;

  /**
   * Encodes a NUL terminated string. The EXIF specification calls these fields
   * ASCII, but every reader that matters decodes them as UTF-8, which is what
   * German club names need.
   *
   * @param {string} value Text to encode.
   * @returns {Uint8Array} Encoded bytes including the terminator.
   */
  function ascii(value) {
    const text = new TextEncoder().encode(String(value));
    const bytes = new Uint8Array(text.length + 1);
    bytes.set(text, 0);
    return bytes;
  }

  /**
   * Encodes a big endian unsigned integer.
   *
   * @param {number} value Value to encode.
   * @param {number} size Number of bytes, 2 or 4.
   * @returns {Uint8Array} Encoded bytes.
   */
  function uint(value, size) {
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) {
      bytes[size - 1 - i] = (value >>> (i * 8)) & 0xff;
    }
    return bytes;
  }

  /**
   * Encodes a sequence of rationals as numerator and denominator pairs.
   *
   * @param {Array<Array<number>>} pairs Numerator and denominator pairs.
   * @returns {Uint8Array} Encoded bytes.
   */
  function rationals(pairs) {
    const bytes = new Uint8Array(pairs.length * 8);
    pairs.forEach(([numerator, denominator], index) => {
      bytes.set(uint(numerator, 4), index * 8);
      bytes.set(uint(denominator, 4), index * 8 + 4);
    });
    return bytes;
  }

  /**
   * Splits a decimal coordinate into the degree, minute and second rationals
   * that the GPS tags expect.
   *
   * @param {number} value Coordinate in decimal degrees.
   * @returns {Uint8Array} Encoded rationals.
   */
  function coordinate(value) {
    const absolute = Math.abs(value);
    const degrees = Math.floor(absolute);
    const minutes = Math.floor((absolute - degrees) * 60);
    const seconds = Math.round((absolute - degrees - minutes / 60) * 3600 * 10000);
    return rationals([[degrees, 1], [minutes, 1], [seconds, 10000]]);
  }

  /**
   * Computes the byte length of one IFD with the given number of entries.
   *
   * @param {number} count Number of entries.
   * @returns {number} Length in bytes.
   */
  function ifdSize(count) {
    return 2 + count * 12 + 4;
  }

  /**
   * Serialises one IFD, moving values longer than four bytes into the shared
   * overflow area.
   *
   * @param {Array<{tag: number, type: number, count: number, data: Uint8Array}>} entries
   *   Entries, which must already be sorted by tag.
   * @param {number} nextIfd Offset of the following IFD, zero when there is none.
   * @param {{bytes: Array<Uint8Array>, offset: number}} overflow Shared value area.
   * @returns {Uint8Array} The serialised IFD.
   */
  function encodeIfd(entries, nextIfd, overflow) {
    const out = new Uint8Array(ifdSize(entries.length));
    out.set(uint(entries.length, 2), 0);

    entries.forEach((entry, index) => {
      const at = 2 + index * 12;
      out.set(uint(entry.tag, 2), at);
      out.set(uint(entry.type, 2), at + 2);
      out.set(uint(entry.count, 4), at + 4);

      if (entry.data.length <= 4) {
        out.set(entry.data, at + 8);
      } else {
        out.set(uint(overflow.offset, 4), at + 8);
        const padded = entry.data.length % 2 === 1
          ? new Uint8Array(entry.data.length + 1)
          : entry.data;
        if (padded !== entry.data) {
          padded.set(entry.data, 0);
        }
        overflow.bytes.push(padded);
        overflow.offset += padded.length;
      }
    });

    out.set(uint(nextIfd, 4), 2 + entries.length * 12);
    return out;
  }

  /**
   * Builds a complete TIFF block for the given metadata.
   *
   * @param {{dateTime: string, offset: (string|null), description: (string|null),
   *   orientation: (number|null), gps: (?{lat: number, lon: number})}} meta Values to write.
   * @returns {Uint8Array} TIFF block starting with the byte order marker.
   */
  function buildTiff(meta) {
    const zeroth = [];
    if (meta.description) {
      const value = ascii(meta.description);
      zeroth.push({ tag: 0x010e, type: TYPE_ASCII, count: value.length, data: value });
    }
    zeroth.push({
      tag: ORIENTATION_TAG,
      type: TYPE_SHORT,
      count: 1,
      data: uint(meta.orientation || 1, 2),
    });
    if (meta.dateTime) {
      const value = ascii(meta.dateTime);
      zeroth.push({ tag: 0x0132, type: TYPE_ASCII, count: value.length, data: value });
    }
    zeroth.push({ tag: 0x8769, type: TYPE_LONG, count: 1, data: uint(0, 4) });
    if (meta.gps) {
      zeroth.push({ tag: 0x8825, type: TYPE_LONG, count: 1, data: uint(0, 4) });
    }

    const exif = [
      {
        tag: 0x9000,
        type: TYPE_UNDEFINED,
        count: 4,
        data: new Uint8Array([0x30, 0x32, 0x33, 0x32]),
      },
    ];
    if (meta.dateTime) {
      const value = ascii(meta.dateTime);
      exif.push({ tag: 0x9003, type: TYPE_ASCII, count: value.length, data: value });
      exif.push({ tag: 0x9004, type: TYPE_ASCII, count: value.length, data: ascii(meta.dateTime) });
    }
    if (meta.dateTime && meta.offset) {
      const value = ascii(meta.offset);
      exif.push({ tag: 0x9010, type: TYPE_ASCII, count: value.length, data: ascii(meta.offset) });
      exif.push({ tag: 0x9011, type: TYPE_ASCII, count: value.length, data: ascii(meta.offset) });
      exif.push({ tag: 0x9012, type: TYPE_ASCII, count: value.length, data: ascii(meta.offset) });
    }

    const gps = [];
    if (meta.gps) {
      gps.push({
        tag: 0x0000,
        type: TYPE_BYTE,
        count: 4,
        data: new Uint8Array([2, 3, 0, 0]),
      });
      gps.push({
        tag: 0x0001,
        type: TYPE_ASCII,
        count: 2,
        data: ascii(meta.gps.lat >= 0 ? 'N' : 'S'),
      });
      gps.push({ tag: 0x0002, type: TYPE_RATIONAL, count: 3, data: coordinate(meta.gps.lat) });
      gps.push({
        tag: 0x0003,
        type: TYPE_ASCII,
        count: 2,
        data: ascii(meta.gps.lon >= 0 ? 'E' : 'W'),
      });
      gps.push({ tag: 0x0004, type: TYPE_RATIONAL, count: 3, data: coordinate(meta.gps.lon) });
    }

    const zerothAt = 8;
    const exifAt = zerothAt + ifdSize(zeroth.length);
    const gpsAt = exifAt + ifdSize(exif.length);
    const overflowAt = gpsAt + (gps.length ? ifdSize(gps.length) : 0);

    zeroth.find((entry) => entry.tag === 0x8769).data = uint(exifAt, 4);
    const gpsPointer = zeroth.find((entry) => entry.tag === 0x8825);
    if (gpsPointer) {
      gpsPointer.data = uint(gpsAt, 4);
    }

    const overflow = { bytes: [], offset: overflowAt };
    const zerothBytes = encodeIfd(zeroth, 0, overflow);
    const exifBytes = encodeIfd(exif, 0, overflow);
    const gpsBytes = gps.length ? encodeIfd(gps, 0, overflow) : new Uint8Array(0);

    const header = new Uint8Array(8);
    header.set([0x4d, 0x4d, 0x00, 0x2a], 0);
    header.set(uint(zerothAt, 4), 4);

    const parts = [header, zerothBytes, exifBytes, gpsBytes, ...overflow.bytes];
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const tiff = new Uint8Array(total);
    let at = 0;
    parts.forEach((part) => {
      tiff.set(part, at);
      at += part.length;
    });
    return tiff;
  }

  /**
   * Walks the marker segments of a JPEG.
   *
   * @param {Uint8Array} bytes JPEG data.
   * @returns {Array<{marker: number, start: number, end: number}>} Segments before the scan.
   */
  function segments(bytes) {
    const found = [];
    let at = 2;
    while (at + 4 <= bytes.length) {
      if (bytes[at] !== 0xff) {
        break;
      }
      const marker = (bytes[at] << 8) | bytes[at + 1];
      if (marker === 0xffda) {
        break;
      }
      const length = (bytes[at + 2] << 8) | bytes[at + 3];
      found.push({ marker, start: at, end: at + 2 + length });
      at += 2 + length;
    }
    return found;
  }

  /**
   * Reads the orientation tag out of an existing EXIF block so it survives the
   * rewrite.
   *
   * @param {Uint8Array} bytes JPEG data.
   * @param {{start: number, end: number}} segment The APP1 segment.
   * @returns {?number} Orientation value, or null when absent.
   */
  function readOrientation(bytes, segment) {
    const tiffAt = segment.start + 4 + EXIF_PREFIX.length;
    const little = bytes[tiffAt] === 0x49;
    const read16 = (at) => (little
      ? bytes[at] | (bytes[at + 1] << 8)
      : (bytes[at] << 8) | bytes[at + 1]);
    const read32 = (at) => (little
      ? (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0
      : ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0);

    const ifdAt = tiffAt + read32(tiffAt + 4);
    const count = read16(ifdAt);
    for (let i = 0; i < count; i += 1) {
      const entry = ifdAt + 2 + i * 12;
      if (entry + 12 > segment.end) {
        break;
      }
      if (read16(entry) === ORIENTATION_TAG) {
        return read16(entry + 8);
      }
    }
    return null;
  }

  /**
   * Replaces the EXIF block of a JPEG with one carrying the given metadata,
   * keeping the original orientation and every other segment untouched.
   *
   * @param {Uint8Array} bytes JPEG data.
   * @param {{dateTime: string, offset: (string|null), description: (string|null),
   *   gps: (?{lat: number, lon: number})}} meta Values to write.
   * @returns {Uint8Array} The rewritten JPEG, or the input when it is not a JPEG.
   */
  function apply(bytes, meta) {
    if (bytes.length < 4 || ((bytes[0] << 8) | bytes[1]) !== SOI) {
      return bytes;
    }

    const found = segments(bytes);
    const existing = found.find((segment) => segment.marker === APP1
      && EXIF_PREFIX.every((value, index) => bytes[segment.start + 4 + index] === value));

    let orientation = null;
    try {
      orientation = existing ? readOrientation(bytes, existing) : null;
    } catch (error) {
      orientation = null;
    }

    const tiff = buildTiff({ ...meta, orientation });
    const payload = new Uint8Array(4 + EXIF_PREFIX.length + tiff.length);
    payload[0] = 0xff;
    payload[1] = 0xe1;
    payload.set(uint(2 + EXIF_PREFIX.length + tiff.length, 2), 2);
    payload.set(EXIF_PREFIX, 4);
    payload.set(tiff, 4 + EXIF_PREFIX.length);

    let head = 2;
    if (!existing) {
      const jfif = found.find((segment) => segment.marker === APP0);
      head = jfif ? jfif.end : 2;
    } else {
      head = existing.start;
    }
    const tailFrom = existing ? existing.end : head;

    const out = new Uint8Array(head + payload.length + (bytes.length - tailFrom));
    out.set(bytes.subarray(0, head), 0);
    out.set(payload, head);
    out.set(bytes.subarray(tailFrom), head + payload.length);
    return out;
  }

  return { apply, buildTiff };
})();
