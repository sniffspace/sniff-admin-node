// Validate components before JavaScript can roll an impossible date into another month.
// Stored host-calendar entries may use unpadded months and days.
function normaliseCalendarDate(value) {
  const match = String(value == null ? '' : value).trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?=$|[T\s])/);
  if (!match) return '';
  const [, year, month, day] = match;
  const date = new Date(0);
  date.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  if (date.getUTCFullYear() !== Number(year) || date.getUTCMonth() !== Number(month) - 1 || date.getUTCDate() !== Number(day)) return '';
  return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}
module.exports = { normaliseCalendarDate };
