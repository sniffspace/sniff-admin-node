// Page builder P2.3c (owner's go, 9 December 2026): the check for a screen's words.
// A 'screen_words' entry keeps a flow screen in its own shape, as the import stores it (design 10.4):
//   { managed_content: { text: { <name>: { enabled, value } } }, ... }
// The app's server (sniff-node, src/services/screenWords.service.js) takes from it only the text of each
// word the screen's file already has, and only when that text is plain; everything else on the screen
// (its switches, sections, pictures and order) always comes from the file. This check uses the same
// limits, so the admin hears at the moment of saving about a word the app would not show, instead of
// it being left out quietly. A draft may be unfinished: words that are missing or empty are refused
// only when publishing.
const MAX_ERRORS = 50;
// The most words one screen may hold (the largest screen has 311 today) and the longest word (259 today).
const MAX_WORDS = 1000;
const MAX_WORD_LENGTH = 2000;
const WORD_KEY = /^[A-Za-z0-9_]{1,100}$/;
// A name that could reach an object's prototype is never taken.
const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const WORD_FIELDS = new Set(["enabled", "value"]);
// Control characters a person never types (a new line, a tab and a carriage return are fine).
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
// The start of a tag, a comment or a declaration ("<b", "</", "<!", "<?"). A "<" or ">" on its own is
// part of the words: today's screens say "cannot contain the < or > characters".
const TAG = /<[a-z/!?]/i;

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Checks a screen's words.
 *
 * @param {*} content - The screen, `{ managed_content: { text: { <name>: { enabled, value } } } }`.
 * @param {{mode?: ("draft"|"publish")}} [options] - "publish" also refuses words that are missing or empty.
 * @returns {{ok: boolean, errors: Array<{path: string, code: string, message: string}>, more: boolean}}
 *   Up to 50 problems, each with its place. The content given is stored as it is when it passes.
 */
function checkWords(content, { mode = "draft" } = {}) {
  const publishing = mode === "publish";
  const errors = [];
  let more = false;
  const add = (path, code, message) => {
    if (errors.length >= MAX_ERRORS) more = true;
    else errors.push({ path, code, message });
  };
  const done = () => ({ ok: errors.length === 0, errors, more });

  if (!isPlainObject(content)) return add("content", "wrong_type", "The screen must be an object."), done();
  const managed = content.managed_content;
  if (managed === undefined || managed === null) {
    if (publishing) add("managed_content", "required", "Add the screen's words before publishing.");
    return done();
  }
  if (!isPlainObject(managed)) return add("managed_content", "wrong_type", "The screen's words must be an object."), done();
  const list = managed.text;
  if (list === undefined || list === null) {
    if (publishing) add("managed_content.text", "required", "Add the screen's words before publishing.");
    return done();
  }
  if (!isPlainObject(list)) return add("managed_content.text", "wrong_type", "The screen's words must be a list of named words."), done();
  const names = Object.keys(list);
  if (names.length > MAX_WORDS) return add("managed_content.text", "too_many", `A screen can have up to ${MAX_WORDS.toLocaleString("en-AU")} words.`), done();

  for (const name of names) {
    const path = `managed_content.text.${name}`;
    if (!WORD_KEY.test(name) || FORBIDDEN_KEYS.has(name)) {
      add(path, "bad_key", "A word's name can use only letters, numbers and _, up to 100 characters.");
      continue;
    }
    const word = list[name];
    if (!isPlainObject(word)) {
      add(path, "wrong_type", "Each word must hold its text in value.");
      continue;
    }
    const extra = Object.keys(word).find((field) => !WORD_FIELDS.has(field));
    if (extra !== undefined) {
      add(`${path}.${extra}`, "unknown_field", "A word holds only its text (value) and its switch (enabled).");
      continue;
    }
    if (word.enabled !== undefined && typeof word.enabled !== "boolean") {
      add(`${path}.enabled`, "wrong_type", "A word's switch must be true or false.");
      continue;
    }
    const value = word.value;
    const at = `${path}.value`;
    if (typeof value !== "string") add(at, "wrong_type", "This text must be words, not a number or a list.");
    else if (value.trim() === "") {
      if (publishing) add(at, "required", "Enter the words to show.");
    } else if (value.length > MAX_WORD_LENGTH) add(at, "too_long", `This text can be up to ${MAX_WORD_LENGTH.toLocaleString("en-AU")} characters.`);
    else if (CONTROL.test(value)) add(at, "not_plain", "This text can't contain control characters.");
    else if (TAG.test(value)) add(at, "not_plain", "This text can't contain HTML tags.");
  }
  return done();
}

module.exports = { checkWords, MAX_WORDS, MAX_WORD_LENGTH };
