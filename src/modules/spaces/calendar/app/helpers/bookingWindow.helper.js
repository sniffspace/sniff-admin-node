"use strict";

const MINUTES_PER_DAY = 1440;
const MAX_OVERNIGHT_MINUTES = 12 * 60;

function getBookingEndMinutes(startMinutes, endMinutes) {
  if (!Number.isInteger(startMinutes) || !Number.isInteger(endMinutes) ||
      startMinutes < 0 || startMinutes >= MINUTES_PER_DAY ||
      endMinutes < 0 || endMinutes >= MINUTES_PER_DAY ||
      startMinutes === endMinutes) return null;
  if (endMinutes > startMinutes) return endMinutes;
  const rolledEnd = endMinutes + MINUTES_PER_DAY;
  return rolledEnd - startMinutes <= MAX_OVERNIGHT_MINUTES ? rolledEnd : null;
}

// Opening hours ending at 12:00 AM close at the end of the same calendar
// day; they are not a single booking and need not fit the overnight cap.
function getCalendarClosingMinutes(startMinutes, endMinutes) {
  if (Number.isInteger(startMinutes) && startMinutes > 0 && startMinutes < MINUTES_PER_DAY && endMinutes === 0) return MINUTES_PER_DAY;
  return getBookingEndMinutes(startMinutes, endMinutes);
}

function toAbsoluteBookingWindow(dateKey, startMinutes, endMinutes) {
  const match = String(dateKey ?? "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const normalizedEnd = getBookingEndMinutes(startMinutes, endMinutes);
  if (!match || normalizedEnd === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day) return null;
  const startOfDayMinutes = date.getTime() / 60000;
  return {
    start: startOfDayMinutes + startMinutes,
    end: startOfDayMinutes + normalizedEnd,
  };
}

function bookingWindowsOverlap(requested, existing, gapMinutes = 0) {
  if (!requested || !existing) return false;
  const gap = Number.isFinite(Number(gapMinutes)) ? Math.max(0, Number(gapMinutes)) : 0;
  // Whichever booking comes first must leave the configured gap before the
  // next starts. Equality is allowed; booking creation order cannot change it.
  return requested.start < existing.end + gap && requested.end + gap > existing.start;
}

// A check-out may not fall INSIDE the gap around another booking. Its first
// minute is not inside it: a visit ending exactly the gap before the next
// booking leaves the full gap, the same exact separation every booking check
// accepts (bookingWindowsOverlap, equality allowed). BUG-3021 (owner,
// 2026-11-13: "exact gap wala checkout dikhao"): this used to be ">=", which
// hid that check-out from the picker and Find a Space although payment
// accepted it - 647 check-outs over 90 days on live data, 7 of Kimz's days
// shown "Booked" while one booking still fitted.
function checkoutFallsInBookingGap(checkoutMinutes, existing, gapMinutes = 0) {
  const gap = Number.isFinite(Number(gapMinutes)) ? Math.max(0, Number(gapMinutes)) : 0;
  if (!existing || !gap) return false;
  return (checkoutMinutes > existing.start - gap && checkoutMinutes < existing.start) ||
    (checkoutMinutes >= existing.end && checkoutMinutes < existing.end + gap);
}

module.exports = {
  MINUTES_PER_DAY,
  MAX_OVERNIGHT_MINUTES,
  getBookingEndMinutes,
  getCalendarClosingMinutes,
  toAbsoluteBookingWindow,
  bookingWindowsOverlap,
  checkoutFallsInBookingGap,
};
