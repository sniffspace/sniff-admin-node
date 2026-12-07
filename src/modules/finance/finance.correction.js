const { sequelize } = require("../../bootstrap/database");
const { withNamedLocks } = require("../../helpers/lock.helper");
const { ActivityLog } = require("../../models");
const { ok, fail, cents, dollars, insertIdOf, dayOf } = require("./finance.helper");
const { siteNow, siteDayOf } = require("../../helpers/clock.helper");
const { displayName } = require("../../helpers/log.helper");

const reversal = id => "Reversal of transaction #" + id + ".";
/* A credit or a correction counts in the month of its visit day (booking_date); any other debit in the month it was written, on its own clock. */
const periodColumns = "CASE WHEN t.type = 'c' OR t.description LIKE 'Correction of transaction #%.' OR t.description LIKE 'Correction of transaction #%. %' THEN 1 ELSE 0 END AS on_visit_day, DATE(t.created_date + INTERVAL CAST(COALESCE(NULLIF(t.user_time_zone,''),'0') AS SIGNED) MINUTE) AS debit_day";

/**
 * The day a host entry is counted on, which its reversal and replacement are dated with so they land in the same payout month.
 * booking_date is a TIMESTAMP holding a real instant (the old site saved Sydney midnight), so a visit day is its Sydney
 * day (BUG-3326); the day written back is stored as 00:00 UTC of that day, as the app stores one, which is the same Sydney day.
 *
 * @param {object} row - The entry, with on_visit_day and debit_day.
 * @returns {string|null} "YYYY-MM-DD", or null when the entry has no readable date.
 */
const periodDayOf = (row) => (Number(row.on_visit_day) === 1 ? siteDayOf(row.booking_date) : dayOf(row.debit_day));

/** Appends an opposing row and, for edits, a replacement under the shared host payout lock. */
async function correct(id, body, actor) {
  const [[owner]] = await sequelize.query("SELECT userid FROM dtm_transaction WHERE id = :id", { replacements:{id} });
  if (!owner) return fail(404,"not_found","That transaction does not exist.");
  const host = Number(owner.userid);
  return withNamedLocks(["wallet:host:" + host], "This host ledger is being updated. Try again.", () =>
    sequelize.transaction(async transaction => {
      const options = { transaction, replacements:{id,host} };
      const [[row]] = await sequelize.query("SELECT t.*, " + periodColumns + " FROM dtm_transaction t WHERE t.id = :id AND t.userid = :host FOR UPDATE", options);
      if (!row) return fail(404,"not_found","That transaction does not exist.");
      if (String(row.is_paid) !== "0" || String(row.booking_id || "0") === "0") return fail(409,"paid_locked","Paid invoices and payout entries are locked.");
      const periodDay = periodDayOf(row);
      if (!periodDay) return fail(409,"no_period","The payout period for this transaction could not be determined.");
      if (/^(?:Reversal of transaction|Debit of credit) #\d+\./.test(row.description || "")) return fail(409,"already_reversed","This is a reversal entry.");
      const params = { ...options, replacements:{id,host,code:row.booking_id,marker:reversal(id) + "%"} };
      const [[prior]] = await sequelize.query("SELECT id FROM dtm_transaction WHERE userid = :host AND booking_id = :code AND description LIKE :marker LIMIT 1",params);
      if (prior) return fail(409,"already_reversed","This transaction already has a reversal.");
      const [events] = await sequelize.query("SELECT l.metadata FROM dtm_booking_logs l JOIN dtm_booking b ON b.id = l.booking_id WHERE b.space_owner_id = :host AND b.booking_id = :code AND l.user_id = :host AND l.action = 'CREDIT_REVERSED'",params);
      for (const event of events) {
        let data = event.metadata;
        if (typeof data === "string") { try { data = JSON.parse(data); } catch { continue; } }
        if (data?.side === "host" && [Number(data.credit_row),Number(data.debit_row)].includes(id)) return fail(409,"linked_debit","This entry has a linked debit. Review the original credit in the booking.");
      }
      const [[latest]] = await sequelize.query("SELECT balance FROM dtm_transaction WHERE userid = :host ORDER BY id DESC LIMIT 1 FOR UPDATE", options);
      let balance = cents(latest?.balance);
      const append = async (type, amount, description, liability) => {
        balance += type === "c" ? amount : -amount;
        const result = await sequelize.query("INSERT INTO dtm_transaction (userid,booking_id,type,description,amount,liablities_amount,balance,is_paid,booking_date,created_date,user_time_zone) VALUES (:host,:code,:type,:description,:amount,:liability,:balance,'0',:date,UTC_TIMESTAMP(),:zone)",
          { transaction, replacements:{host,code:row.booking_id,type,description,amount:dollars(amount),liability:dollars(liability),balance:dollars(balance),date:periodDay,zone:row.user_time_zone ?? null} });
        const entry = insertIdOf(result);
        if (!entry) throw new Error("The transaction entry could not be identified.");
        return entry;
      };
      const reversed = await append(row.type === "c" ? "d" : "c", cents(row.amount), reversal(id) + " " + body.reason, -cents(row.liablities_amount));
      const replacement = body.mode === "edit" ? await append(row.type, body.amount_cents, "Correction of transaction #" + id + ". " + body.description, cents(row.liablities_amount)) : null;
      const name = displayName(actor.user) || "Admin " + actor.id;
      await ActivityLog.create({user_id:actor.id,user_name:name,user:name.slice(0,50),user_type:"Admin",log_type:"Host transaction correction",description:body.reason,
        save_old_data:JSON.stringify({id,host,type:row.type,amount:row.amount,description:row.description}),save_new_data:JSON.stringify({reversed,replacement,balance_cents:balance}),json_format:"1",created_date:siteNow()},{transaction});
      return ok(replacement ? "Transaction corrected." : "Transaction reversed.","transaction_corrected",{original:id,reversal:reversed,replacement,balance_cents:balance});
    }));
}
module.exports = { correct };
