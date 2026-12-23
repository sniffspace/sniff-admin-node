// Editing a space the app's way (sniff-node space.helper updateSpaceHelper), by an admin:
//
//  - the app's per-space lock, so the host and an admin never save one space at once;
//  - the app's choices: fencing / fence type / fence height / size unit from the
//    lookup table (an UNCHANGED old value is kept even when today's list would
//    refuse it - "Wore", a blank fencing, height 0 - so an old listing can always
//    be saved), activities / amenities / things to consider by lookup id,
//    fence height 3-7 ft, max booking time 30 min - 4 h, time between bookings
//    15 or 30 min, max dogs from the configured minimum;
//  - the app's privacy rules on every free-text field (no phone numbers, emails,
//    links or abuse in a listing) - the copied rules file, pinned to the app's;
//  - on a published space a required field cannot be emptied, and the photo list
//    cannot drop below the minimum (when the photos are changed);
//  - photos: the list may only hold the space's own photos or photos uploaded
//    for this host here, in order, the first is the cover; removed photos of the
//    host's own folder are deleted from S3 after the save;
//  - only what changed is written; both logs keep the full before / after;
//  - afterwards: the public counts per state and activity, and live_date when a
//    calendared published space has none. Nothing is sent to anyone.
const crypto = require("crypto");
const { sequelize } = require("../../bootstrap/database");
const lockHelper = require("../../helpers/lock.helper");
const { siteNow } = require("../../helpers/clock.helper");
const { insertIdOf } = require("../finance/finance.helper");
const { getRestrictedContentMessage } = require("../../helpers/privacyContent.rules");
const log = require("../../helpers/log.helper");
const { plainWords } = require("../../middlewares/validate.middleware");
const s3 = require("../../services/s3.service");
const { identity } = require("../../services/identity.service");
const { readListingLimits } = require("../site-config/site-config.store");
/* Called through the module, so a test can stand in for one step. */
const manage = require("./spaces.manage");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });
const busyText = "This space is being changed right now, by the host or another admin. Try again in a moment.";

const intEnv = (name, fallback, ceiling) => {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 && n <= ceiling ? n : fallback;
};
/* Deployment fallbacks stay within the form schema's hard limits. */
const RULES = Object.freeze({
  photoMin: () => intEnv("SPACE_PHOTO_MIN_COUNT", 6, 20),
  photoMax: () => intEnv("SPACE_PHOTO_MAX_COUNT", 20, 20),
  maxDogsMin: () => intEnv("SPACE_MAX_DOGS_MIN", 2, 99),
});

/**
 * Resolves the current public thresholds once per form or save, including older installations.
 *
 * @returns {Promise<object>} The photo range and minimum dog capacity for the space editor.
 */
async function listingRules() {
  const settings = await readListingLimits();
  const min = RULES.photoMin();
  const max = RULES.photoMax();
  const fallback = min <= max ? [min, max] : [6, 20];
  const photoMin = settings.space_photo_min_count ?? fallback[0];
  const photoMax = settings.space_photo_max_count ?? fallback[1];
  // A partial configuration can conflict with the deployment's other limit.
  const [photo_min, photo_max] = photoMin <= photoMax ? [photoMin, photoMax] : fallback;
  return {
    photo_min,
    photo_max,
    max_dogs_min: settings.space_max_dogs_min ?? RULES.maxDogsMin(),
  };
}

/* The app's option lists (create-new-space.tsx), as stored. */
const BOOKING_TIMES = Object.freeze([
  { value: "0.5", label: "30 min" },
  { value: "0.75", label: "45 min" },
  { value: "1", label: "1 hour" },
  { value: "2", label: "2 hours" },
  { value: "3", label: "3 hours" },
  { value: "4", label: "4 hours" },
]);
const GAPS = Object.freeze([
  { value: 15, label: "15 min" },
  { value: 30, label: "30 min" },
]);
const SIZE_UNITS = Object.freeze([
  { value: "1", label: "Square metre(s)" },
  { value: "2", label: "Acre(s)" },
  { value: "3", label: "Hectare(s)" },
]);
const DOG_SIZES = Object.freeze([
  { value: 1, label: "Small (2-7kg)" },
  { value: 2, label: "Medium (8-11kg)" },
  { value: 3, label: "Intermediate (12-27kg)" },
  { value: 4, label: "Large (28-36kg)" },
  { value: 5, label: "X-Large (37+kg)" },
]);
const FENCE_HEIGHTS = Object.freeze([3, 4, 5, 6, 7]);

/* Columns the form owns, in the order the log lists them. */
const TEXT_COLUMNS = ["name", "shortdesc", "longdesc", "address", "flatNumber", "streetNumber", "streetName", "streetType", "country", "addresstype", "suburb", "state", "postcode", "spacesizeunit", "fencing", "fencingtype", "escape_proof", "propertyotherpetsdetails", "propertypeopledetails", "suranimalsdetails", "surpeopledetails", "accessinstructions", "booking_instruction", "timeperbooking"];
const NUMBER_COLUMNS = ["latitude", "longitude", "spacesize", "fencingheight", "hourrate", "additional_price", "maxdogs", "gap_between_bookings", "advance_booking_hours"];
const FLAG_COLUMNS = ["propertyotherpets", "propertyotherpetsvisibility", "propertypeople", "propertypeoplevisibility", "suranimals", "surpeople", "contactlessentry", "host_notification"];
const ID_COLUMNS = ["activities", "amenities", "thingstoconsider"];
/* Free text the privacy rules read (addresses are exempt, as in the app). */
const PRIVACY_FIELDS = Object.freeze({
  name: "Space name",
  shortdesc: "Short description",
  longdesc: "Long description",
  escape_proof: "Fencing comment",
  propertyotherpetsdetails: "Pet details",
  propertypeopledetails: "People details",
  suranimalsdetails: "Surrounding animals details",
  surpeopledetails: "Surrounding people details",
  accessinstructions: "Access instructions",
  booking_instruction: "Booking instructions",
});
/* Required once a space is published (the app's publish check); an old blank may stay blank, it cannot be made blank. */
const REQUIRED_WHEN_PUBLISHED = Object.freeze({
  name: "a name",
  address: "an address",
  postcode: "a postcode",
  shortdesc: "a short description",
  longdesc: "a long description",
  spacesize: "a space size",
  fencing: "a type of fencing",
  fencingheight: "a fence height",
  hourrate: "the price per hour",
  additional_price: "the price for an additional dog",
  timeperbooking: "the max time per single booking",
});

const { storedList, idList } = require('./spaces.stored');
const urlList = value => storedList(value).filter(url => typeof url === 'string' && url.trim());
const ruleList = value => storedList(value).filter(rule => typeof rule === 'string' && rule.trim());
const numberOrNull = (v) => (v === null || v === undefined || v === "" ? null : Number(v));
const sameNumber = (a, b) => (a === null || a === undefined || a === "" ? null : Number(a)) === (b === null || b === undefined || b === "" ? null : Number(b));

const lookups = async () => {
  const [rows] = await sequelize.query(
    "SELECT id, lookuptype, lookupvalue FROM dtm_lookup WHERE lookuptype IN ('spaces-suitable', 'spaces-amenities', 'spaces-things-consider', 'spaces-fencing', 'spaces-fence-type', 'address-street-type') ORDER BY COALESCE(sort_order, id)",
  );
  const of = (type) => rows.filter((r) => r.lookuptype === type).map((r) => ({ value: Number(r.id), label: String(r.lookupvalue).trim() }));
  return {
    activities: of("spaces-suitable"),
    amenities: of("spaces-amenities"),
    thingstoconsider: of("spaces-things-consider"),
    fencing: of("spaces-fencing").map((o) => o.label).filter((l) => l && l.length <= 20),
    fencingtype: of("spaces-fence-type").map((o) => o.label).filter(Boolean),
    streetTypes: of("address-street-type").map((o) => o.label).filter(Boolean),
  };
};

/* The space's photos as pairs, from the column the app reads (aws first, else the old list). */
const photoPairs = (s) => {
  const mains = urlList(s.photourls_aws).length ? urlList(s.photourls_aws) : urlList(s.photourls);
  const thumbs = urlList(s.photourls_aws).length ? urlList(s.photothumb_aws) : urlList(s.photothumb);
  return mains.map((main, i) => ({ main, thumb: thumbs[i] || "" }));
};

const flagOf = (v) => (v === null || v === undefined || v === "" ? null : Number(v) === 1 ? 1 : 0);
const formOf = (s) => ({
  name: s.name || "",
  shortdesc: s.shortdesc || "",
  longdesc: s.longdesc || "",
  address: s.address || "",
  flatNumber: s.flatNumber || "",
  streetNumber: s.streetNumber || "",
  streetName: s.streetName || "",
  streetType: s.streetType || "",
  country: s.country || "",
  addresstype: s.addresstype || "",
  suburb: s.suburb || "",
  state: String(s.state || "").trim().toUpperCase(),
  postcode: String(s.postcode || "").trim(),
  latitude: numberOrNull(s.latitude),
  longitude: numberOrNull(s.longitude),
  spacesize: numberOrNull(s.spacesize),
  spacesizeunit: String(s.spacesizeunit ?? "").trim(),
  fencing: s.fencing || "",
  fencingtype: s.fencingtype || "",
  fencingheight: numberOrNull(s.fencingheight),
  escape_proof: s.escape_proof || "",
  dog_size: String(s.dog_size || "")
    .split(",")
    .map((x) => Number(x.trim()))
    .filter((n) => n >= 1 && n <= 5),
  activities: idList(s.activities),
  amenities: idList(s.amenities),
  thingstoconsider: idList(s.thingstoconsider),
  space_rules: ruleList(s.space_rules),
  propertyotherpets: flagOf(s.propertyotherpets),
  propertyotherpetsvisibility: flagOf(s.propertyotherpetsvisibility),
  propertyotherpetsdetails: s.propertyotherpetsdetails || "",
  propertypeople: flagOf(s.propertypeople),
  propertypeoplevisibility: flagOf(s.propertypeoplevisibility),
  propertypeopledetails: s.propertypeopledetails || "",
  suranimals: flagOf(s.suranimals),
  suranimalsdetails: s.suranimalsdetails || "",
  surpeople: flagOf(s.surpeople),
  surpeopledetails: s.surpeopledetails || "",
  contactlessentry: flagOf(s.contactlessentry),
  accessinstructions: s.accessinstructions || "",
  booking_instruction: s.booking_instruction || "",
  hourrate: numberOrNull(s.hourrate),
  additional_price: numberOrNull(s.additional_price),
  maxdogs: numberOrNull(s.maxdogs),
  timeperbooking: String(s.timeperbooking ?? "").trim(),
  gap_between_bookings: numberOrNull(s.gap_between_bookings),
  advance_booking_hours: numberOrNull(s.advance_booking_hours),
  host_notification: flagOf(s.host_notification),
  photos: photoPairs(s),
});

const newData = async () => {
  const [opts, rules] = await Promise.all([lookups(), listingRules()]);
  return ok("New space", "space_edit", {
    id: 0, space_no: null, host: null, isdraft: true,
    values: { ...formOf({}), country: "AU", addresstype: "default", additional_price: 0, maxdogs: rules.max_dogs_min, timeperbooking: "1", gap_between_bookings: 15, host_notification: 0, advance_booking_hours: 0 },
    options: { ...opts, fenceheight: FENCE_HEIGHTS.map((h) => ({ value: h, label: `${h} feet` })), spacesizeunit: SIZE_UNITS, dog_size: DOG_SIZES, timeperbooking: BOOKING_TIMES, gap_between_bookings: GAPS, state: ["NSW", "VIC", "QLD", "WA", "SA", "TAS", "ACT", "NT"] },
    rules, updated: null,
  });
};

/** Everything the edit page needs: the values as stored and the app's choices. */
const editData = async (id, revealed = false) => {
  const s = await manage.loadSpace(id);
  if (!s || s.is_deleted) return fail(404, "not_found", "That space does not exist.");
  /* CHANGE-2820 - hidden: the sign-in store is not asked; the main table's masked surname is shown. */
  const [opts, rules, lookup] = await Promise.all([lookups(), listingRules(), revealed ? identity.lookup([s.userid], { exact: true }) : Promise.resolve(null)]);
  const real = revealed && lookup && lookup.ok ? lookup.byId.get(Number(s.userid)) : null;
  const [[host]] = await sequelize.query("SELECT firstname, lastname FROM dtm_user WHERE id = :id", { replacements: { id: s.userid || 0 } }).catch(() => [[null]]);
  return ok("Space for editing", "space_edit", {
    id: Number(s.id),
    space_no: s.space_id ? Number(s.space_id) : null,
    host: s.userid ? { id: Number(s.userid), name: [host && host.firstname, revealed ? real && real.lastname : host && host.lastname].filter(Boolean).join(" ") || `Customer ${s.userid}` } : null,
    isdraft: Number(s.isdraft) === 1,
    values: formOf(s),
    options: {
      ...opts,
      fenceheight: FENCE_HEIGHTS.map((h) => ({ value: h, label: `${h} feet` })),
      spacesizeunit: SIZE_UNITS,
      dog_size: DOG_SIZES,
      timeperbooking: BOOKING_TIMES,
      gap_between_bookings: GAPS,
      state: ["NSW", "VIC", "QLD", "WA", "SA", "TAS", "ACT", "NT"],
    },
    rules,
    updated: s.updated_date || null,
  });
};

/* A choice is valid if it is one of today's options, or it is the unchanged stored value. */
const choice = (incoming, stored, allowed, { exact = false } = {}) => {
  const value = typeof incoming === "string" ? incoming.trim() : incoming;
  const old = typeof stored === "string" ? String(stored).trim() : stored;
  if (value === old || (value === "" && (old === null || old === undefined || old === ""))) return { ok: true, value: stored };
  if (exact) {
    const hit = allowed.find((a) => String(a) === String(value));
    return hit !== undefined ? { ok: true, value: hit } : { ok: false };
  }
  /* Case-insensitive, the authoritative label is stored (the app's fencing rule). */
  const key = String(value).replace(/\s+/g, " ").toLowerCase();
  const hit = allowed.find((a) => String(a).replace(/\s+/g, " ").toLowerCase() === key);
  return hit !== undefined ? { ok: true, value: hit } : { ok: false };
};

const ourFolderUrl = (u, hostId) => {
  const bucket = process.env.AWS_S3_BUCKET;
  const region = process.env.AWS_REGION;
  if (!bucket || !region || !hostId) return false;
  const key = s3.keyFromUrl(u, bucket, region);
  return Boolean(key) && key.startsWith(`${hostId}/space/`);
};

/**
 * Checks the form against the current listing rules and any existing stored values.
 *
 * @param {object} s - The stored space or the new listing's owner and draft status.
 * @param {object} body - The validated form fields.
 * @param {object} options - Whether the listing is being created for the first time.
 * @returns {Promise<object>} A validation error or the next column values and photo changes.
 */
const check = async (s, body, { creating = false } = {}) => {
  const [opts, rules] = await Promise.all([lookups(), listingRules()]);
  const next = {};
  const published = Number(s.isdraft) === 0;

  /* Only text the admin CHANGED is read - an old listing whose stored text breaks today's rules must
     still be savable for anything else (the BUG-2751 lesson: old data must never refuse an unrelated save). */
  const stored = formOf(s);
  for (const [field, label] of Object.entries(PRIVACY_FIELDS)) {
    if (String(body[field] ?? "").trim() === String(stored[field] ?? "").trim()) continue;
    const message = getRestrictedContentMessage(body[field]);
    if (message) return { error: fail(400, "validation", `${label}: ${message}`, { field }) };
  }
  const oldRules = new Set(stored.space_rules.map((r) => r.trim()));
  for (const [i, rule] of body.space_rules.entries()) {
    if (oldRules.has(String(rule).trim())) continue;
    const message = getRestrictedContentMessage(rule);
    if (message) return { error: fail(400, "validation", `Space rule ${i + 1}: ${message}`, { field: "space_rules" }) };
  }

  const pick = (field, result, message) => {
    if (!result.ok) return fail(400, "validation", message, { field });
    next[field] = result.value;
    return null;
  };
  let e =
    pick("fencing", choice(body.fencing, s.fencing, opts.fencing), "Please select a valid type of fencing.") ||
    pick("fencingtype", choice(body.fencingtype, s.fencingtype, opts.fencingtype), "Please select a valid fence type.") ||
    pick("spacesizeunit", choice(body.spacesizeunit, String(s.spacesizeunit ?? "").trim(), SIZE_UNITS.map((u) => u.value), { exact: true }), "Please select a valid size unit.") ||
    pick("timeperbooking", choice(body.timeperbooking, String(s.timeperbooking ?? "").trim(), BOOKING_TIMES.map((t) => t.value), { exact: true }), "Please select a valid max time per single booking (30 min to 4 hours).");
  if (e) return { error: e };
  /* Numbers that are choices: unchanged is kept, a new value must be one of today's. */
  if (!sameNumber(body.fencingheight, s.fencingheight) && !FENCE_HEIGHTS.includes(body.fencingheight)) {
    return { error: fail(400, "validation", "Please select a fence height from 3 to 7 feet.", { field: "fencingheight" }) };
  }
  next.fencingheight = body.fencingheight;
  if (!sameNumber(body.gap_between_bookings, s.gap_between_bookings) && !GAPS.some((g) => g.value === body.gap_between_bookings)) {
    return { error: fail(400, "validation", "Please select 15 or 30 minutes between two bookings.", { field: "gap_between_bookings" }) };
  }
  next.gap_between_bookings = body.gap_between_bookings;
  if (((creating && published) || !sameNumber(body.maxdogs, s.maxdogs)) && (body.maxdogs === null || body.maxdogs < rules.max_dogs_min)) {
    return { error: fail(400, "validation", `Max dogs allowed per booking must be at least ${rules.max_dogs_min}.`, { field: "maxdogs" }) };
  }
  next.maxdogs = body.maxdogs;

  for (const [field, type] of [["activities", "activities"], ["amenities", "amenities"], ["thingstoconsider", "thingstoconsider"]]) {
    const known = new Set(opts[type].map((o) => o.value));
    const kept = new Set(idList(s[field]));
    const bad = body[field].find((v) => !known.has(v) && !kept.has(v));
    if (bad) return { error: fail(400, "validation", "Please choose from the list.", { field }) };
    next[field] = body[field].map(String);
  }

  if ((body.latitude === null) !== (body.longitude === null)) {
    return { error: fail(400, "validation", "Enter both latitude and longitude, or neither.", { field: "latitude" }) };
  }
  const addressChanged = ["address", "suburb", "state", "postcode"].some((f) => String(body[f] ?? "").trim() !== String(s[f] ?? "").trim());
  const placeChanged = !sameNumber(body.latitude, s.latitude) || !sameNumber(body.longitude, s.longitude);
  if (addressChanged && !placeChanged && published && body.latitude !== null) {
    return { error: fail(400, "validation", "The address changed - set where the space is too (use “Place from postcode” or enter latitude and longitude), so search finds it in the right place.", { field: "latitude" }) };
  }

  for (const f of ["name", "shortdesc", "longdesc", "address", "flatNumber", "streetNumber", "streetName", "streetType", "country", "addresstype", "suburb", "state", "postcode", "escape_proof", "propertyotherpetsdetails", "propertypeopledetails", "suranimalsdetails", "surpeopledetails", "accessinstructions", "booking_instruction"]) next[f] = body[f];
  for (const f of ["latitude", "longitude", "spacesize", "hourrate", "additional_price", "advance_booking_hours"]) next[f] = body[f];
  for (const f of FLAG_COLUMNS) next[f] = body[f];
  /* The app: no host approval notice means no advance-booking window (an old blank stays blank). */
  if (next.host_notification === 0 && next.advance_booking_hours !== null && next.advance_booking_hours !== 0) next.advance_booking_hours = 0;
  next.dog_size = body.dog_size.join(",");
  next.dogsize = body.dog_size.length ? String(body.dog_size[0]) : "";
  next.space_rules = body.space_rules;

  if (published) {
    for (const [field, what] of Object.entries(REQUIRED_WHEN_PUBLISHED)) {
      const was = s[field];
      const now = next[field];
      const blankNow = now === null || now === undefined || String(now).trim() === "";
      const blankBefore = was === null || was === undefined || String(was).trim() === "";
      if (blankNow && !blankBefore) return { error: fail(400, "validation", `A published space needs ${what}.`, { field }) };
    }
  }

  /* Photos: only the space's own, or ones uploaded here for this host. */
  const current = photoPairs(s);
  const own = new Set(current.flatMap((p) => [p.main, p.thumb]).filter(Boolean));
  const seen = new Set();
  for (const p of body.photos) {
    if (seen.has(p.main)) return { error: fail(400, "validation", "The same photo is in the list twice.", { field: "photos" }) };
    seen.add(p.main);
    for (const u of [p.main, p.thumb].filter(Boolean)) {
      if (!own.has(u) && !ourFolderUrl(u, s.userid)) return { error: fail(400, "validation", "A photo in the list does not belong to this space.", { field: "photos" }) };
    }
  }
  const photosChanged = JSON.stringify(body.photos.map((p) => p.main)) !== JSON.stringify(current.map((p) => p.main));
  if ((creating || photosChanged) && published && body.photos.length < rules.photo_min) {
    return { error: fail(400, "validation", `Please keep at least ${rules.photo_min} property photos on a published space.`, { field: "photos" }) };
  }
  if (photosChanged && body.photos.length > rules.photo_max) return { error: fail(400, "validation", `A space can have up to ${rules.photo_max} photos.`, { field: "photos" }) };
  return { next, photosChanged, current };
};

/* What actually differs from the stored row. */
const diff = (s, next) => {
  const out = {};
  for (const f of [...TEXT_COLUMNS, "dogsize", "dog_size"]) if (f in next && String(next[f] ?? "") !== String(s[f] ?? "")) out[f] = next[f];
  for (const f of [...NUMBER_COLUMNS, ...FLAG_COLUMNS]) if (f in next && !sameNumber(next[f], s[f])) out[f] = next[f];
  for (const f of ID_COLUMNS) if (JSON.stringify(next[f]) !== JSON.stringify(idList(s[f]).map(String))) out[f] = next[f];
  const storedRules = ruleList(s.space_rules);
  if (JSON.stringify(next.space_rules) !== JSON.stringify(storedRules)) out.space_rules = next.space_rules;
  return out;
};

/* Same value as stored? (text compared trimmed, numbers by value, lists by content) */
const unchanged = (a, b) => {
  if (Array.isArray(a) || Array.isArray(b)) return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
  if (typeof a === "number" || typeof b === "number") return sameNumber(a, b);
  return String(a ?? "").trim() === String(b ?? "").trim();
};

/**
 * The form's rules, with one exception: a field left exactly as stored is never refused, even if
 * today's rules would refuse it (an old over-long description, a word added to the restricted list later).
 */
const validateAgainst = (raw, s) => {
  const { schema } = require("./spaces.edit.validator").forUpdate();
  const { value, error } = schema.validate(raw, { abortEarly: false, convert: true });
  if (!error) return { value };
  const stored = formOf(s);
  const real = error.details.find((d) => {
    const field = d.path[0];
    if (!(field in stored) || d.type === "object.unknown") return true;
    if (d.path.length > 1 && field === "space_rules") return !stored.space_rules.map((r) => r.trim()).includes(String(raw.space_rules?.[d.path[1]] ?? "").trim());
    return !unchanged(raw[field], stored[field]);
  });
  if (real) return { error: fail(400, "validation", real.message, real.path.length ? { field: real.path.join(".") } : null) };
  /* Unchanged fields go through as stored. */
  const merged = { ...value };
  for (const d of error.details) merged[d.path[0]] = stored[d.path[0]];
  return { value: merged };
};

const create = async (raw, actor) => {
  const { owner_id: ownerId, isdraft, acknowledge, client_request_id: requestId, ...fields } = raw;
  const isDraft = Boolean(isdraft);
  const { error, value: body } = require("./spaces.edit.validator").edit.validate({ ...fields, name: fields.name?.trim() || (isDraft ? "Untitled draft" : "") }, { abortEarly: false, convert: true });
  if (error) return fail(400, "validation", plainWords(error.details[0]), { field: error.details[0].path.join(".") });
  if (!isDraft && !acknowledge) return fail(400, "validation", "Please accept the host waiver before publishing.", { field: "acknowledge" });
  const [[owner]] = await sequelize.query("SELECT id FROM dtm_user WHERE id = :ownerId AND access_level = 'front' AND (is_deleted IS NULL OR is_deleted <> '1') LIMIT 1", { replacements: { ownerId } });
  if (!owner) return fail(404, "owner_missing", "Choose an existing customer to host this space.");
  return lockHelper.withNamedLock(`space-create-admin:${ownerId}`, busyText, async () => {
  const [[prior]] = await sequelize.query("SELECT l.space_id AS id, s.isdraft FROM dtm_space_logs l JOIN dtm_spaces s ON s.id = l.space_id WHERE l.action = 'CREATE' AND s.userid = :ownerId AND (CASE WHEN JSON_VALID(l.metadata) THEN JSON_UNQUOTE(JSON_EXTRACT(l.metadata, '$.request_id')) ELSE NULL END) = :requestId LIMIT 1", { replacements: { ownerId, requestId } });
  if (prior) return ok("Space was already saved.", "space_created", { id: Number(prior.id), isdraft: Number(prior.isdraft) === 1, warnings: [] });
  const blank = { userid: ownerId, isdraft: isDraft ? 1 : 0 };
  const checked = await check(blank, body, { creating: true });
  if (checked.error) return checked.error;
  if (!isDraft) {
    for (const [field, what] of Object.entries(REQUIRED_WHEN_PUBLISHED)) {
      const value = checked.next[field];
      if (value === null || value === undefined || String(value).trim() === "") return fail(400, "validation", `A published space needs ${what}.`, { field });
    }
    if (!body.suburb || !body.state) return fail(400, "validation", "Choose an Australian suburb and state for this space.", { field: body.suburb ? "state" : "suburb" });
  }
  const { next } = checked;
  const now = siteNow();
  const values = { ...next, userid: ownerId, isdraft: isDraft ? 1 : 0, isactive: isDraft ? 0 : 1, country: "AU", acknowledge: acknowledge ? 1 : 0, acceptWaiver: acknowledge ? now : null, verified_sniff: "0", no_of_dogs_allowed: 2, is_feature: "0", is_alert_send: "0", is_alert_sms_send: "0", is_alert_push_send: "0", sunday: "0", monday: "0", tuesday: "0", wednesday: "0", thursday: "0", friday: "0", saturday: "0", createddate: now, updated_date: now, created_by: ownerId, updated_by: ownerId, additional_price: next.additional_price ?? 0, photourls: body.photos.map((p) => p.main), photothumb: body.photos.map((p) => p.thumb || ""), photourls_aws: body.photos.map((p) => p.main), photothumb_aws: body.photos.map((p) => p.thumb || "") };
  const columns = Object.keys(values);
  const replacements = Object.fromEntries(columns.map((column) => [column, Array.isArray(values[column]) ? JSON.stringify(values[column]) : values[column] ?? null]));
  const markers = columns.map((column) => `:${column}`);
  const geometry = next.latitude === null || next.longitude === null ? "NULL" : "ST_GeomFromText(:wkt)";
  if (geometry !== "NULL") replacements.wkt = `POINT(${Number(next.longitude)} ${Number(next.latitude)})`;
  let createdId;
  await sequelize.transaction(async (transaction) => {
    const result = await sequelize.query(`INSERT INTO dtm_spaces (${columns.map((column) => `\`${column}\``).join(", ")}, location) VALUES (${markers.join(", ")}, ${geometry})`, { replacements, transaction });
    createdId = insertIdOf(result);
    if (!createdId) throw new Error("The database did not return the new space ID.");
    await manage.writeSpaceLog({ spaceId: createdId, admin: actor, action: "CREATE", summary: isDraft ? `Saved draft space "${body.name}"` : `Created space "${body.name}"`, changes: [{ old: null, new: { id: createdId, ...values } }], requestId, transaction });
  });
  const warnings = [];
  for (const [label, work] of [["visible-space counts", async () => { await manage.syncActivityCounts(body.activities); if (body.state) await manage.syncStateCounts(body.state); }], ["host space count", async () => {
    const [[count]] = await sequelize.query("SELECT COUNT(*) AS total FROM dtm_spaces WHERE userid = :ownerId", { replacements: { ownerId } });
    await sequelize.query("UPDATE dtm_user SET spaces_count = :total WHERE id = :ownerId", { replacements: { ownerId, total: Number(count.total) } });
  }]]) {
    try { await work(); } catch (error) { console.error(`[spaces] ${label} failed after create: ${error.message}`); warnings.push(label); }
  }
  try { await log.writeActivity({ user: actor.user, logType: isDraft ? "Space Draft Created" : "Space Created", description: `Admin ${log.displayName(actor.user) || actor.id} created ${body.name} for customer ${ownerId}`, newData: { id: createdId, userid: ownerId, isdraft: isDraft ? 1 : 0 } }); } catch (error) { warnings.push("activity log"); }
  return ok(isDraft ? "Space draft saved." : "Space created. Set its calendar before bookings can start.", "space_created", { id: createdId, isdraft: isDraft, warnings });
  });
};

const update = async (id, raw, actor) =>
  lockHelper.withNamedLock(`space-lifecycle:${id}`, busyText, async () => {
    const first = await manage.loadSpace(id);
    if (!first || first.is_deleted) return fail(404, "not_found", "That space does not exist.");
    const validated = validateAgainst(raw, first);
    if (validated.error) return validated.error;
    const body = validated.value;
    const checked = await check(first, body);
    if (checked.error) return checked.error;
    const { next, photosChanged, current } = checked;

    const t = await sequelize.transaction();
    let before;
    let after;
    let changes;
    try {
      before = await manage.loadSpace(id, t);
      if (!before || before.is_deleted) {
        await t.rollback();
        return fail(404, "not_found", "That space does not exist.");
      }
      changes = diff(before, next);
      if (photosChanged) {
        const mains = body.photos.map((p) => p.main);
        const thumbs = body.photos.map((p) => p.thumb || "");
        Object.assign(changes, { photourls: mains, photothumb: thumbs, photourls_aws: mains, photothumb_aws: thumbs });
      }
      if (!Object.keys(changes).length) {
        await t.rollback();
        return ok("Nothing changed, so nothing was saved.", "space_saved", { changed: false });
      }
      const sets = [];
      const params = { id, now: siteNow(), adminId: actor.id };
      for (const [col, value] of Object.entries(changes)) {
        params[`v_${col}`] = Array.isArray(value) ? JSON.stringify(value) : value;
        sets.push(`\`${col}\` = :v_${col}`);
      }
      if ("latitude" in changes || "longitude" in changes) {
        const lat = next.latitude;
        const lng = next.longitude;
        if (lat === null || lng === null) sets.push("location = NULL");
        else {
          params.wkt = `POINT(${Number(lng)} ${Number(lat)})`;
          sets.push("location = ST_GeomFromText(:wkt)");
        }
      }
      sets.push("updated_date = :now", "updated_by = :adminId");
      await sequelize.query(`UPDATE dtm_spaces SET ${sets.join(", ")} WHERE id = :id`, { replacements: params, transaction: t });
      after = await manage.loadSpace(id, t);
      const clean = (row) => Object.fromEntries(Object.entries(row).filter(([k]) => !["location", "location_lat", "location_lng"].includes(k)));
      await manage.writeSpaceLog({
        spaceId: id,
        admin: actor,
        action: "UPDATE",
        summary: `Edited by an admin: "${after.name || "Space"}"${body.reason ? `. Reason: ${body.reason}` : ""}`,
        changes: [{ old: clean(before), new: clean(after) }],
        transaction: t,
      });
      await t.commit();
    } catch (error) {
      await t.rollback().catch(() => {});
      throw error;
    }

    const warnings = [];
    const bestEffort = async (label, work) => {
      try {
        await work();
      } catch (error) {
        console.error(`[spaces] ${label} failed after the edit was saved: ${error.message}`);
        warnings.push(label);
      }
    };
    await bestEffort("visible-space counts", async () => {
      await manage.syncActivityCounts([...new Set([...idList(before.activities), ...idList(after.activities)])]);
      for (const st of new Set([before.state, after.state].map((x) => String(x || "").trim().toUpperCase()).filter(Boolean))) await manage.syncStateCounts(st);
    });
    await bestEffort("live date", () => manage.stampLiveDate(id));
    let removed = 0;
    if (photosChanged) {
      const keep = new Set(body.photos.flatMap((p) => [p.main, p.thumb]).filter(Boolean));
      const gone = current.flatMap((p) => [p.main, p.thumb]).filter((u) => u && !keep.has(u));
      if (gone.length) {
        const res = await s3.deletePhotos(gone, `${before.userid}/space`);
        removed = res.removed.length;
        if (res.error) warnings.push("removed photos in storage");
      }
    }
    const changedFields = Object.keys(changes).filter((k) => !k.endsWith("_aws") && k !== "photothumb");
    await log.writeActivity({
      user: actor.user,
      logType: "Space Updated", // the old site's SPACE_UPDATE
      description: `Admin ${log.displayName(actor.user) || actor.id} updated ${after.name || `space #${id}`} space${body.reason ? `. Reason: ${body.reason}` : ""}`,
      oldData: Object.fromEntries(changedFields.map((k) => [k, before[k]])),
      newData: Object.fromEntries(changedFields.map((k) => [k, after[k]])),
      changes: changedFields,
      jobId: after.space_id ? Number(after.space_id) : null,
      spaceName: after.name,
    });
    return ok("Space saved.", "space_saved", { changed: true, fields: changedFields, photos_removed: removed, warnings });
  });

/* ---------- photos uploaded for a space (stored on Save, as in the app) ---------- */

const safeName = (name) => {
  const raw = String(name || "photo").replace(/^.*[\\/]/, "").trim();
  const noExt = raw.includes(".") ? raw.slice(0, raw.lastIndexOf(".")) : raw;
  return noExt.replace(/\s+/g, "_").replace(/[^a-zA-Z0-9._-]/g, "") || "photo";
};

/** One photo, resized like the app (1600 px main, 240 px thumbnail, JPEG), into the host's own folder. */
const uploadPhoto = async (id, file) => {
  const s = await manage.loadSpace(id);
  if (!s || s.is_deleted) return fail(404, "not_found", "That space does not exist.");
  return storePhoto(s.userid, file);
};
const uploadNewPhoto = async (ownerId, file) => {
  const [[owner]] = await sequelize.query("SELECT id FROM dtm_user WHERE id = :ownerId AND access_level = 'front' AND (is_deleted IS NULL OR is_deleted <> '1') LIMIT 1", { replacements: { ownerId } });
  if (!owner) return fail(404, "owner_missing", "Choose an existing customer before adding photos.");
  return storePhoto(ownerId, file);
};
const storePhoto = async (ownerId, file) => {
  if (!file || !file.buffer || !file.buffer.length) return fail(400, "photo", "Please choose a photo to upload.");
  if (!ownerId) return fail(409, "no_host", "Choose a host before uploading a photo.");
  const sharp = require("sharp");
  let main;
  let thumb;
  try {
    main = await sharp(file.buffer).rotate().resize({ width: 1600, height: 1600, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 88, mozjpeg: true, chromaSubsampling: "4:4:4" }).toBuffer();
    thumb = await sharp(file.buffer).rotate().resize(240, 240, { fit: "cover" }).jpeg({ quality: 82, mozjpeg: true, chromaSubsampling: "4:4:4" }).toBuffer();
  } catch {
    return fail(400, "photo", "That file is not a picture we can use. Please upload a JPG, PNG or WEBP image.");
  }
  const stamp = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const name = safeName(file.originalname);
  const stored = await s3.putPhotos([
    { key: `${ownerId}/space/${stamp}_main_${name}.jpg`, body: main },
    { key: `${ownerId}/space/${stamp}_thumb_${name}.jpg`, body: thumb },
  ]);
  if (stored.error) return fail(503, "storage", stored.error === "not_configured" ? "Photo storage is not set up for the admin (AWS settings missing)." : "The photo could not be stored right now. Try again.");
  return ok("Photo uploaded. It is added to the space when you save.", "space_photo", { main: stored.urls[0], thumb: stored.urls[1] });
};

/** Latitude and longitude of a postcode from the site's own postcode table (no outside service). */
const placeFromPostcode = async (postcode, suburb) => {
  const [rows] = await sequelize.query(
    `SELECT latitude, longitude, location FROM dtm_postcode WHERE postcode = :postcode AND latitude <> '' AND longitude <> ''
     ORDER BY (UPPER(TRIM(location)) = UPPER(TRIM(:suburb))) DESC, id LIMIT 1`,
    { replacements: { postcode, suburb: suburb || "" } },
  );
  const r = rows[0];
  if (!r) return fail(404, "not_found", "That postcode is not in the postcode table.");
  return ok("Place from postcode", "postcode_place", { latitude: Number(r.latitude), longitude: Number(r.longitude), suburb: r.location || null });
};

module.exports = { newData, create, editData, update, uploadPhoto, uploadNewPhoto, placeFromPostcode, check, diff, formOf, RULES, BOOKING_TIMES, GAPS };
