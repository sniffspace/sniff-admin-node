const { identity } = require('../../services/identity.service');
const log = require('../../helpers/log.helper');
const { queries } = require('./dogs.queries');
const { searchFiltersFor, shapeOwner, fail, ok } = require('./dogs.helper');

const csvCell = (value) => {
  let text = value == null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
};
const line = (cells) => `${cells.map(csvCell).join(',')}\r\n`;
const write = async (res, text) => {
  if (res.write(text)) return;
  await new Promise((resolve) => { res.once('drain', resolve); res.once('close', resolve); });
};
const prepare = async (q, revealed) => {
  if (revealed && !identity.available()) return fail(503, 'identity_unavailable', 'Real owner details are unavailable. The export was not started.');
  const { filters } = await searchFiltersFor(q, revealed);
  const total = await queries.count(filters);
  if (!total) return fail(404, 'no_dogs', 'No dogs match these filters.');
  return ok('Export ready.', 'dog_export_ready', { filters, total, revealed });
};
const stream = async (res, prepared, actor, isClosed) => {
  const { filters, total, revealed } = prepared.data;
  await write(res, '\uFEFF');
  await write(res, line(['Dog ID', 'Dog number', 'Dog name', 'Breed', 'Gender', 'Size', 'Owner ID', 'Owner first name', 'Owner surname', 'Owner email', 'Owner mobile',
    'Vaccination due', 'Vaccination suspension', 'Profile active', 'Draft', 'Created']));
  let beforeId = null;
  let written = 0;
  let stopped = false;
  while (!isClosed()) {
    const rows = await queries.exportChunk(filters, beforeId, 500);
    if (!rows.length) break;
    const lookup = revealed ? await identity.lookup([...new Set(rows.map((r) => Number(r.userid)))]) : null;
    if (revealed && !lookup?.ok) { stopped = true; await write(res, line([`Export stopped after ${written} rows because real owner details became unavailable.`])); break; }
    for (const row of rows) {
      if (isClosed()) break;
      const owner = shapeOwner(row, lookup, revealed);
      await write(res, line([row.id, row.dogid, row.name, row.breed, row.gender, row.size, owner.id, owner.firstname, owner.lastname, owner.email, owner.mobile,
        row.vaccinationdate ? String(row.vaccinationdate).slice(0, 10) : '', row.suspend === '1' ? 'Suspended' : row.suspend === '0' ? 'Not suspended' : 'Needs review',
        Number(row.isactive) === 1 ? 'Yes' : 'No', Number(row.draft) === 1 ? 'Yes' : 'No', row.createddate || '']));
      written += 1;
    }
    beforeId = rows[rows.length - 1].id;
    if (rows.length < 500) break;
  }
  if (!res.writableEnded) res.end();
  await log.writeActivity({ user: actor.user, logType: 'Dogs exported', description: `Admin ${actor.id} exported ${written} of ${total} dogs with ${revealed ? 'real' : 'masked'} owner details.`,
    newData: { rows: written, total, real_details: revealed, stopped } });
  return written;
};
module.exports = { prepare, stream, csvCell };
