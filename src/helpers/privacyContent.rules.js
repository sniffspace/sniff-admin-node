// CHANGE-749 — the central privacy / abusive-content rules.
//
// ONE place that decides whether a piece of user-written text may be saved, and
// how it should look to a guest if it is already in the database. Every field
// listed in the client's spec routes through here, and any field added later is
// expected to as well.
//
// ⚠️ THE HARD PART IS NOT DETECTION, IT IS FALSE POSITIVES.
// A rule that blocks a real message is worse than one that misses an edge case:
// the guest cannot send their booking note, has no idea why, and support hears
// about it. So the rules below are written to be SPECIFIC. Deliberate examples:
//   * "Call me on 0412 345 678" is blocked; "I'll call you when I arrive" is
//     not — a phone number is required, not the word "call".
//   * "123 Example Street" is blocked; "the space is 123 sqm" is not — a street
//     TYPE word has to follow the number.
//   * "Melbourne, VIC 3000" is allowed. Suburb + state + postcode is exactly
//     the approximate location a guest is meant to see.
//
// Kept dependency-free so it can be unit tested directly and mirrored on the
// client without dragging the server's module graph across.

// ---------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------

// Obfuscation this project must see through, taken from the spec's own
// examples: "john [at] gmail [dot] com", "maps [dot] google [dot] com",
// "example dot com".
// ⚠️ The surrounding spaces are consumed too. Replacing only the bracketed part
// leaves "john @ gmail . com", which no email pattern matches — the obfuscation
// would have survived the very step meant to undo it.
const BRACKETED_AT = /\s*[[({<]\s*(?:at|@)\s*[\])}>]\s*/gi;
const BRACKETED_DOT = /\s*[[({<]\s*(?:dot|\.)\s*[\])}>]\s*/gi;
const SPACED_DOT = /\s+(?:dot|d0t)\s+/gi;
// BUG-2765 - a full stop glued to the word before it and followed by a space (or the end of
// the text) is sentence punctuation, never part of an address: 'loud at times. There' stays
// as written. A domain carries on straight after its dot ('gmail.com'), or the dot is spaced
// on BOTH sides as a disguise ('example . com') - those still fold.
const SPACED_AT = /\s+(?:at)\s+(?![a-z0-9._%+\-]*\s*@)(?=[a-z0-9][a-z0-9-]*(?:\s+\.|\.(?!\s|$)|\s*\[?\s*dot))/gi;
// QC-05 (Senior QC 2026-09-24) - the negative lookahead in SPACED_AT: " at " is
// NOT folded to "@" when the address that follows already carries its own "@".
// "email me at john.smith@gmail.com" used to become "me@john.smith@gmail.com",
// which the email rule read as "me@john.smith" followed by a stray "gmail.com",
// so the mask printed "***@***@[link hidden]". The fold stays for what it was
// written for ("john at gmail dot com", "name at example.com").

// QC-05 - characters that print as nothing. NFKC leaves them alone, so an email
// typed as "john<zero-width space>@gmail.com" kept its local part visible after
// masking and walked past the email rule on save. Removed from the detection
// copy only; the stored text is never rewritten.
const INVISIBLE_CHARACTERS = /[​-‍⁠﻿]/g;

// QC-06 (Senior QC 2026-09-24) - a phone number with a LETTER standing in for a
// digit: "04l2345678" (l for 1), "O412 345 678" (O for 0). The phone rules read
// digits only, so it walked past them while the full-width and spelled-out
// forms were caught. Inside a run that already looks like a number - bounded by
// non-alphanumerics, eight or more digit-like characters with at least six real
// digits - the look-alike letters fold to their digit (l/I/i -> 1, o/O -> 0).
// Never outside such a run: "lol", "oil" and a date next to an "i" stay
// letters, and a run with no letters is returned untouched. One character in,
// one character out, so the mask's span map is unaffected.
const DIGIT_LOOKALIKE_RUN = /(^|[^a-z0-9])([0-9lio](?:[\s.\-()]*[0-9lio]){7,})(?![a-z0-9])/gi;

function foldDigitLookalikes(value) {
  return String(value ?? "").replace(DIGIT_LOOKALIKE_RUN, (whole, before, run) => {
    const digits = (run.match(/[0-9]/g) || []).length;
    if (digits < 6 || !/[lio]/i.test(run)) return whole;
    return before + String(run).replace(/[lio]/gi, (letter) => (letter.toLowerCase() === "o" ? "0" : "1"));
  });
}

/**
 * Folds the common ways people hide a contact detail back into plain text, so a
 * single set of patterns can be matched against one normalised string.
 *
 * ⚠️ Only ever used for DETECTION. The user's original text is what gets saved
 * or masked — normalising for storage would quietly rewrite what they wrote.
 */
function normaliseForDetection(value) {
  return foldDigitLookalikes(String(value ?? "")
    // BUG-2105 - fold full-width and other compatibility characters to their
    // ASCII twins first (full-width "www." -> "www."), the shape a CJK-mode
    // phone keyboard produces. Detection copy only; never stored.
    .normalize("NFKC")
    .replace(INVISIBLE_CHARACTERS, "")
    .replace(/ /g, " ")
    .replace(BRACKETED_AT, "@")
    .replace(BRACKETED_DOT, ".")
    .replace(SPACED_AT, "@")
    .replace(SPACED_DOT, ".")
    .toLowerCase());
}

/** Maps the usual character substitutions back to letters, for abuse matching. */
function foldLeetSpeak(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[04]/g, (character) => (character === "0" ? "o" : "a"))
    .replace(/[13]/g, (character) => (character === "1" ? "i" : "e"))
    .replace(/5/g, "s")
    .replace(/7/g, "t")
    .replace(/\$/g, "s")
    .replace(/@/g, "a");
}

// ---------------------------------------------------------------------------
// Contact details
// ---------------------------------------------------------------------------

// An Australian mobile (04xx) or landline, and the +61 international form,
// tolerating spaces, dashes, dots and brackets between the digits.
// BUG-1951 - the trailing (?!\d) is load-bearing, and its absence was a real
// outage for savers: this pattern had NO digit boundary, so it happily matched
// INSIDE a longer run of digits. A 15-digit microchip number like
// "900079000201552" contains "0" + "7" + eight more digits at offset 3, so the
// filter read it as an Australian landline and refused the save - measured on
// live: 1,046 of 19,356 dogs could not be saved at all, on a form with no phone
// field anywhere. The sibling rule below already carried this guard for exactly
// the same reason ("ids, upload timestamps"); this one was simply missed.
// A real number is never followed by more digits, so nothing genuine is lost.
// BUG-2767 - a phone number never starts in the MIDDLE of a run of digits: without the leading
// (?<!\d) a 15-digit microchip (981000300719291) was read as the 03 landline "0300719291" it
// happens to end with, and an image file name ("Screenshot_20220320-063631") as "0320-063631".
const AU_PHONE = /(?<!\d)(?:\+?61[\s.\-()]*|0)(?:[2-478])(?:[\s.\-()]*\d){8}(?!\d)/;
// BUG-791 — 1300/1800 business numbers ("1300 123 456") and the short
// six-digit 13-numbers ("13 11 14"): real Australian contact numbers that the
// pattern above misses because neither starts with 0 or +61. The trailing
// (?!\d) keeps both branches off longer digit runs (ids, upload timestamps —
// the same trap the removed bare-digit rule fell into), and the 13-number
// branch allows SPACES only between its digits: dots or dashes there would
// swallow short dates like "13.04.26".
const AU_SPECIAL_PHONE = /\b1[38]00(?:[\s.\-()]*\d){6}(?!\d)|\b13(?:\s*\d){4}(?!\d)/;
// BUG-791 — a local number with the area code left off ("9123 4567"). Real,
// but a bare pair of four-digit groups is far too often a measurement or two
// prices to flag on its own, so it must sit right after a word that offers it
// as a number to call. First digit 2-9 on purpose: a leading 0 is the
// area-code form AU_PHONE already owns, and it keeps "contact hours 0900 1700"
// out.
const CONTEXTUAL_LOCAL_PHONE =
  /\b(?:call|phone|ring|text|sms|dial|mob|mobile|ph|tel|telephone|number|contact|reach)\b[^\n\d]{0,20}\(?[2-9]\d{3}\)?[\s.\-]?\d{4}\b/i;
// A generic international number: a + and at least 9 further digits.
const INTERNATIONAL_PHONE = /\+\d(?:[\s.\-()]*\d){8,}/;
// ⚠️ There is deliberately NO "bare run of 9+ digits" rule.
// One was written and removed after testing against the real database: chat
// image messages are stored as `{"img":"21578_1714462839_28x1.jpeg",...}`, and
// the upload timestamp in that filename is a 10-digit run — so 36 of 400 real
// chat messages were flagged, which would have blocked image messages outright.
// It bought nothing either: every Australian number starts `0x` or `+61` and
// every international one starts `+`, so the two patterns above already cover
// them. A bare 10-digit number is far more often an id or a timestamp.

const DIGIT_WORDS = "(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|niner|double|triple)";
// Seven or more spelled-out digits in a row — "oh four one two, three four
// five". BUG-791 — was six, which flagged ordinary prose like "four one two
// three four five" (client-reported); a spelled Australian number has ten
// digits, so seven still catches even a heavily clipped one while leaving a
// counting sentence alone. Seven, not eight, because the spec's own example
// above has exactly seven digit words.
const SPELLED_PHONE = new RegExp(`(?:\\b${DIGIT_WORDS}\\b[\\s,.\\-]*){7,}`, "i");

// BUG-1953 - the domain half must be made of REAL labels. The obfuscation
// reader turns " at " into "@" so "name at example.com" is still caught, but it
// also turned an ordinary sentence into one: "out at home...haha..." became
// "out@home...haha", and the old pattern accepted "home...haha" as a domain
// because it allowed empty labels between the dots. Each label must now start
// and end with a letter or digit, which a run of full stops cannot do.
const EMAIL =
  /[a-z0-9._%+\-]+@[a-z0-9](?:[a-z0-9\-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9\-]*[a-z0-9])?)*\.[a-z]{2,24}/i;
// QC-05 - the bare "at" alternative carries the same guard as SPACED_AT: it is
// not the "@" of an address that has its own "@" a few characters on ("me at
// john.smith @ gmail.com" is the SPACED_EMAIL shape, not "me@john.smith").
// BUG-2765 - see SPACED_AT: a sentence's full stop (glued before, space after) is not a dot of
// an address, so '<word> at <word>. <Next>' no longer reads as one.
const OBFUSCATED_EMAIL =
  /[a-z0-9._%+\-]+\s*(?:\[\s*(?:at|@)\s*\]|\(\s*(?:at|@)\s*\)|\{\s*(?:at|@)\s*\}|<\s*(?:at|@)\s*>|\bat\b(?!\s*[a-z0-9._%+\-]*\s*@))\s*[a-z0-9][a-z0-9-]*(?:(?:\s*(?:\[\s*(?:dot|\.)\s*\]|\(\s*(?:dot|\.)\s*\)|\{\s*(?:dot|\.)\s*\}|<\s*(?:dot|\.)\s*>|\bdot\b)\s*|\s+\.\s*|\.(?!\s|$))[a-z0-9][a-z0-9-]*)+/i;

// ---------------------------------------------------------------------------
// Links, maps and coordinates
// ---------------------------------------------------------------------------

const MAP_HOSTS = [
  "maps.google",
  "google.com/maps",
  "goo.gl/maps",
  "maps.app.goo.gl",
  "maps.apple.com",
  "waze.com",
  "bing.com/maps",
  "openstreetmap.org",
  "osm.org",
  "mapbox.com",
  "what3words",
];

const URL_LIKE = /\b(?:https?:\/\/|www\.)\S+/i;
// A bare domain such as "example.com". The TLD list is deliberately the common
// ones: matching any two letters after a dot turns "e.g. something" and
// "Melbourne VIC 3000. Ring" into false positives.
const BARE_DOMAIN =
  /\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.(?:com|net|org|io|co|au|uk|us|info|biz|app|dev|me|ly|gl|nz)\b(?:\.[a-z]{2})?/i;

// QC-008: a full stop before a pronoun is not necessarily a domain. Keep
// actual .me/.us domains, including obfuscated ones, but recognise ordinary
// replies such as "Thanks. Me too." and "See you soon.Me and Rex will come".
// Require a sentence continuation and conversational context; URL/contact
// instructions and a path/query never qualify. Explicit schemes/www and
// emails are still checked independently. The mask uses this same decision.
function isSentenceBoundaryDomain(text, match, original) {
  // Spelled/bracketed dots are an explicit contact disguise, not punctuation.
  if (new RegExp(BRACKETED_DOT.source, "i").test(original) || new RegExp(SPACED_DOT.source, "i").test(original)) return false;
  if (!/\.(?:me|us)$/i.test(match[0])) return false;
  const start = Number(match.index);
  const following = text.slice(start + match[0].length);
  if (!/^\s+(?:too\b|neither\b|as\s+well\b|and\s+[a-z])/i.test(following)) return false;
  const prefix = text.slice(0, start).split(/[.!?\n]/).pop() || "";
  if (/\b(?:https?|www|url|link|site|website|webpage|domain|visit|browse|open|check|follow|contact|email|reach|use|using|tried|try|bought|buy|registered|register|registration|search|searching|found|recommend|recommended|download|downloaded|hosting|hosted|own|purchased|purchase|sell|selling|go\s+to|head\s+to)\b/i.test(prefix)) return false;
  const precedingWord = match[0].slice(0, match[0].lastIndexOf("."));
  return /^(?:thanks|thankyou|great|good|okay|ok|sure|yes|yep|no|same|agreed|fine|perfect|lovely|excellent|cheers|cool|soon|there|tomorrow|works)$/i.test(precedingWord);
}

function containsBareDomain(value, original) {
  const text = String(value ?? "");
  return [...text.matchAll(new RegExp(BARE_DOMAIN.source, "gi"))]
    .some((match) => !isSentenceBoundaryDomain(text, match, original));
}

// "-37.8136, 144.9631" and the labelled forms.
const COORD_PAIR = /-?\d{1,3}\.\d{3,}\s*[,;/]\s*-?\d{1,3}\.\d{3,}/;
const LABELLED_COORD = /\b(?:lat|latitude|lng|long|longitude)\b\s*[:=]?\s*-?\d{1,3}\.\d{3,}/i;

// ---------------------------------------------------------------------------
// Social / off-platform contact
// ---------------------------------------------------------------------------

const SOCIAL_PLATFORMS = [
  "whatsapp",
  "whats app",
  "telegram",
  "instagram",
  "insta",
  "snapchat",
  "messenger",
  "facebook",
  "wechat",
  "viber",
  "signal app",
  "tiktok",
  "twitter",
  "linkedin",
  "skype",
];

// BUG-1951 - a platform name is matched as a WORD, with the separators that
// hide it allowed BETWEEN its letters.
//
// The old check collapsed every separator out of the whole text and then asked
// whether the result CONTAINED the platform name. That reads across word
// boundaries: "in staffy" collapses to "instaffy", which contains "insta", so
// an ordinary dog description ("Fluent in staffy garble.") was refused as
// social media - and so would "installed", "instant", "in stages". Measured on
// live before this was written: 11 real dog descriptions refused this way.
//
// Requiring a word boundary at both ends keeps everything the collapsing was
// there to catch - "i n s t a", "insta.gram", "whats app" - and drops the
// accidental matches. "insta" inside "instagram" is covered by the full
// "instagram" entry, which matches with its own boundaries.
const SOCIAL_SEPARATOR_CLASS = "[\\s._\\-*+~|/\\\\]*";
const SOCIAL_PLATFORM_PATTERNS = SOCIAL_PLATFORMS.map(
  (platform) =>
    new RegExp(
      `\\b${platform
        .replace(/\s+/g, "")
        .split("")
        .map((character) => character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join(SOCIAL_SEPARATOR_CLASS)}\\b`,
      "i",
    ),
);

// "DM me", "text me on", "reach me at" — an instruction to move off-platform.
// ⚠️ Requires the off-platform intent, not just a friendly verb: "message me
// here" is normal and must stay allowed.
// BUG-791 — the trailing lookahead: when what follows "me on/at" is a NUMBER
// ("call me on 0412 345 678"), the sentence is a phone number, not a social
// handle, and the phone rules own it. Without this the user was told about
// social media when the actual problem was the number.
// BUG-1953 - ...and not when the place named IS this site. A host writing "you
// can message me via Sniffspace for up to 30 days" is telling the guest to stay
// here, which is exactly what this rule wants, and it was refused for saying so.
const ON_PLATFORM_DESTINATIONS =
  "(?:sniffspace|sniff\\s*space|here|this\\s+(?:site|app|platform|chat)|the\\s+(?:site|app|platform|chat))";
const OFF_PLATFORM_INTENT = new RegExp(
  `\\b(?:dm|pm)\\s+me\\b|\\b(?:message|msg|text|call|contact|reach|find|add)\\s+me\\s+(?:on|at|via|through)\\b(?!\\s*\\(?\\+?\\d)(?!\\s*${ON_PLATFORM_DESTINATIONS}\\b)`,
  "i",
);

// ---------------------------------------------------------------------------
// Street addresses
// ---------------------------------------------------------------------------

const STREET_TYPES =
  "(?:st|street|rd|road|ave|avenue|dr|drive|ct|court|cres|crescent|pl|place|lane|ln|way|hwy|highway|pde|parade|tce|terrace|cl|close|blvd|boulevard|esp|esplanade|grove|gr)";
// "12 Example Street", "12A Example Rd", "Unit 4/12 Example Street".
//
// ⚠️ The whitespace after the number is REQUIRED (`\s+`, not `\s*`), and that
// is not cosmetic. With `\s*` a real review reading "only approx 40min drive
// from Brisbane" matched as a street address: "40" + "min" + "drive", where
// "drive" is a street type. A house number is always its own word.
// BUG-1951 - "10 minutes drive from Wollongong", "5 mins drive", "1 hour
// drive", "a 5 minute drive out of town", "10 month old St. Bernard" and
// "50m down the road" were every one of them refused as an exact street
// address, because a DURATION or a DISTANCE in front of an ordinary word
// reads exactly like a house number in front of a street name - and "drive"
// and "road" are plain English as well as street types. Measured on live: 9
// of the 15 address refusals across spaces, reviews and dog profiles were
// this, and every one was an ordinary sentence its owner could not save.
//
// Two guards, both narrow:
//   * the word after the number may not be a unit of time or distance;
//   * a unit stuck to the number itself ("50m", "10km") is not a house
//     number, while a real unit suffix ("12A Example St") still is.
// Everything the rule exists for still refuses: "15 Kuiper Street",
// "172 Ballinger Road", "2 San Remo Place", "20 Merchant Drive",
// "18 Harvest Terrace", "Unit 4/12 Example Street".
const ADDRESS_UNIT_WORDS =
  "(?:m|km|mi|cm|metre|metres|meter|meters|kilometre|kilometres|kilometer|kilometers|min|mins|minute|minutes|hr|hrs|hour|hours|sec|secs|second|seconds|day|days|week|weeks|month|months|year|years|old)";
// BUG-1953 - a street name is a NAME. Without this, "5 as I drive" (a real chat
// message: "...5 as I drive...") read as a house number followed by a street:
// number, two ordinary words, and "drive". Excluding the everyday joining words
// - and requiring at least two letters, so a stray "I" cannot be a street name -
// leaves every real address matching, "12 The Avenue" included.
const ADDRESS_FILLER_WORDS =
  "(?:as|at|in|on|of|to|is|it|i|a|an|and|or|my|we|us|you|your|me|be|by|so|if|do|no|up|out|for)";
const ADDRESS_WORD = `(?!(?:${ADDRESS_UNIT_WORDS}|${ADDRESS_FILLER_WORDS})\\b)[a-z][a-z'\\-]+`;
const STREET_ADDRESS = new RegExp(
  `\\b\\d+(?:(?![mk]\\b)[a-z])?(?:\\s*/\\s*\\d+[a-z]?)?\\s+${ADDRESS_WORD}(?:\\s+${ADDRESS_WORD})?\\s+${STREET_TYPES}\\b`,
  "i",
);
// "Unit 4", "Apt 12", "Flat 3B" on its own.
const UNIT_NUMBER = /\b(?:unit|apt|apartment|flat|suite|lot)\s*#?\s*\d+[a-z]?\b/i;

// ---------------------------------------------------------------------------
// Abusive language
// ---------------------------------------------------------------------------

// Kept short and unambiguous on purpose. A long list invites false positives
// (the Scunthorpe problem), so each entry is matched as a WHOLE word against
// the de-obfuscated text, never as a substring.
const ABUSIVE_WORDS = [
  "fuck",
  "shit",
  // BUG-1951 (owner decision 2026-09-12) - "bitch" is NOT on this list.
  // Sniffspace is a dog site, and it is the ordinary word for a female dog:
  // three live dog profiles could not be saved because of it ("Elderly Borzoi
  // bitch", "Finnish Lapphund bitch cream", "Chocolate and white bitch
  // desexed"). Every other term here stays, and a real insult aimed at a person
  // is still caught by the threat phrases below.
  "bastard",
  "cunt",
  "asshole",
  "dickhead",
  "motherfucker",
  "slut",
  "whore",
  "retard",
  "faggot",
  "nigger",
  "rape",
  "wanker",
  "prick",
  "twat",
  // QC-03 (Senior QC 2026-09-24) - the list matched WHOLE words only, so
  // "fucking", "shitty", "bullshit" and the Australian "arsehole" walked past
  // it while "fuck" and "shit" were refused. Inflections are listed one by
  // one, never as an open-ended stem: a dog site has "shitzu" (the common
  // misspelling of Shih Tzu) and "bitch" (BUG-1951), and a stem would refuse
  // them again. "retarded" and "arse" are deliberately NOT here - both have
  // ordinary uses in dog descriptions and casual Australian speech.
  "fucking",
  "fuckin",
  "fucker",
  "fuckers",
  "fucked",
  "fucks",
  "motherfuckers",
  "shits",
  "shitty",
  "shithead",
  "shitheads",
  "bullshit",
  "shite",
  "arsehole",
  "arseholes",
  "assholes",
  "bastards",
  "cunts",
  "dickheads",
  "sluts",
  "whores",
  "faggots",
  "wankers",
  "pricks",
  "twats",
];

const THREAT_PHRASES = [
  "kill you",
  "kill u",
  "hurt you",
  "beat you up",
  "find you and",
  "watch your back",
];

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

/** Category ids, so callers can act on WHAT was found rather than re-testing. */
const CATEGORIES = {
  PHONE: "phone",
  EMAIL: "email",
  ADDRESS: "address",
  COORDINATES: "coordinates",
  MAP_LINK: "map_link",
  URL: "url",
  SOCIAL: "social",
  ABUSE: "abuse",
};

// Separators a word may be broken up with: "f u c k", "s-h-i-t", "b.i.t.c.h".
const WORD_BREAKERS = "[\\s._\\-*+~|/\\\\]*";

/**
 * A pattern matching `word` with optional separators between its letters,
 * anchored on word boundaries at both ends.
 *
 * ⚠️ The boundaries are the whole point. The first version collapsed the
 * separators out of the text and then did a substring check, which flagged
 * "Scunthorpe", "classic" and "assessment" — the textbook false-positive trap,
 * and one my own comment had warned about two lines earlier. With `\b` in
 * front, the "c" in "scunthorpe" is preceded by a letter so it cannot match,
 * while "c u n t" still does.
 */
function buildObfuscatedWordPattern(word) {
  return new RegExp(`\\b${word.split("").join(WORD_BREAKERS)}\\b`, "i");
}

const ABUSIVE_PATTERNS = ABUSIVE_WORDS.map(buildObfuscatedWordPattern);

// BUG-1951 (owner decision 2026-09-12) - "bitch" left the word list above
// because on a DOG site it is the ordinary term for a female dog, and three
// real dog profiles could not be saved because of it ("Elderly Borzoi bitch",
// "Finnish Lapphund bitch cream"). Aimed at a PERSON it is still an insult, and
// still refused: this pattern needs the address to be there in the sentence.
// Matched against the leet-folded text, so "b1tch" is the same word.
const BITCH_AS_INSULT =
  /\b(?:you(?:\s*(?:'?re|are|r))?|ur|son\s+of\s+a|stupid|dumb|dirty|filthy|lazy|fucking|fuckin|little)\s+(?:a\s+|an\s+|the\s+)?bitch(?:es)?\b|\bbitch(?:es)?\s+(?:off|please)\b/i;

function containsAbusiveLanguage(value) {
  // BUG-2352 (deep go-live QC A08) - the contact rules already read a
  // full-width or otherwise disguised character as its plain twin
  // (normaliseForDetection), but the abuse rules were handed the RAW text, so a
  // blocked word typed on a CJK-mode keyboard or split with an invisible
  // zero-width character walked straight past them. Same folding here, plus the
  // invisible separators removed, all for detection only - the stored text is
  // never rewritten.
  const folded = foldLeetSpeak(String(value ?? "").normalize("NFKC").replace(/[\u200B-\u200D\u2060\uFEFF]/g, "").toLowerCase());

  if (ABUSIVE_PATTERNS.some((pattern) => pattern.test(folded))) return true;

  if (BITCH_AS_INSULT.test(folded)) return true;

  return THREAT_PHRASES.some((phrase) => folded.includes(phrase));
}

/**
 * Every restricted category found in a piece of text.
 *
 * Returns an array so a caller can report all of them at once rather than
 * making the user fix one thing, resubmit, and be told about the next.
 */
function detectRestrictedContent(value) {
  const raw = String(value ?? "");

  if (!raw.trim()) {
    return [];
  }

  const text = normaliseForDetection(raw);
  const found = new Set();

  if (EMAIL.test(text)) found.add(CATEGORIES.EMAIL);

  if (
    AU_PHONE.test(text) ||
    AU_SPECIAL_PHONE.test(text) ||
    CONTEXTUAL_LOCAL_PHONE.test(text) ||
    INTERNATIONAL_PHONE.test(text) ||
    SPELLED_PHONE.test(text)
  ) {
    found.add(CATEGORIES.PHONE);
  }

  if (COORD_PAIR.test(text) || LABELLED_COORD.test(text)) found.add(CATEGORIES.COORDINATES);

  const collapsedForHosts = text.replace(/\s+/g, "");
  if (MAP_HOSTS.some((host) => collapsedForHosts.includes(host.replace(/\s+/g, "")))) {
    found.add(CATEGORIES.MAP_LINK);
  }

  // A URL is only reported when it is not already reported as a map link, so a
  // Google Maps link is named as what it is.
  if (!found.has(CATEGORIES.MAP_LINK) && (URL_LIKE.test(text) || containsBareDomain(text, raw))) {
    // An email address already matched the bare-domain shape; do not double-report.
    if (!found.has(CATEGORIES.EMAIL)) found.add(CATEGORIES.URL);
  }
  if (STREET_ADDRESS.test(text) || UNIT_NUMBER.test(text)) found.add(CATEGORIES.ADDRESS);

  if (SOCIAL_PLATFORM_PATTERNS.some((pattern) => pattern.test(text))) {
    found.add(CATEGORIES.SOCIAL);
  }

  if (OFF_PLATFORM_INTENT.test(text)) found.add(CATEGORIES.SOCIAL);

  if (containsAbusiveLanguage(raw)) found.add(CATEGORIES.ABUSE);

  // Placed LAST on purpose: the social-handle check runs after the URL check,
  // and "INSTA @ella.tank.americanstaffy" must be reported as a HANDLE, not
  // tightened into an "email" before the handle check has had its turn.
  // BUG-2105 - "me @ example . com" and "w w w . example . com" walked past
  // every rule above. Tighten ONLY the whitespace touching a dot or an @
  // between word characters, and collapse a spaced-out "w w w ." - never a
  // whole-sentence squeeze, which glues words together, kills the word
  // boundaries the URL patterns rely on, and turned an Instagram handle with
  // dots into an "email" (the first version of this fix did exactly that and
  // broke the BUG-1951 pin). Run ONLY when nothing was found: a message that
  // is already refused keeps its category. Proven to change the verdict on 0
  // of the 126 sentences in the two privacy test files.
  if (found.size === 0) {
    const tightened = text
      .replace(/\b(w)\s+(w)\s+(w)\s*\./gi, "www.")
      .replace(/(\w)\s*([.@])\s*(?=\w)/g, "$1$2");
    if (tightened !== text) {
      if (EMAIL.test(tightened)) found.add(CATEGORIES.EMAIL);
      else if (URL_LIKE.test(tightened) || containsBareDomain(tightened, raw)) found.add(CATEGORIES.URL);
    }
  }

  return [...found];
}

// The long wording from the spec. Kept for places with room to explain — a
// dialog or a page-level notice — but NOT used inline against a field, where a
// four-line paragraph under a text box reads as an error page, not as help.
const PRIVACY_MESSAGE =
  "Private information isn't allowed. For your privacy and safety, please don't share phone numbers, email addresses, exact addresses, map links, private locations, social media details, or other personal information.";
const ABUSE_MESSAGE = "Please update your content. Abusive or inappropriate language is not allowed.";

// CHANGE-751 — what a user actually sees beside the field they are typing in.
//
// Short, and each one names the thing to remove. "Private information isn't
// allowed" leaves someone staring at a paragraph of text trying to work out
// which part of their sentence is the problem; "Please remove the phone number"
// tells them in four words.
const FIELD_MESSAGES = {
  [CATEGORIES.PHONE]: "Please remove the phone number — contact details can't be shared here.",
  [CATEGORIES.EMAIL]: "Please remove the email address — contact details can't be shared here.",
  [CATEGORIES.ADDRESS]: "Please remove the street address — exact locations can't be shared here.",
  [CATEGORIES.COORDINATES]: "Please remove the GPS coordinates — exact locations can't be shared here.",
  [CATEGORIES.MAP_LINK]: "Please remove the map link — exact locations can't be shared here.",
  [CATEGORIES.URL]: "Please remove the link — external links aren't allowed here.",
  [CATEGORIES.SOCIAL]: "Please keep contact on Sniffspace — social media and outside contact details aren't allowed.",
  [CATEGORIES.ABUSE]: "Please reword this — offensive or abusive language isn't allowed.",
};

/**
 * `null` when the text may be saved, otherwise the message to show.
 *
 * Abuse takes precedence in the wording: being told about "private information"
 * when the actual problem was swearing reads as a system that has not
 * understood you.
 */
function getRestrictedContentMessage(value) {
  const categories = detectRestrictedContent(value);

  if (!categories.length) return null;
  if (categories.includes(CATEGORIES.ABUSE)) return FIELD_MESSAGES[CATEGORIES.ABUSE];

  // The first category found, in the order the checks ran — so the message
  // names one concrete thing rather than listing everything it could have been.
  return FIELD_MESSAGES[categories[0]] ?? PRIVACY_MESSAGE;
}

// ---------------------------------------------------------------------------
// Masking, for data that is already in the database
// ---------------------------------------------------------------------------

const MASKS = {
  [CATEGORIES.EMAIL]: "***@***",
  [CATEGORIES.PHONE]: "********",
  [CATEGORIES.MAP_LINK]: "[location link hidden]",
  [CATEGORIES.URL]: "[link hidden]",
  [CATEGORIES.COORDINATES]: "[location hidden]",
  [CATEGORIES.ADDRESS]: "[address hidden]",
};

function maskPhoneMatch(value) {
  const digits = String(value ?? "").match(/\d/g) ?? [];

  if (digits.length < 2) return MASKS[CATEGORIES.PHONE];

  return `********${digits.slice(-2).join("")}`;
}

/**
 * Replaces restricted details in text that is ALREADY saved, for guest-facing
 * output.
 *
 * ⚠️ Masking, not rejecting: the spec is explicit that old rows must not be
 * rewritten or deleted. The stored value stays exactly as it is; only what a
 * guest is shown changes.
 *
 * Order matters — emails and map links are matched before the looser URL and
 * digit-run patterns, so each is replaced by the label that names it.
 */
/**
 * BUG-2353 (deep go-live QC A09) - masking used to run its patterns on the RAW
 * text while detection ran on the normalised copy, so a legacy row holding a
 * full-width mobile number, "owner @ example . com" or a bare domain was
 * refused on save yet shown unmasked on output. The mask now searches the same
 * normalised text detection sees and maps every match back to the span of
 * ORIGINAL characters it came from, so only those characters are replaced and
 * the stored value is never rewritten.
 *
 * `spans[i]` is the [start, end) range of raw characters that produced
 * normalised character i - a run of raw characters that folded to one
 * (a bracketed "[at]") maps that one character back to the whole run.
 */
function normaliseWithSpans(value) {
  const raw = String(value ?? "");
  let text = "";
  let spans = [];
  for (let index = 0; index < raw.length; index += 1) {
    const folded = raw[index].normalize("NFKC").replace(/\u3000/g, " ").replace(INVISIBLE_CHARACTERS, "").toLowerCase();
    for (const character of folded) {
      text += character;
      spans.push([index, index + 1]);
    }
  }
  const folds = [
    { pattern: BRACKETED_AT, replacement: "@" },
    { pattern: BRACKETED_DOT, replacement: "." },
    { pattern: SPACED_AT, replacement: "@" },
    { pattern: SPACED_DOT, replacement: "." },
  ];
  for (const fold of folds) {
    const { pattern, replacement } = fold;
    let rebuilt = "";
    const rebuiltSpans = [];
    let cursor = 0;
    for (const match of text.matchAll(pattern)) {
      const start = Number(match.index);
      const end = start + match[0].length;
      if (end <= start) continue;
      rebuilt += text.slice(cursor, start);
      for (let index = cursor; index < start; index += 1) rebuiltSpans.push(spans[index]);
      rebuilt += replacement;
      rebuiltSpans.push([spans[start][0], spans[end - 1][1]]);
      cursor = end;
    }
    rebuilt += text.slice(cursor);
    for (let index = cursor; index < text.length; index += 1) rebuiltSpans.push(spans[index]);
    text = rebuilt;
    spans = rebuiltSpans;
  }
  // QC-06 - the same one-for-one fold detection sees; the span map is unaffected.
  text = foldDigitLookalikes(text);
  return { raw, text, spans };
}

/** The mask patterns in precedence order, each with how its match is replaced. */
// An email typed with spaces around its "@" and dots ("owner @ example . com")
// - detection reaches it through its tightening step; the mask needs the shape
// spelled out so only that span goes. The same tightening would also refuse
// the text on save, so nothing is masked here that could be saved today.
const SPACED_EMAIL =
  /[a-z0-9._%+\-]+\s*@\s*[a-z0-9](?:[a-z0-9\-]*[a-z0-9])?(?:\s*\.\s*[a-z0-9](?:[a-z0-9\-]*[a-z0-9])?)*\s*\.\s*[a-z]{2,24}/i;

/** A mask rule: which text, what it becomes, and (optionally) which PART of the match is replaced. */
function maskRule(pattern, replaceWith, subPattern) {
  return { pattern, replaceWith, subPattern: subPattern || null };
}
/** A rule whose whole match becomes the label for its category. */
function labelRule(pattern, word) {
  return maskRule(pattern, (value) => MASKS[word], null);
}
function maskRules() {
  const mapHosts = MAP_HOSTS.map((host) => new RegExp(`\\S*${host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\S*`, "gi"));
  // Precedence order: a span claimed by an earlier rule is left to it.
  return [
    labelRule(new RegExp(EMAIL.source, "gi"), CATEGORIES.EMAIL),
    labelRule(new RegExp(OBFUSCATED_EMAIL.source, "gi"), CATEGORIES.EMAIL),
    labelRule(new RegExp(SPACED_EMAIL.source, "gi"), CATEGORIES.EMAIL),
    ...mapHosts.map((pattern) => labelRule(pattern, CATEGORIES.MAP_LINK)),
    labelRule(new RegExp(URL_LIKE.source, "gi"), CATEGORIES.URL),
    labelRule(new RegExp(BARE_DOMAIN.source, "gi"), CATEGORIES.URL),
    labelRule(new RegExp(COORD_PAIR.source, "g"), CATEGORIES.COORDINATES),
    labelRule(new RegExp(LABELLED_COORD.source, "gi"), CATEGORIES.COORDINATES),
    maskRule(new RegExp(AU_PHONE.source, "g"), (value) => maskPhoneMatch(value), null),
    maskRule(new RegExp(AU_SPECIAL_PHONE.source, "g"), (value) => maskPhoneMatch(value), null),
    // only the digits of "call me on 9123 4567" are replaced; the words stay as typed
    maskRule(new RegExp(CONTEXTUAL_LOCAL_PHONE.source, "gi"), (value) => maskPhoneMatch(value), /\(?[2-9]\d{3}\)?[\s.\-]?\d{4}\b/),
    maskRule(new RegExp(INTERNATIONAL_PHONE.source, "g"), (value) => maskPhoneMatch(value), null),
    labelRule(new RegExp(SPELLED_PHONE.source, "gi"), CATEGORIES.PHONE),
    labelRule(new RegExp(STREET_ADDRESS.source, "gi"), CATEGORIES.ADDRESS),
  ];
}

/**
 * Replaces restricted details in text that is ALREADY saved, for guest-facing
 * output.
 *
 * Masking, not rejecting: the spec is explicit that old rows must not be
 * rewritten or deleted. The stored value stays exactly as it is; only what a
 * guest is shown changes. Order matters - emails and map links are matched
 * before the looser URL and digit-run patterns, so each is replaced by the
 * label that names it; a span already claimed by an earlier rule is left to it.
 */
function maskRestrictedContent(value) {
  const { raw, text, spans } = normaliseWithSpans(value);

  if (!raw.trim()) return raw;

  const claimed = new Array(text.length).fill(false);
  const replacements = [];
  for (const rule of maskRules()) {
    for (const match of text.matchAll(rule.pattern)) {
      if (rule.pattern.source === BARE_DOMAIN.source && isSentenceBoundaryDomain(text, match, raw)) continue;
      let start = Number(match.index);
      let end = start + match[0].length;
      let matched = match[0];
      if (rule.subPattern) {
        const inner = matched.match(rule.subPattern);
        if (!inner) continue;
        start += Number(inner.index);
        matched = inner[0];
        end = start + matched.length;
      }
      if (end <= start) continue;
      let free = true;
      for (let index = start; index < end; index += 1) if (claimed[index]) { free = false; break; }
      if (!free) continue;
      for (let index = start; index < end; index += 1) claimed[index] = true;
      replacements.push({ start: spans[start][0], end: spans[end - 1][1], text: rule.replaceWith(matched) });
    }
  }
  // right to left, so an earlier replacement never shifts a later span
  replacements.sort((left, right) => right.start - left.start);

  let masked = raw;
  for (const replacement of replacements) {
    masked = masked.slice(0, replacement.start) + replacement.text + masked.slice(replacement.end);
  }
  return masked;
}

module.exports = {
  CATEGORIES,
  PRIVACY_MESSAGE,
  ABUSE_MESSAGE,
  FIELD_MESSAGES,
  normaliseForDetection,
  detectRestrictedContent,
  getRestrictedContentMessage,
  maskRestrictedContent,
  containsAbusiveLanguage,
};
