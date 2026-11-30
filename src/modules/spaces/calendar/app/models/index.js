// Stand-ins for the three sniff-node models the copied calendar.helper.js uses -
// only the calls it makes, with the same answers (a plain row with update /
// reload / get / toJSON; DATE columns as 'YYYY-MM-DD' text like DATEONLY; JSON
// columns parsed). Plain SQL on the admin's connection.
const { Op } = require("sequelize");
const { sequelize } = require("../bootstrap/database");

const q = (sql, replacements, transaction) => sequelize.query(sql, { replacements, transaction }).then(([rows]) => rows);

/* where { col: value | { [Op.in]: [] } | { [Op.gte]: x, [Op.lt]: y } } -> SQL */
const whereSql = (where = {}, params, prefix = "w") => {
  const parts = [];
  let n = 0;
  for (const [col, cond] of Object.entries(where)) {
    if (!/^[a-z_]+$/i.test(col)) throw new Error(`unexpected column ${col}`);
    if (cond !== null && typeof cond === "object" && !(cond instanceof Date)) {
      for (const sym of Object.getOwnPropertySymbols(cond)) {
        const key = `${prefix}${n++}`;
        params[key] = cond[sym] instanceof Date ? cond[sym].toISOString().slice(0, 10) : cond[sym];
        if (sym === Op.in) parts.push(`\`${col}\` IN (:${key})`);
        else if (sym === Op.gte) parts.push(`\`${col}\` >= :${key}`);
        else if (sym === Op.lt) parts.push(`\`${col}\` < :${key}`);
        else throw new Error(`unexpected operator on ${col}`);
      }
    } else {
      const key = `${prefix}${n++}`;
      params[key] = cond;
      parts.push(`\`${col}\` = :${key}`);
    }
  }
  return parts.length ? parts.join(" AND ") : "1 = 1";
};
const orderSql = (order) => (order && order.length ? `ORDER BY ${order.map(([c, d]) => `\`${c}\` ${String(d).toUpperCase() === "DESC" ? "DESC" : "ASC"}`).join(", ")}` : "");
const cols = (attributes) => (attributes && attributes.length ? attributes.map((a) => `\`${a}\``).join(", ") : "*");

/* ---------- dtm_calender ---------- */
const CALENDAR_SELECT = "SELECT id, space_id, user_id, created_date, special_date, working_hours, DATE_FORMAT(first_available_date, '%Y-%m-%d') AS first_available_date, special_working_hours FROM dtm_calender";
const JSON_COLS = ["working_hours", "special_working_hours"];
const parse = (v) => {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
};
const calendarRow = (row) => {
  if (!row) return null;
  const data = { ...row };
  for (const c of JSON_COLS) data[c] = parse(data[c]);
  const instance = {
    ...data,
    async update(values, { transaction } = {}) {
      const params = { id: data.id };
      /* Like Sequelize: a key whose value is undefined is not written. */
      values = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined));
      const sets = Object.entries(values).map(([k, v], i) => {
        params[`v${i}`] = JSON_COLS.includes(k) && v !== null && v !== undefined ? JSON.stringify(v) : v;
        return `\`${k}\` = :v${i}`;
      });
      if (sets.length) await q(`UPDATE dtm_calender SET ${sets.join(", ")} WHERE id = :id`, params, transaction);
      Object.assign(instance, values);
      return instance;
    },
    async reload({ transaction } = {}) {
      const [fresh] = await q(`${CALENDAR_SELECT} WHERE id = :id`, { id: data.id }, transaction);
      const r = calendarRow(fresh);
      for (const k of Object.keys(data)) instance[k] = r[k];
      return instance;
    },
    get() {
      return structuredClone(Object.fromEntries(Object.keys(data).map((k) => [k, instance[k]])));
    },
    toJSON() {
      return instance.get();
    },
  };
  return instance;
};
const Calendar = {
  async findOne({ where, order } = {}, opts = {}) {
    const params = {};
    const [row] = await q(`${CALENDAR_SELECT} WHERE ${whereSql(where, params)} ${orderSql(order)} LIMIT 1`, params, opts.transaction);
    return calendarRow(row);
  },
  async findAll({ where, order } = {}) {
    const params = {};
    return (await q(`${CALENDAR_SELECT} WHERE ${whereSql(where, params)} ${orderSql(order)}`, params)).map(calendarRow);
  },
  async create(payload, { transaction } = {}) {
    const keys = Object.keys(payload).filter((k) => payload[k] !== undefined);
    const params = Object.fromEntries(keys.map((k) => [k, JSON_COLS.includes(k) && payload[k] !== null ? JSON.stringify(payload[k]) : payload[k]]));
    const [id] = await sequelize.query(`INSERT INTO dtm_calender (${keys.map((k) => `\`${k}\``).join(", ")}) VALUES (${keys.map((k) => `:${k}`).join(", ")})`, { replacements: params, transaction });
    const [row] = await q(`${CALENDAR_SELECT} WHERE id = :id`, { id }, transaction);
    return calendarRow(row);
  },
};

/* ---------- dtm_booking (read only) ---------- */
const Booking = {
  async findAll({ where, attributes, order } = {}) {
    const params = {};
    const list = (attributes || []).map((a) => (a === "booking_date" ? "DATE_FORMAT(booking_date, '%Y-%m-%d') AS booking_date" : `\`${a}\``)).join(", ") || "*";
    return q(`SELECT ${list} FROM dtm_booking WHERE ${whereSql(where, params)} ${orderSql(order)}`, params);
  },
};

/* ---------- dtm_spaces ---------- */
const Space = {
  async findByPk(id, { attributes } = {}) {
    const [row] = await q(`SELECT ${cols(attributes)} FROM dtm_spaces WHERE id = :id`, { id });
    return row || null;
  },
  async findOne({ where, attributes } = {}) {
    const params = {};
    const [row] = await q(`SELECT ${cols(attributes)} FROM dtm_spaces WHERE ${whereSql(where, params)} LIMIT 1`, params);
    return row || null;
  },
  async update(values, { where, transaction } = {}) {
    const params = {};
    values = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined));
    const sets = Object.entries(values).map(([k, v], i) => {
      if (!/^[a-z_]+$/i.test(k)) throw new Error(`unexpected column ${k}`);
      params[`s${i}`] = v;
      return `\`${k}\` = :s${i}`;
    });
    if (!sets.length) return [0];
    const [res] = await sequelize.query(`UPDATE dtm_spaces SET ${sets.join(", ")} WHERE ${whereSql(where, params, "x")}`, { replacements: params, transaction });
    return [Number((res && res.affectedRows) || 0)];
  },
};

module.exports = { Calendar, Booking, Space };
