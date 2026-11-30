const express = require("express");
const Joi = require("joi");
const {pipeline} = require("node:stream/promises");
const { requireAdmin, requirePermission } = require("../../middlewares/auth.middleware");
const { validate } = require("../../middlewares/validate.middleware");
const { parseListQuery,listQuerySchema } = require("../../helpers/pagination.helper");
const { day } = require("../dashboard/dashboard.validator");
const access = require("../../services/identity-access.service");
const response = require("../../helpers/response.helper");
const service = require("./incidents.service");
const storage = require("../../services/s3.service");

const router=express.Router();
router.use(requireAdmin);
router.use((_req,res,next)=>{res.setHeader("Cache-Control","private, no-store");next();});
const id=Joi.number().integer().min(1).max(Number.MAX_SAFE_INTEGER).required();
const params=Joi.object({id});
const status=Joi.string().valid(...service.statuses);
const filters=listQuerySchema(Object.keys(service.sorts)).keys({status,sent_from:day("Sent from"),sent_to:day("Sent to"),booking_number:Joi.string().max(50),space_id:Joi.number().integer().min(1)}).and("booking_number","space_id").custom((q,h)=>q.sent_from && q.sent_to && q.sent_from>q.sent_to?h.message("The end date must be on or after the start date."):q);
const send=(res,r)=>r.status==="1"?response.success(res,r.message,r.type,r.data):response.error(res,r.message,r.code,r.type);
const unlocked=(req,res,next)=>access.isRevealed(req.adminAuthId)?next():response.error(res,"Enter your access code to open report details.",403,"access_code_required");

router.get("/",requirePermission("incidents.list"),validate(filters,"query"),async(req,res)=>{
  const q=req.validQuery;
  return response.success(res,"Guest Injury Incident Reports","incident_list",await service.list(q,parseListQuery(q,{sortable:Object.keys(service.sorts),defaultSort:"id",defaultOrder:"desc"})));
});
router.get("/export.csv",requirePermission("incidents.list","incidents.export"),unlocked,validate(filters,"query"),async(req,res)=>{
  const r=await service.exportCsv(req.validQuery,req.admin.id);
  if(r.status!=="1") return send(res,r);
  res.attachment("guest-injury-incident-reports.csv").type("text/csv").send("\uFEFF"+r.data);
});
router.get("/:id",requirePermission("incidents.view"),validate(params,"params"),async(req,res)=>send(res,await service.detail(req.validParams.id,req.admin.id,access.isRevealed(req.adminAuthId))));
router.post("/:id/status",requirePermission("incidents.view","incidents.edit"),validate(params,"params"),validate(Joi.object({status:status.required(),previous:status.required()})),async(req,res)=>send(res,await service.changeStatus(req.validParams.id,req.validBody,req.admin.id)));
router.get("/:id/files/:fileId",requirePermission("incidents.view"),unlocked,validate(Joi.object({id,fileId:id}),"params"),async(req,res)=>{
  const [file]=await service.query("SELECT original_name,file_url FROM dtm_guest_injury_report_files WHERE report_id=:id AND id=:fileId AND status='attached'",req.validParams);
  if(!file)return response.error(res,"That attachment does not belong to this report.",404,"file_missing");
  const body=await storage.incidentDocument(file.file_url);
  if(!body)return response.error(res,"The attachment could not be retrieved. Try again.",503,"file_unavailable");
  await service.log(req.validParams.id,req.admin.id,"DOWNLOAD","Report attachment downloaded",{file_id:req.validParams.fileId});
  res.setHeader("X-Content-Type-Options","nosniff");
  res.attachment(String(file.original_name || "attachment").replace(/[\\/\r\n]/g,"_")).type("application/octet-stream");
  await pipeline(body,res);
});
module.exports=router;
