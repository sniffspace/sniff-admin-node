const crypto = require("node:crypto");
const Joi = require("joi");
const { QueryTypes } = require("sequelize");
const { sequelize } = require("../../bootstrap/database");
const response = require("../../helpers/response.helper");
const log = require("../../helpers/log.helper");

/**
 * A required line of plain text, refused in plain words (the admin screen shows these under the field).
 *
 * @param {string} what - The field's everyday name, such as "question".
 * @param {number} max - The longest text the column holds.
 * @returns {Joi.StringSchema} The rule for that field.
 */
const text = (what, max) =>
  Joi.string()
    .trim()
    .min(1)
    .max(max)
    .pattern(/^[^<>]+$/)
    .required()
    .messages({
      "*": `Please enter the ${what}.`,
      "string.max": `The ${what} cannot be longer than ${max.toLocaleString("en-AU")} characters.`,
      "string.pattern.base": `Enter the ${what} without angle brackets.`,
    });
const body = Joi.object({
  question: text("question", 255),
  answer: text("answer", 10000),
  enabled: Joi.boolean().strict().required(),
  token: Joi.string().hex().length(64).required(),
});
const query = Joi.object({
  group: Joi.string().valid("home-guest", "home-host").required(),
  page: Joi.number().integer().min(1).max(100000).default(1),
});
const params = Joi.object({ id: Joi.number().integer().positive().required() });
const scope = "faq_group IN ('home-guest','home-host')";
const columns = "id,faq_group,question,answer,status";

/** Represents the original database row with a marker to prevent lost edits. */
function shape(row) {
  const result = {
    id: Number(row.id),
    group: row.faq_group,
    question: row.question ?? "",
    answer: row.answer ?? "",
    enabled: String(row.status ?? "1") !== "0",
  };
  return { ...result, token: crypto.createHash("sha256").update(JSON.stringify(result)).digest("hex") };
}

/** Serves one FAQ or one page of questions including hidden items, and saves authorised edits. */
async function handle(req, res) {
  const id = req.validParams?.id;
  const saving = req.method === "PUT";
  try {
    const result = await sequelize.transaction(async (transaction) => {
      const options = { type: QueryTypes.SELECT, transaction, replacements: { id } };
      if (!id) {
        const { group, page } = req.validQuery;
        const found = await sequelize.query(
          "SELECT " + columns + " FROM dtm_faq WHERE faq_group=:group ORDER BY sort_order,id LIMIT 26 OFFSET :offset",
          { ...options, replacements: { group, offset: (page - 1) * 25 } },
        );
        return { data: { rows: found.slice(0, 25).map(shape), more: found.length > 25 } };
      }
      const [row] = await sequelize.query(
        "SELECT " + columns + " FROM dtm_faq WHERE id=:id AND " + scope + (saving ? " FOR UPDATE" : ""),
        options,
      );
      if (!row) return { code: 404, message: "This homepage question could not be found." };
      const current = shape(row);
      if (!saving) return { data: current };
      const { question, answer, enabled, token } = req.validBody;
      if (token !== current.token)
        return { code: 409, message: "This question changed. Reopen it to see the latest wording." };
      const status = enabled ? "1" : "0";
      await sequelize.query(
        "UPDATE dtm_faq SET question=:question,answer=:answer,status=:status WHERE id=:id AND " + scope,
        { transaction, replacements: { id, question, answer, status } },
      );
      return { data: shape({ ...row, question, answer, status }) };
    });
    if (result.code) return response.error(res, result.message, result.code, "homepage_faq");
    if (saving)
      log.writeActivity({ user: req.adminUser, logType: "Update", description: "Updated homepage FAQ " + id });
    return response.success(res, saving ? "FAQ saved." : "Homepage FAQs", "homepage_faq", result.data);
  } catch {
    return response.error(res, "Homepage FAQs are unavailable. Please try again.", 503, "homepage_faq");
  }
}
module.exports = { body, query, params, handle };
