// The one rule for a NEW admin password (owner, 22 Dec 2026): at least 16 characters and hard to guess.
// It is checked only where a password is SET (the admin's own profile, a new admin user). Sign-in is not
// touched, so a password chosen under an older, shorter rule keeps working until it is next changed.
// The admin screen holds the same rule in react-admin/src/lib/passwordPolicy.ts; both are tested against
// tests/password-policy.cases.json, so the server and the screen answer in the same words.
const Joi = require("joi");

/** The fewest characters a new password may have. */
const PASSWORD_MIN = 16;
/** The most characters a new password may have. The sign-in service stores a hash, so length costs it nothing. */
const PASSWORD_MAX = 128;

/** What each refusal says, in the order the checks run. */
const PASSWORD_MESSAGES = Object.freeze({
  short: `Password must have at least ${PASSWORD_MIN} characters.`,
  long: `Password can be up to ${PASSWORD_MAX} characters.`,
  space: "Spaces and other invisible characters are not allowed in the password.",
  mix: "Password must have at least one uppercase letter, one lowercase letter, one digit and one special character.",
  repeat: "Password cannot use the same character three or more times in a row.",
  run: "Password cannot contain four characters in a row in order, such as 1234 or abcd.",
  common: "Password cannot contain an easy word such as “password”, “admin” or “qwerty”.",
  personal: "Password cannot contain the account's name or email address.",
});

/** Words a password may not contain, in lower case: the ones every guessing list tries first. */
const EASY_WORDS = Object.freeze(["password", "passw0rd", "p@ssword", "p@ssw0rd", "qwerty", "asdfgh", "zxcvbn", "letmein", "welcome", "iloveyou", "admin", "sniffspace"]);

/** The shortest personal word worth matching: a shorter one ("Al", "Ng") sits inside ordinary words. */
const PERSONAL_MIN = 4;

/** Whitespace, control characters and zero-width characters: nothing a person can see or reliably type again. */
const INVISIBLE = /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200d\u2060\ufeff]/;

/**
 * Whether the text holds four letters or four digits in a row in order, forwards or backwards (1234, dcba).
 *
 * @param {string} value - The password.
 * @returns {boolean} True when it holds such a run.
 */
const hasRun = (value) => {
  const lower = value.toLowerCase();
  const kind = (code) => (code >= 48 && code <= 57 ? "digit" : code >= 97 && code <= 122 ? "letter" : "");
  for (let i = 0; i + 3 < lower.length; i += 1) {
    const codes = [0, 1, 2, 3].map((k) => lower.charCodeAt(i + k));
    const first = kind(codes[0]);
    if (!first || codes.some((code) => kind(code) !== first)) continue;
    const step = codes[1] - codes[0];
    if ((step === 1 || step === -1) && codes[2] - codes[1] === step && codes[3] - codes[2] === step) return true;
  }
  return false;
};

/**
 * The account's own words a password may not contain: each part of a name, and the part of an email
 * address before the @ (its domain is shared by everybody at that address, so it is not the person's word).
 *
 * @param {unknown} values - Names and email addresses; anything that is not text is ignored.
 * @returns {string[]} The words, in lower case, of four characters or more.
 */
const personalWords = (values) => {
  const words = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    if (typeof value !== "string") continue;
    const own = value.trim().toLowerCase().split("@")[0];
    for (const word of own.split(/[^\p{L}\p{N}]+/u)) if (Array.from(word).length >= PERSONAL_MIN) words.add(word);
  }
  return [...words];
};

/**
 * Which rule a new password breaks first.
 *
 * @param {unknown} value - The password as typed.
 * @param {unknown} [personal] - The account's own names and email address.
 * @returns {keyof typeof PASSWORD_MESSAGES | null} The rule's key, or null when the password is acceptable.
 */
const problemCode = (value, personal = []) => {
  if (typeof value !== "string") return "short";
  /* A character is at most two units long, so anything past twice the limit is too long without counting it. */
  if (value.length > PASSWORD_MAX * 2) return "long";
  const length = Array.from(value).length;
  if (length < PASSWORD_MIN) return "short";
  if (length > PASSWORD_MAX) return "long";
  if (INVISIBLE.test(value)) return "space";
  if (!/[A-Z]/.test(value) || !/[a-z]/.test(value) || !/[0-9]/.test(value) || !/[^A-Za-z0-9]/.test(value)) return "mix";
  if (/(.)\1\1/u.test(value)) return "repeat";
  if (hasRun(value)) return "run";
  const lower = value.toLowerCase();
  if (EASY_WORDS.some((word) => lower.includes(word))) return "common";
  if (personalWords(personal).some((word) => lower.includes(word))) return "personal";
  return null;
};

/**
 * What is wrong with a new password, in the words the form shows.
 *
 * @param {unknown} value - The password as typed.
 * @param {unknown} [personal] - The account's own names and email address.
 * @returns {string | null} The message, or null when the password is acceptable.
 */
const passwordProblem = (value, personal = []) => {
  const code = problemCode(value, personal);
  return code ? PASSWORD_MESSAGES[code] : null;
};

/**
 * The form rule for a new password.
 *
 * @param {object} [options] - How the form uses the field.
 * @param {boolean} [options.required] - False where an empty field means "keep the password I have".
 * @param {(form: object) => unknown[]} [options.personal] - Reads the account's own words from the rest of the form.
 * @returns {import("joi").StringSchema} The rule.
 */
const newPasswordRule = ({ required = true, personal } = {}) => {
  const rule = Joi.string()
    .custom((value, helpers) => {
      const form = (helpers.state.ancestors && helpers.state.ancestors[0]) || {};
      const code = problemCode(value, personal ? personal(form) : []);
      return code ? helpers.error(`password.${code}`) : value;
    })
    .messages({
      ...Object.fromEntries(Object.entries(PASSWORD_MESSAGES).map(([key, message]) => [`password.${key}`, message])),
      "string.base": "Please enter a password.",
      "string.empty": "Please enter a password.",
      "any.required": "Please enter a password.",
    });
  return required ? rule.required() : rule.allow("");
};

module.exports = { PASSWORD_MIN, PASSWORD_MAX, PASSWORD_MESSAGES, passwordProblem, newPasswordRule };
