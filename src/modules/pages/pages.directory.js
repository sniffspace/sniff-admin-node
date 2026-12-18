const { sequelize } = require("../../bootstrap/database");
const { searchWords, wordGroups } = require("../../helpers/search.helper");
const { PAGES } = require("./pages.registry");
const { siteNow } = require("../../helpers/clock.helper");
const { GROUPS } = require("./pages.list");

const SORT = Object.freeze({
  position:"position", name:"page_name", path:"page_path", group:"page_group", status:"status_rank",
  published_date:"live_published_date", draft_date:"draft_updated_date"
});

/**
 * Joins shipped and database-created pages before applying the user's filters and pagination.
 *
 * @param {object} query - Checked search, group and publication state.
 * @param {object} paging - Checked sort direction and page boundaries.
 * @returns {Promise<{found:object[],total:number}>} One slice of page metadata and the exact total.
 */
async function directory(query,paging) {
  const replacements = {now:siteNow(),limit:paging.limit,offset:paging.offset};
  const location=query.state==="bin"?"IS NOT NULL":"IS NULL";
  const registry = PAGES.map((page,index)=>{
    Object.assign(replacements,{["k"+index]:page.key,["n"+index]:page.name,["a"+index]:page.path,["g"+index]:page.group});
    return `SELECT :k${index} AS screen_key, :n${index} AS page_name, :a${index} AS page_path, :g${index} AS page_group, ${index} AS position`;
  }).join(" UNION ALL ");
  const clauses = [];
  /* Owner, 18 Dec 2026: every word must be found, each anywhere in the name, the address or the screen key. */
  const typed=wordGroups(searchWords(query.search).map((text)=>({text})),(w)=>[`page_name LIKE ${w.like}`,`page_path LIKE ${w.like}`,`screen_key LIKE ${w.like}`]);
  if(typed.sql){Object.assign(replacements,typed.replacements);clauses.push(typed.sql);}
  if(query.group){replacements.group=GROUPS[query.group];clauses.push("page_group = :group");}
  if(query.status)clauses.push({scheduled:"scheduled_at IS NOT NULL",original:"draft_id IS NULL AND scheduled_at IS NULL AND live_version = 0 AND editor = 'native'",live:"main_state = 'published' AND live_version > 0",draft:"draft_id IS NOT NULL OR (editor = 'blocks' AND live_version = 0 AND scheduled_at IS NULL)"}[query.status]);
  const where=clauses.length?" WHERE "+clauses.map(c=>"("+c+")").join(" AND "):"";
  const directory = `WITH registered AS (${registry}), page_sources AS (
    SELECT r.*, m.id AS main_id, COALESCE(m.content_type, 'field_edits') AS content_type
    FROM registered r LEFT JOIN dtm_page m ON m.kind='page' AND m.parent_id IS NULL AND m.entry_key=r.screen_key
    WHERE m.deleted_date ${location}
    UNION ALL
    SELECT p.entry_key,p.name,CONCAT('/',TRIM(LEADING '/' FROM p.slug)),'Content pages',-CAST(p.id AS SIGNED),p.id,p.content_type
    FROM dtm_page p WHERE p.kind='page' AND p.parent_id IS NULL AND p.content_type='blocks' AND p.deleted_date ${location}
    AND NOT EXISTS (SELECT 1 FROM registered r WHERE r.screen_key=p.entry_key)
  ), page_directory AS (
    SELECT s.*, IF(s.content_type='blocks','blocks','native') AS editor,
      m.deleted_date AS deleted_date, IF(due.id IS NULL,m.state,'published') AS main_state,
      COALESCE(due.version_no,m.version_no,0) AS live_version,COALESCE(due.content_hash,m.content_hash) AS live_hash,
      COALESCE(due.updated_by,m.published_by) AS live_by, COALESCE(due.publish_at,IF(m.state='published',m.published_date,NULL)) AS live_published_date,
      upcoming.version_no AS scheduled_version, upcoming.publish_at AS scheduled_at, d.lock_version AS draft_revision,
      lu.firstname AS live_by_first,lu.lastname AS live_by_last,d.id AS draft_id,d.version_no AS draft_version,
      d.content_hash AS draft_hash,d.updated_by AS draft_by,d.updated_date AS draft_updated_date,
      du.firstname AS draft_by_first,du.lastname AS draft_by_last,
      CASE WHEN upcoming.id IS NOT NULL THEN 1
        WHEN d.id IS NOT NULL OR (s.content_type='blocks' AND m.version_no=0 AND due.id IS NULL) THEN 0
        WHEN due.id IS NOT NULL OR m.state='published' THEN 2 ELSE 3 END AS status_rank
    FROM page_sources s LEFT JOIN dtm_page m ON m.id=s.main_id LEFT JOIN dtm_page d ON d.open_draft_of=m.id
    LEFT JOIN dtm_page upcoming ON m.deleted_date IS NULL AND upcoming.id=(
      SELECT v.id FROM dtm_page v WHERE v.parent_id=m.id AND v.kind='revision' AND v.state='scheduled'
        AND v.publish_at > :now ORDER BY v.publish_at, v.version_no LIMIT 1)
    LEFT JOIN dtm_page due ON m.deleted_date IS NULL AND due.id=(
      SELECT v.id FROM dtm_page v WHERE v.parent_id=m.id AND v.kind='revision' AND v.state='scheduled'
        AND v.publish_at <= :now ORDER BY v.publish_at DESC, v.version_no DESC LIMIT 1)
    LEFT JOIN dtm_user lu ON lu.id=COALESCE(due.updated_by,m.published_by) LEFT JOIN dtm_user du ON du.id=d.updated_by
  ) `;
  const column=Object.hasOwn(SORT,paging.sort)?SORT[paging.sort]:SORT.position;
  const direction=paging.order==="desc"?"DESC":"ASC";
  const sql=`SELECT matched.*, COUNT(*) OVER() AS directory_total FROM (SELECT * FROM page_directory${where}) matched ORDER BY ${column} IS NULL, ${column} ${direction}, position ASC LIMIT :limit OFFSET :offset`;
  const [found] = await sequelize.query(directory + sql,{replacements});
  if (found.length) return {found, total:Number(found[0].directory_total ?? found.length)};
  if (!paging.offset) return {found,total:0};
  // Only an empty later page has no row to carry the matching count.
  const [[count]] = await sequelize.query(directory+"SELECT COUNT(*) AS total FROM page_directory"+where,{replacements});
  return {found,total:Number(count.total)};
}
module.exports={directory};
