// Credentials must stay out of historical payloads, including those written before redaction.
const HIDDEN = "[REDACTED]";
const PRIVATE_KEY = /pass(?:word|phrase|code)|^pwd$|secret|token|cookie|authorization|authorisation|sessionid|apikey|privatekey|signature|accesscode|securitycode|verificationcode|resetcode|recoverycode|gatewaykey|stripekey|paymentkey|authcode|passkey|otp|^pin$|card(?:number|no|expiry|cvv|cvc)|^card$|^pan$|^cvv2?$|^cvc2?$|bankaccount|accountnumber|^bsb$|email|phone|mobile|firstname|lastname|fullname|username/i;
const PRIVATE_PAIR = /(?:pass(?:word|phrase|code)|\bpwd|secret|token|cookie|authori[sz]ation|session[_-]?id|api[_-]?key|private[ _-]?key|signature|(?:access|security|verification|reset|recovery|auth)[ _-]?code|(?:gateway|stripe|payment)[ _-]?key|\botp|\bpin|card[_-]?(?:number|no|expiry)|\b(?:cvv|pan|cvc|bsb)|account[_-]?number|email|phone|mobile|(?:first|last|full|user)[_-]?name)["']?\s*[:=]\s*(?!["']?\[REDACTED\])/i;
const MAX_DEPTH = 20;

/**
 * Screens historical free text for credentials and contact details, including malformed JSON.
 *
 * @param {unknown} value - A display value from a log.
 * @returns {string} A safe display string.
 */
function screenText(value) {
  const text = String(value ?? "");
  if (PRIVATE_PAIR.test(text) || /\b(?:Bearer|Basic)\s+\S+|\beyJ[\w-]+\.[\w-]+\.[\w-]+|\b(?:sk|rk)_(?:live|test)_\w+|\b(?:otp|passcode|verification code)(?: is)?\s+\d{4,8}\b/i.test(text)) return HIDDEN;
  const screened = text.includes("@") ? text.replace(/[^\s@<>"']{1,120}@[^\s@<>"']{1,255}/g, HIDDEN) : text;
  return screened.replace(/(?:\+?61|0)[ -]?[23478](?:[ -]?\d){8}\b|\b(?:\d[ -]?){13,19}\b/g, HIDDEN);
}

/**
 * Protects nested fields and bounds serialisation even when a writer stored excessively deep JSON.
 *
 * @param {*} value - A JSON value.
 * @param {number} depth - Number of parent objects.
 * @returns {*} JSON suitable for the authorised display.
 */
function protect(value, depth = 0) {
  if (depth >= MAX_DEPTH) return "[Nesting limit reached]";
  if (typeof value === "string") return screenText(value);
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(item => protect(item, depth + 1));
  const result = Object.create(null);
  for (const [key, item] of Object.entries(value)) {
    const field = key.replace(/[^a-z0-9]/gi, "");
    /* Historical paths and referrers can contain credentials outside the structured query. */
    const address = typeof item === "string" && /^(?:path|url|uri|origin|referrer|referer)$/i.test(field);
    const input = address ? item.split(/[?#]/, 1)[0].replace(/(https?:\/\/)[^/\s]*@/i, "$1") : item;
    result[screenText(key)] = PRIVATE_KEY.test(field) ? HIDDEN : protect(input, depth + 1);
  }
  return result;
}

/**
 * Builds an explanation and shareable diagnostic using only fixed vocabulary, dates and numbers.
 *
 * @param {object} context - The selected row and authorised interpretation.
 * @returns {object} The outcome text and a report without free text, routes or identity fields.
 */
function diagnose({ id, when, family, status, call, sections }) {
  const changes = sections.find(section => section.key === "changes");
  const code = Number(call?.status.split(" ")[0]);
  const lines = ["Activity log #" + Number(id), when ? when + " (Sydney)" : "Time not recorded", family, status.label];
  let explanation;
  if (call) {
    const method = /^(GET|POST|PATCH|PUT|DELETE|OPTIONS|HEAD)$/.test(call.method) ? call.method : "";
    if (method) lines.push(method);
    if (code) lines.push("HTTP " + call.status);
    if (call.took) lines.push(call.took);
    const statusText = code ? "HTTP " + call.status + ". " : "";
    explanation = statusText + (code >= 500 ? "The server could not complete this request."
      : code >= 400 ? "The server rejected this request."
      : call.tone === "danger" ? "The application reported a failure."
      : call.tone === "success" ? "The application reported success."
      : "The application did not record a result.");
  } else if (changes) {
    explanation = changes.changed_count + " changed " + (changes.changed_count === 1 ? "field" : "fields") +
      (changes.cut ? " shown in this comparison." : " in the recorded comparison.");
    lines.push(explanation);
  } else {
    explanation = status.tone === "danger" ? "The event type or description reports a problem."
      : status.tone === "success" ? "The event type or description reports completion."
      : "The log records this event without a definite success or failure.";
  }
  return { explanation, report: lines.join("\n") };
}

module.exports = { screenText, protect, diagnose };
