// The ids the core makes at random (`newId` in src/util.ts), for tests that look for a short word in a reply.
// Sixteen random letters now and then spell "tea" or "Ann"; a test that says a word is nowhere in a reply
// takes the ids out first, and nothing wider than an id.

/** How many random characters `newId` puts after the `_`. test/ids.test.ts holds `newId` to it. */
export const ID_RANDOM_LENGTH = 16;

const WORD = "A-Za-z0-9_-"; // base64url
/** The prefixes `newId` is called with are two to four lower-case letters; test/ids.test.ts reads src/ to hold that. */
export const ID_PREFIX = /^[a-z]{2,4}$/;
/**
 * A prefix, `_`, exactly sixteen base64url characters, and no such character on either side. The prefix is kept
 * short because the core's own names have the rest of the shape: `digest_per_user_per_day` is a setting, not an id.
 */
export const ID = new RegExp(`(?<![${WORD}])[a-z]{2,4}_[${WORD}]{${ID_RANDOM_LENGTH}}(?![${WORD}])`, "g");

/** The text with every id of that shape taken out. Before any change of case: the prefix is lower-case as made. */
export function withoutIds(text: string): string {
  return text.replace(ID, "");
}
