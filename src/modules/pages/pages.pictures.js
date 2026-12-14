const { QueryTypes } = require("sequelize");
const { sequelize } = require("../../bootstrap/database");
const { checkOptions } = require("../builder/builder.config");

/** Accepts only a picture in a configured media library origin and folder. */
function isLibraryPicture(value) {
  if (typeof value !== "string" || !value.startsWith("https://") || value.length>2000) return false;
  try {
    const url=new URL(value);
    return !url.username && !url.password && !url.search && !url.hash && /^\/page-builder\/[a-z0-9/_-]+\.webp$/i.test(url.pathname) && checkOptions().mediaOrigins.includes(url.origin);
  } catch { return false; }
}

/** Verifies the library pictures referenced by the draft in one bound database read. */
async function confirmedPictures(edits) {
  const names=new Set();
  const visit=value=>{
    if (typeof value==="string") {if(isLibraryPicture(value)) names.add(value);}
    else if(value && typeof value==="object") Object.values(value).forEach(visit);
  };
  visit(edits);
  if(!names.size)return new Set();
  const rows=await sequelize.query("SELECT public_url FROM dtm_page_media WHERE public_url IN (:urls) AND mime_type LIKE 'image/%' AND deleted_date IS NULL",{replacements:{urls:[...names]},type:QueryTypes.SELECT});
  return new Set(rows.map(row=>row.public_url));
}
module.exports={isLibraryPicture,confirmedPictures};
