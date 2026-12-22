const crypto = require("node:crypto");
const Joi = require("joi");
const { QueryTypes } = require("sequelize");
const { sequelize } = require("../../bootstrap/database");
const { pageOf } = require("./pages.registry");
const response = require("../../helpers/response.helper");
const log = require("../../helpers/log.helper");

const limits = Object.freeze({
  title: 255,
  description: 500,
  canonical: 255,
  og_title: 255,
  og_description: 500,
  og_image: 500,
  twitter_title: 255,
  twitter_description: 500,
});
const keys = Object.keys(limits);
/* The name each field has on the admin's SEO panel, so a refusal reads like the screen and never like the code. */
const names = Object.freeze({
  title: "Page title",
  description: "Search description",
  canonical: "Canonical address",
  og_title: "Sharing title",
  og_description: "Sharing description",
  og_image: "Sharing picture",
  twitter_title: "X card title",
  twitter_description: "X card description",
});
const ADDRESS_FORM = "as a site path starting with /, or a full link starting with https://.";
const columns = "title, description, canonical, og_title, og_description, og_image, twitter_title, twitter_description";

/** Accepts ordinary public addresses and site-relative page or sharing picture addresses. */
function publicAddress(value, helpers) {
  if (/^\/(?![/\\])[^\s\\<>]*$/.test(value)) return value;
  if (helpers.state.path.at(-1) === "og_image" && /^[\w-]+\/(?:[\w.-]+\/)*[\w.-]+$/.test(value) && !value.split("/").includes("..")) return value;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password && !/[\s\\<>]/.test(value)) return value;
  } catch {
    /* An incomplete address is reported against its own field. */
  }
  return helpers.error("any.invalid");
}

const fields = Object.fromEntries(
  keys.map((key) => {
    let rule = Joi.string()
      .trim()
      .allow("")
      .max(limits[key])
      .pattern(/^[^<>]*$/);
    if (key === "canonical" || key === "og_image") rule = rule.custom(publicAddress);
    // Joi's own wording names the code's field and prints the pattern, which an admin cannot act on.
    return [
      key,
      rule.required().messages({
        "string.base": names[key] + " must be text.",
        "any.required": names[key] + " must be text.",
        "string.max": names[key] + " can have up to " + limits[key] + " characters.",
        "string.pattern.base": names[key] + " cannot include < or >.",
        "any.invalid": "Enter the " + names[key].toLowerCase() + " " + ADDRESS_FORM,
      }),
    ];
  }),
);
const body = Joi.object({
  token: Joi.string()
    .pattern(/^(none|[a-f0-9]{64})$/)
    .required(),
  fields: Joi.object(fields).required(),
});

/** Converts database nulls to input values and fingerprints exactly the editable fields. */
function snapshot(row) {
  const fields = Object.fromEntries(keys.map((key) => [key, row?.[key] ?? ""]));
  const token = row ? crypto.createHash("sha256").update(JSON.stringify(fields)).digest("hex") : "none";
  return { fields, token };
}

/** Reads or updates the metadata used by the visitor and crawler, with stale-edit protection. */
async function settings(key, isBuilder, input) {
  return sequelize.transaction(async (transaction) => {
    const options = { replacements: { key }, transaction, type: QueryTypes.SELECT };
    const exists = isBuilder
      ? (
          await sequelize.query(
            "SELECT id FROM dtm_page WHERE entry_key=:key AND kind='page' AND parent_id IS NULL AND content_type='blocks' AND deleted_date IS NULL LIMIT 1" +
              (input ? " FOR UPDATE" : ""),
            options,
          )
        ).length > 0
      : Boolean(pageOf(key));
    if (!exists) return { code: 404, message: "This page could not be found." };
    const [row] = await sequelize.query(
      "SELECT page_type, " + columns + " FROM seo_meta WHERE page_key=:key LIMIT 1" + (input ? " FOR UPDATE" : ""),
      options,
    );
    if (row && row.page_type !== "static") return { code: 409, message: "This address uses a different SEO record." };
    const current = snapshot(row);
    if (!input) return { data: current };
    if (input.token !== current.token)
      return { code: 409, message: "Someone changed the SEO settings. Reopen SEO to see the latest version." };
    const write = { transaction, replacements: { key, ...input.fields } };
    if (row) {
      await sequelize.query(
        "UPDATE seo_meta SET title=:title, description=:description, canonical=:canonical, og_title=:og_title, og_description=:og_description, og_image=:og_image, twitter_title=:twitter_title, twitter_description=:twitter_description, updated_at=UTC_TIMESTAMP() WHERE page_key=:key AND page_type='static'",
        write,
      );
    } else {
      await sequelize.query(
        "INSERT INTO seo_meta (page_key,page_type," +
          columns +
          ",created_at,updated_at) VALUES (:key,'static',:title,:description,:canonical,:og_title,:og_description,:og_image,:twitter_title,:twitter_description,UTC_TIMESTAMP(),UTC_TIMESTAMP())",
        write,
      );
    }
    return { data: snapshot(input.fields) };
  });
}

/** Answers the protected page SEO route and records successful metadata changes. */
const handle = (isBuilder) => async (req, res) => {
  const key = req.validParams.key;
  const saving = req.method === "PUT";
  try {
    const result = await settings(key, isBuilder, saving ? req.validBody : null);
    if (result.code) return response.error(res, result.message, result.code, "page_seo");
    if (saving)
      log.writeActivity({
        user: req.adminUser,
        logType: "Update",
        description: "Updated SEO settings for page " + key,
      });
    return response.success(res, saving ? "SEO settings saved." : "Page SEO settings", "page_seo", result.data);
  } catch (error) {
    const conflict = ["ER_DUP_ENTRY", "ER_LOCK_DEADLOCK"].includes(error.original?.code);
    return response.error(
      res,
      conflict
        ? "The SEO settings changed. Reopen SEO and try again."
        : "The SEO settings could not be opened or saved. Please try again.",
      conflict ? 409 : 503,
      "page_seo",
    );
  }
};
module.exports = { limits, body, settings, handle };
