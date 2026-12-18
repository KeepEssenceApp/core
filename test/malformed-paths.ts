// Paths whose percent-encoding cannot be decoded, for test/malformed-path.test.ts (both runtimes) and
// test-node/malformed-path.test.ts (a real connection to the Node server). Every value is made up.

// Long, and with hyphens between words in capitals: no id the core makes by itself spells one of them
// (docs/pitfalls.md, core#172).
export const SECRET = "MADE-UP-CALENDAR-PICTURE-VALUE-0123456789";
export const CODE = "MADE-UP-PAIRING-CODE-0123456789";
export const NUMBER = "MADE-UP-REQUEST-NUMBER-0123456789";
export const QUERY = "MADE-UP-QUERY-VALUE-0123456789";

/** Ways a part of a path fails to decode, each around a made-up value. */
export const KINDS: [string, (value: string) => string][] = [
  ["a byte that is not UTF-8", (v) => `${v}%FF`],
  ["a % with nothing after it", (v) => `${v}%`],
  ["a % with one hex digit after it", (v) => `${v}%F`],
  ["a % with two letters after it that are not hex", (v) => `${v}%ZZ`],
  ["a % with a letter after it that is not hex, in front of the value", (v) => `%G1${v}`],
  ["the first two bytes of a character of three", (v) => `${v}%E4%B8`],
  ["a following byte with no first byte", (v) => `%80${v}`],
  ["a slash written longer than it may be", (v) => `${v}%C0%AF`],
  ["half of a surrogate pair", (v) => `${v}%ED%A0%80`],
  // A valid encoding of the three characters `%FF`: the router decodes it to them, and `run` decodes once more.
  ["an encoded % that leaves such a sequence once the router has decoded it", (v) => `${v}%25FF`],
];

/** What such a path is answered, in the two languages of the core. */
export const REFUSAL = {
  en: { error: { code: "bad_request", message: "The address has percent-encoding that cannot be decoded." } },
  zh: { error: { code: "bad_request", message: "地址里有解不开的百分号编码。" } },
};

/** How often `needle` is in `hay`. */
export const times = (hay: string, needle: string): number => hay.split(needle).length - 1;
