const crypto = require('node:crypto');
const { QueryTypes } = require('sequelize');
const { sequelize } = require('../../bootstrap/database');
const { siteNow } = require('../../helpers/clock.helper');
const select = (sql, replacements) => sequelize.query(sql, { type: QueryTypes.SELECT, replacements });
const SQL = {
  page: 'SELECT header_id,footer_id FROM dtm_page WHERE main_entry=:entry AND deleted_date IS NULL',
  parts:
    "SELECT m.id,m.kind,m.entry_key,COALESCE(r.version_no,m.version_no) AS version,COALESCE(r.content_hash,m.content_hash) AS hash,COALESCE(r.content,m.content) AS content FROM dtm_page m LEFT JOIN dtm_page r ON r.id=(SELECT d.id FROM dtm_page d WHERE d.parent_id=m.id AND d.kind='revision' AND d.state='scheduled' AND d.publish_at<=:now ORDER BY d.publish_at DESC,d.version_no DESC LIMIT 1) WHERE (m.main_entry IN (:entries) OR (m.kind='shared_part' AND m.id IN (:ids))) AND m.parent_id IS NULL AND m.deleted_date IS NULL AND m.content_type='blocks' AND m.serve_from_builder=1 AND (r.id IS NOT NULL OR m.state='published')",
};

/**
 * Resolves the header, footer and referenced live sections of an unsaved page in two bounded reads.
 *
 * @param {string} key - The page being edited.
 * @param {string[]} keys - Unique Saved section keys from the unsaved content.
 * @returns {Promise<object>} The shared parts as used by the visitor renderer.
 */
async function resolve(key, keys) {
  const [page = {}] = await select(SQL.page, { entry: 'page:' + key });
  const entries = [
    'shared_part:site_header',
    'shared_part:site_footer',
    ...keys.map((k) => 'saved_section:' + k),
  ];
  const ids = [page.header_id, page.footer_id].map(Number).filter((n) => n > 0);
  const rows = await select(SQL.parts, { entries, ids: ids.length ? ids : [-1], now: siteNow(new Date()) });
  const parts = new Map();
  for (const r of rows) {
    const text = String(r.content);
    if (crypto.createHash('sha256').update(text).digest('hex') !== r.hash) continue;
    let doc;
    try {
      doc = JSON.parse(text);
    } catch {
      continue;
    }
    if (!Array.isArray(doc?.sections)) continue;
    const part = { key: r.entry_key, version: Number(r.version), sections: doc.sections };
    parts.set(r.kind + ':' + r.entry_key, part);
    if (r.kind === 'shared_part') parts.set(Number(r.id), part);
  }
  const slot = (id, name) =>
    id == null
      ? (parts.get('shared_part:site_' + name) ?? null)
      : Number(id) === 0
        ? { hidden: true }
        : (parts.get(Number(id)) ?? null);
  const saved = Object.fromEntries(
    keys.flatMap((k) => {
      const p = parts.get('saved_section:' + k);
      return p ? [[k, p]] : [];
    })
  );
  return { header: slot(page.header_id, 'header'), footer: slot(page.footer_id, 'footer'), saved };
}
module.exports = { resolve, SQL };
