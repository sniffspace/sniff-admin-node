// A host's monthly invoice file: made after "Mark as paid" (and again on request),
// in the same folder structure and under the same name the old admin used
// (owner, 2026-10-25: "node me same folder structure bana do"):
//   <node-admin>/media/pdf/invoice/invoice_<month>_<year>_<host id>.pdf
// INVOICE_PDF_DIR can point it at another folder - on the server it must be the
// folder the app's Invoices list reads (sniff-node's INVOICE_PDF_DIR).
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { ROOT } = require("../../../config/paths");
const { siteNow } = require("../../../helpers/clock.helper");
const { invoiceData } = require("./invoice.data");
const { buildInvoice, MONTHS } = require("./invoice.model");
const { renderInvoicePdf } = require("./invoice.pdf");

const folder = () => {
  const configured = String(process.env.INVOICE_PDF_DIR || "").trim();
  return configured ? path.resolve(configured) : path.join(ROOT, "media", "pdf", "invoice");
};
const fileNameOf = (hostId, month, year) => `invoice_${MONTHS[month - 1].toLowerCase()}_${year}_${Number(hostId)}.pdf`;
const fileOf = (hostId, month, year) => path.join(folder(), fileNameOf(hostId, month, year));
/** Where a host can download it (the public address of the folder), when one is set. */
const publicUrlOf = (hostId, month, year) => {
  const base = String(process.env.INVOICE_PDF_BASE_URL || "").trim().replace(/\/+$/, "");
  return base ? `${base}/${fileNameOf(hostId, month, year)}` : "";
};

/** The invoice file as it is now: whether it exists, when it was made, its size. */
const fileState = async (hostId, month, year) => {
  const file = fileOf(hostId, month, year);
  try {
    const st = await fs.promises.stat(file);
    return { exists: st.isFile(), file, name: path.basename(file), size: st.size, made_at: st.mtime.toISOString() };
  } catch {
    return { exists: false, file, name: path.basename(file), size: 0, made_at: null };
  }
};

/**
 * Makes (or makes again) the invoice file. Never throws: the answer says whether it
 * was made and, if not, why - a payment already saved must not fail because of it.
 * @returns {Promise<{made: boolean, reason: string, file?: string, name?: string, size?: number, url?: string}>}
 */
const makeInvoice = async (hostId, month, year) => {
  try {
    const got = await invoiceData(hostId, month, year);
    if (!got.ok) return { made: false, reason: got.reason };
    const inv = buildInvoice(got.data, { hostId, month, year, today: siteNow().slice(0, 10) });
    const pdf = await renderInvoicePdf(inv, { siteUrl: String(process.env.INVOICE_SITE_URL || "https://www.sniffspace.com.au").trim() });
    const dir = folder();
    await fs.promises.mkdir(dir, { recursive: true });
    const file = fileOf(hostId, month, year);
    /* Written beside it first, then put in place: a host downloading at that moment never gets half a file. */
    const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
    await fs.promises.writeFile(temp, pdf);
    try {
      await fs.promises.rename(temp, file);
    } catch (error) {
      await fs.promises.unlink(temp).catch(() => {});
      throw error;
    }
    return { made: true, reason: "", file, name: path.basename(file), size: pdf.length, url: publicUrlOf(hostId, month, year), rows: inv.pages.reduce((n, p) => n + p.length, 0) };
  } catch (error) {
    console.error("[finance] invoice not made:", error.message);
    return { made: false, reason: `The invoice file could not be written (${error.code || error.message}). Check that ${folder()} exists and can be written to.` };
  }
};

module.exports = { makeInvoice, fileState, fileOf, fileNameOf, folder, publicUrlOf };
