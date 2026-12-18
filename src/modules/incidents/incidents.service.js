const { sequelize } = require("../../bootstrap/database");
const { ok, fail } = require("../finance/finance.helper");
const { spaceTime } = require("../../helpers/space-time.helper");
const { addDays } = require("../dashboard/dashboard.helper");
const { numberMatches, searchWords, wordGroups } = require("../../helpers/search.helper");

const statuses = ["new","reviewed","closed"];
const sorts = {id:"r.id", reference:"r.reference", status:"r.status", booking_number:"r.booking_number", space_name:"r.space_name", incident_date:"r.incident_date", created_date:"r.created_date"};
const columns = "r.id,r.reference,r.status,r.booking_number,r.space_id,r.space_name,r.incident_date,r.created_date,r.user_id";
const clockColumns = "s.id AS linked_space_id,s.state,s.latitude,s.longitude,h.usertimezone AS hostUserTimeZone";
const reportFrom = " FROM dtm_guest_injury_report r LEFT JOIN dtm_spaces s ON s.id=r.space_id LEFT JOIN dtm_user h ON h.id=s.userid";
const query = async (sql,replacements,transaction) => (await sequelize.query(sql,{replacements,transaction}))[0];

function filters(q) {
  const terms=[], values={};
  if(q.status){terms.push("r.status = :status");values.status=q.status;}
  /* Owner, 18 Dec 2026: every word must be found (AND), each anywhere in any field (OR); a number is also the id. */
  const found=wordGroups(searchWords(q.search).map((text)=>({text})),(w)=>[
    `r.reference LIKE ${w.like} COLLATE utf8mb4_unicode_ci`,`r.booking_number LIKE ${w.like}`,`r.space_name LIKE ${w.like} COLLATE utf8mb4_unicode_ci`,
    `r.guest_full_name LIKE ${w.like} COLLATE utf8mb4_unicode_ci`,`r.guest_email LIKE ${w.like} COLLATE utf8mb4_unicode_ci`,...numberMatches(["r.id"], w.num, w.like)]);
  if(found.sql){terms.push(found.sql);Object.assign(values,found.replacements);}
  if(q.sent_from){terms.push("r.created_date >= :start");values.start=q.sent_from+" 00:00:00";}
  if(q.sent_to){terms.push("r.created_date < :end");values.end=addDays(q.sent_to,1)+" 00:00:00";}
  if(q.booking_number){terms.push("r.booking_number = :number AND r.space_id = :space");values.number=q.booking_number;values.space=q.space_id;}
  return { where:terms.length?terms.join(" AND "):"1=1", values };
}

/**
 * Formats the submitted Sydney wall time without exposing location coordinates in the report.
 * @param {object} row - Report columns and its space's time zone context.
 * @returns {object} The public report fields with a local display timestamp.
 */
function formatReport({ linked_space_id, state, latitude, longitude, hostUserTimeZone, ...report }) {
  const context = linked_space_id ? { space_id: linked_space_id, state, latitude, longitude, hostUserTimeZone } : null;
  return { ...report, created_space_time: spaceTime(report.created_date, context, "sydney") };
}

/** Retrieves the selected reports using the existing report indexes and bounded pagination. */
async function list(q,paging) {
  const f=filters(q);
  const [[count],rows]=await Promise.all([
    query("SELECT COUNT(*) AS total FROM dtm_guest_injury_report r WHERE "+f.where,f.values),
    query("SELECT "+columns+","+clockColumns+reportFrom+" WHERE "+f.where+" ORDER BY "+(sorts[paging.sort] || sorts.id)+(paging.order==="asc"?" ASC, r.id ASC":" DESC, r.id DESC")+" LIMIT :limit OFFSET :offset",{...f.values,limit:paging.limit,offset:paging.offset})]);
  const total=Number(count.total);
  return {rows:rows.map(formatReport),total,page:paging.page,per_page:paging.perPage,total_pages:Math.max(1,Math.ceil(total/paging.perPage))};
}

const log = (id,admin,action,summary,changes,tx) => sequelize.query("INSERT INTO dtm_guest_injury_report_logs (report_id,user_id,actor_role,action,summary,changes,createdAt) VALUES (:id,:admin,'admin',:action,:summary,:changes,UTC_TIMESTAMP())",
  {replacements:{id,admin,action,summary,changes:changes?JSON.stringify(changes):null},transaction:tx});

/** Resolves shared invitation references using the guest and space of the submitted report. */
function bookingLink(rows,guest) {
  if (!rows.length) return null;
  if (rows.length===1) return Number(rows[0].id);
  const match=guest && rows.find(row=>Number(row.user_id)===Number(guest));
  if (match) return Number(match.id);
  const parents=[...new Set(rows.map(row=>Number(row.ref_id || 0)))];
  return parents.length===1 && parents[0]>0 ? parents[0] : Number((rows.find(row=>!Number(row.ref_id)) || rows[0]).id);
}

/** Returns a report's original questions, attached files and status history to an authorised reviewer. */
async function detail(id,admin,revealed) {
  const sensitive=revealed?",r.guest_full_name,r.guest_email,r.guest_mobile,r.health_consent_recorded_at,r.declaration_agreed_recorded_at":"";
  const [report]=await query("SELECT "+columns+","+clockColumns+sensitive+reportFrom+" WHERE r.id=:id",{id});
  if(!report)return fail(404,"not_found","That incident report does not exist.");
  const [bookings,answers,files,events]=await Promise.all([
    query("SELECT id,user_id,ref_id FROM dtm_booking WHERE booking_id=:number AND space_id=:space AND COALESCE(is_deleted,0)=0 ORDER BY id",{number:report.booking_number,space:report.space_id}),
    revealed?query("SELECT id,section_title,field_label,item_number,answer_text FROM dtm_guest_injury_report_answers WHERE report_id=:id ORDER BY sort_order,id",{id}):[],
    revealed?query("SELECT id,original_name,field_key,size_bytes FROM dtm_guest_injury_report_files WHERE report_id=:id AND status='attached' ORDER BY sort_order,id",{id}):[],
    query("SELECT id,action,createdAt FROM dtm_guest_injury_report_logs WHERE report_id=:id ORDER BY id DESC LIMIT 50",{id})]);
  if(revealed) await log(id,admin,"VIEW","Incident report details opened",null);
  const history = events.map(event => ({
    ...event,
    created_space_time: report.linked_space_id ? spaceTime(event.createdAt, report) : null,
  }));
  return ok("Incident report","incident_report",{report:{...formatReport(report),booking_id:bookingLink(bookings,report.user_id)},answers,files,events:history,revealed});
}

/** Changes only the review status and records the before and after values atomically. */
const changeStatus = (id,body,admin) => sequelize.transaction(async tx=>{
  const [row]=await query("SELECT status FROM dtm_guest_injury_report WHERE id=:id FOR UPDATE",{id},tx);
  if(!row)return fail(404,"not_found","That incident report does not exist.");
  const current=row.status || "new";
  if(current!==body.previous)return fail(409,"changed","Another reviewer changed the status. Reload the report.");
  if(current!==body.status){
    await sequelize.query("UPDATE dtm_guest_injury_report SET status=:status,updated_date=UTC_TIMESTAMP() WHERE id=:id",{replacements:{id,status:body.status},transaction:tx});
    await log(id,admin,"STATUS","Report status changed to "+body.status,{from:current,to:body.status},tx);
  }
  return ok("Report status saved.","report_status",{status:body.status});
});

/** Exports the filtered reports with their answers in form order. */
async function exportCsv(q,admin) {
  const f=filters(q);
  const reports=await query("SELECT "+columns+",r.guest_full_name,r.guest_email,r.guest_mobile FROM dtm_guest_injury_report r WHERE "+f.where+" ORDER BY r.id DESC LIMIT 1001",f.values);
  if(reports.length>1000)return fail(400,"too_many","Narrow the filters to export up to 1,000 reports.");
  if(!reports.length)return fail(404,"empty","No incident reports match the filters.");
  const ids=reports.map(r=>r.id);
  const answers=await query("SELECT report_id,section_id,field_key,field_label,item_number,answer_text FROM dtm_guest_injury_report_answers WHERE report_id IN (:ids) ORDER BY sort_order,id",{ids});
  const headings=new Map(),byReport=new Map();
  for(const a of answers){
    const key=JSON.stringify([a.section_id,a.field_key,a.item_number]);
    headings.set(key,(a.field_label || a.field_key)+(a.item_number?" ("+a.item_number+")":""));
    if(!byReport.has(a.report_id))byReport.set(a.report_id,new Map());
    byReport.get(a.report_id).set(key,a.answer_text);
  }
  const cell=value=>{let s=value instanceof Date?value.toISOString():String(value??"");if(/^[=+@\-\t\r]/.test(s))s="'"+s;return '"'+s.replace(/"/g,'""')+'"';};
  const lines=[["Reference","Status","Sent","Booking number","Space","Guest name","Guest email","Guest mobile","Incident date",...headings.values()]];
  for(const r of reports)lines.push([r.reference,r.status,r.created_date,r.booking_number,r.space_name,r.guest_full_name,r.guest_email,r.guest_mobile,r.incident_date,...Array.from(headings.keys(),key=>byReport.get(r.id)?.get(key))]);
  await log(null,admin,"EXPORT","Incident reports exported",{count:reports.length});
  return ok("Report export","report_export",lines.map(line=>line.map(cell).join(",")).join("\r\n"));
}
module.exports={statuses,sorts,filters,list,detail,changeStatus,exportCsv,log,query,bookingLink};
