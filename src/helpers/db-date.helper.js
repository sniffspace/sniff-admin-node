// Dates as the database hands them over. The old site left "zero dates"
// ('0000-00-00 00:00:00') in many columns - live has 9 bookings with one as the
// visit date. The MySQL driver gives some of them back as an Invalid Date (and
// some as the string "0000-00-00"), and Invalid Date .toISOString() THROWS, which
// turned one sort of the bookings list into "Something went wrong" (BUG-2806).
// A zero or unreadable date is simply "no date": null here, a dash on screen.

/** True for a real date: a valid Date, or text that starts with a non-zero year. */
const isRealDate = (v) => {
  if (v === null || v === undefined || v === "") return false;
  if (v instanceof Date) return !Number.isNaN(v.getTime());
  return /^\d{4}-\d{2}-\d{2}/.test(String(v)) && !/^0000/.test(String(v)) && !/^\d{4}-00|^\d{4}-\d{2}-00/.test(String(v));
};

/** The full ISO string of a Date, or the value's own text; null for a zero / unreadable date. */
const isoOrNull = (v) => {
  if (!isRealDate(v)) return null;
  return v instanceof Date ? v.toISOString() : String(v);
};

/** 'YYYY-MM-DD' of a Date (UTC parts, as the driver reads with timezone +00:00) or of text; null when there is no real date. */
const dayOrNull = (v) => {
  if (!isRealDate(v)) return null;
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
};

/** "YYYY-MM-DD HH:mm:ss" (for CSV cells); "" when there is no real date. */
const wallText = (v) => {
  if (!isRealDate(v)) return "";
  return v instanceof Date ? v.toISOString().slice(0, 19).replace("T", " ") : String(v).slice(0, 19);
};

module.exports = { isRealDate, isoOrNull, dayOrNull, wallText };
