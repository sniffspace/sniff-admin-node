const { createHash } = require("node:crypto");
const multer = require("multer");
const response = require("../../helpers/response.helper");
const s3 = require("../../services/s3.service");

const limit = 10 * 1024 * 1024;
const receive = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: limit + 1, files: 1, fields: 3, parts: 5, fieldSize: 1024, fieldNameSize: 64 },
}).single("file");

/**
 * Allows a single document only when the administrator submits multipart data.
 * @param {object} req - Authorised request.
 * @param {object} res - Express response.
 * @param {Function} next - Continue to the matching field validator.
 * @returns {void} Continues or sends a validation problem.
 */
function readFile(req, res, next) {
  if (!req.is("multipart/form-data")) return next();
  receive(req, res, error => {
    if (!error && req.file?.buffer.length && req.file.buffer.length <= limit) return next();
    const exceeded = error?.code === "LIMIT_FILE_SIZE" || req.file?.buffer.length > limit;
    return response.error(res, exceeded ? "Choose a PDF of up to 10 MB." : "Choose one PDF and try again.", 400, "file", { field: "file" });
  });
}

/**
 * Inspects PDF names outside length-delimited picture and page streams.
 * @param {string} source - Original bytes represented one to one by Latin-1 characters.
 * @returns {boolean} Whether the PDF contains a visible catalogue and no active document features.
 */
function passiveDocument(source) {
  // Image bytes may coincidentally contain strings such as /JS. Skip only complete direct-length streams.
  const stream = />>[ \t\r\n]*stream\r?\n/g;
  const parts = [];
  let start = 0;
  for (let match; (match = stream.exec(source));) {
    if (parts.length >= 10_000) return false;
    const header = source.slice(Math.max(start, match.index - 2048), match.index);
    const length = /\/Length\s+([0-9]{1,8})(?=\s*(?:\/|$))/.exec(header);
    if (!length) continue;
    const end = stream.lastIndex + Number(length[1]);
    if (!/^(?:\r?\n)?endstream\b/.test(source.slice(end, end + 16))) continue;
    parts.push(source.slice(start, stream.lastIndex));
    start = stream.lastIndex = end;
  }
  parts.push(source.slice(start));
  const structure = parts.join("\n");
  // Reject opaque object containers rather than treating their contents as verified page dictionaries.
  if (structure.split("#", 50_001).length > 50_000) return false;
  const names = structure.replace(/#([a-f0-9]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  return /\/Root\b/.test(names) && /\/Type\s*\/Catalog\b/.test(names) && /\/Type\s*\/Page\b/.test(names) &&
    !/\/(?:JavaScript|JS|Launch|EmbeddedFile|OpenAction|AA|RichMedia|XFA|SubmitForm|ImportData|Encrypt|ObjStm)\b/i.test(names);
}

/**
 * Checks the PDF signature, cross-reference pointer and trailer before using a content-addressed key.
 * @param {object} file - Bounded multipart document.
 * @returns {{key: string, url: string, bytes: number}|null} Proposed upload or a rejected file.
 */
function inspect(file) {
  const { originalname, mimetype, buffer } = file;
  if (mimetype !== "application/pdf" || !/^[^./\\\x00-\x1f][^/\\\x00-\x1f]{0,250}\.pdf$/i.test(originalname) ||
      /\.(?:php\d?|phtml|js|html?|svg|exe|bat|cmd|sh|ps1|com|scr|msi|vbs|jar|zip)\./i.test(originalname)) return null;
  const source = buffer.toString("latin1");
  if (!/^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(source)) return null;
  const end = /startxref\s+(\d{1,10})\s+%%EOF\s*$/.exec(source.slice(-1024));
  if (!end) return null;
  const offset = Number(end[1]);
  const index = source.slice(offset, offset + 1024);
  if (!/^(?:xref\b|\d+\s+\d+\s+obj\b[^]*?\/Type\s*\/XRef\b)/.test(index)) return null;
  if (!passiveDocument(source)) return null;
  const key = "brochures/" + createHash("sha256").update(buffer).digest("hex") + ".pdf";
  return { key, url: s3.publicUrl(key), bytes: buffer.length };
}

/**
 * Stores only a verified brochure. Durable public keys make retries refer to the same content.
 * @param {object} document - Verified document metadata.
 * @param {Buffer} body - Original PDF bytes.
 * @returns {Promise<boolean>} Whether the expected public file was stored.
 */
async function store(document, body) {
  const result = await s3.putObjects([{ key: document.key, body, contentType: "application/pdf" }]);
  return result.urls?.[0] === document.url;
}

module.exports = { readFile, inspect, store };
