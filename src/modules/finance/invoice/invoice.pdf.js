// Draws the host invoice with the OLD admin's design (pdf/transaction.php rendered
// by html2pdf): every position, size and colour below was measured from a PDF the
// old code itself made (A4, PDF points, origin bottom-left - the numbers read the
// same way as in that file). Owner, 2026-10-25: "same design ... node way, not php".
//
// The table follows the old layout rule too (measured on 403 real invoices): a
// cell never wraps - a longer line widens the details column and the table stays
// centred on the page. The one place it does not copy the old output: once the
// table would pass the page's margins, the old one ran off the right edge and the
// last amounts were cut off (5 of 403 real invoices in 2026). Here the column
// stops at the margins and the line wraps instead.
const path = require("path");
const PDFDocument = require("pdfkit");

const LOGO = path.join(__dirname, "../../../../media/branding/invoice-logo.png");

const H = 841.89; // A4 height
const W = 595.276; // A4 width (TCPDF's)
const TOP = 827.72; // page top margin (5 mm)
const BOTTOM = 14.17; // page bottom margin (5 mm)

const GREY = "#807882";
const BLACK = "#000000";
const GREEN = "#53a92e";
const BAND = "#e3ffd8";
const CREDIT = "#ebffe2";
const DEBIT = "#ffe9e9";
const WHITE = "#ffffff";

/*
 * The table: Date 68.04, Details 198.43 (or wider), then three columns sized by
 * their headings; centred on the page - x0 = 25.66 for the standard 543.95.
 * Borders are 0.81pt strips ending 0.03pt past each cell's colour.
 */
const WIDTHS = [68.04, 198.43, 93.27, 89.2, 95.01];
const FIXED = WIDTHS[0] + WIDTHS[2] + WIDTHS[3] + WIDTHS[4];
const PAD = 3.75; // a line's width + this = the details column it needs
const MARGIN = 14.17;
const STANDARD_X0 = 25.66;
const LINE = 0.81;
const HEAD = { height: 24.9, baseline: 16.3, labels: [["DATE", 45.36, "date"], ["TRANSACTION DETAILS", 130.39, "details"], ["BOOKING FEES", 298.11, "money"], ["SERVICE FEES", 391.38, "money"], ["HOST PAYABLE", 480.57, "money"]] };
const ROW = { height: 28.505, pitch: 11.19, single: 17.21, bold: 11.69, firstLine: 22.88 };
const TOTAL = { height: 28.56, baseline: 17.35, labelRight: 290.61 };
const PAY = { x: 29.17, first: 25.69, pitch: 16.71, block: 96.84 };

/**
 * Selects a font with kerning switched off for this document only: the old file
 * (TCPDF) sets every character at its plain width, and so do the widths that
 * decide where a line wraps.
 */
const useFont = (doc, font, size) => {
  doc.font(font).fontSize(size);
  const afm = doc._font && doc._font.font;
  if (afm && afm.getKernPair && !afm.noKerning) {
    afm.getKernPair = () => 0;
    afm.noKerning = true;
  }
  return doc;
};
const widthOf = (doc, text, font, size) => useFont(doc, font, size).widthOfString(text);

/** Text with its baseline at PDF height y (the old file's numbers, read bottom-up). */
const write = (doc, text, x, y, { font = "Helvetica", size = 10, color = BLACK, link } = {}) => {
  if (text === "") return;
  useFont(doc, font, size).fillColor(color).text(text, x, H - y, { lineBreak: false, baseline: "alphabetic" });
  /* The old file links the website and email lines; the link box covers the words. */
  if (link) doc.link(x, H - y - size * 0.718, doc.widthOfString(text), size, link);
};
/** A filled box given by its PDF bottom y and height. */
const fill = (doc, x, y, w, h, color) => doc.rect(x, H - (y + h), w, h).fill(color);

/** Greedy word wrap, the way html2pdf breaks a paragraph. */
const wrap = (doc, text, width, font, size) => {
  useFont(doc, font, size);
  const out = [];
  for (const paragraph of String(text).split("\n")) {
    let line = "";
    for (const word of paragraph.split(" ")) {
      const next = line ? `${line} ${word}` : word;
      if (line && doc.widthOfString(next) > width) {
        out.push(line);
        line = word;
      } else line = next;
    }
    out.push(line);
  }
  return out.length ? out : [""];
};

/* ---------------- the pieces ---------------- */

const header = (doc, siteUrl) => {
  fill(doc, 14.17, 750.14, 566.94, 77.58, BAND);
  doc.image(LOGO, 21.67, H - (761.18 + 55.5), { width: 115.5, height: 55.5 });
  if (siteUrl) doc.link(21.67, H - (761.18 + 55.5), 115.5, 55.5, siteUrl);
  const grey = { color: GREY };
  write(doc, "Emu Plains, NSW 2750", 412.62, 811.2, grey);
  write(doc, "Website:", 412.62, 788.7, grey);
  write(doc, "www.sniffspace.com.au", 451.52, 788.7, { ...grey, link: siteUrl || undefined });
  write(doc, "Email:", 412.62, 774.15, grey);
  write(doc, " support@sniffspace.com.au ", 440.4, 774.15, { ...grey, link: "mailto:support@sniffspace.com.au" });
  write(doc, "ABN: 78 645 293 992", 412.62, 759.6, grey);
};

/**
 * "Billed to" (left) and "Tax Invoice" (right); answers the block's bottom.
 * The old renderer measures the block in a first pass that wraps each line at
 * 253.47pt (the cell's padding taken off twice) but draws it wrapped at 268.47pt:
 * a line between the two makes the block one line taller than what is drawn.
 * Both passes are kept, so the table starts where the old one does.
 */
const details = (doc, inv) => {
  const top = 742.64;
  const lines = [];
  const grid = (i) => top - 16.43 - 13.5 * i;
  let i = 0;
  let sized = 1;
  lines.push({ text: "Billed to,", y: grid(i++), color: GREY });
  for (const piece of wrap(doc, inv.host.name, 268.47, "Helvetica-Bold", 10)) lines.push({ text: piece, y: grid(i++) - 0.14, font: "Helvetica-Bold" });
  sized += wrap(doc, inv.host.name, 253.47, "Helvetica-Bold", 10).length;
  for (const field of [inv.host.address, inv.host.abnLine, inv.host.businessLine]) {
    if (!field) continue; // an empty paragraph takes no room in the old layout
    for (const piece of wrap(doc, field, 268.47, "Helvetica", 10)) lines.push({ text: piece, y: grid(i++) });
    sized += wrap(doc, field, 253.47, "Helvetica", 10).length;
  }
  let y = grid(i - 1) - 24.3;
  for (const s of inv.summary) {
    lines.push({ text: s, y, color: GREY });
    y -= 13.5;
  }
  const leftHeight = 84.61 + 13.5 * (Math.max(sized, i) - 1);
  const height = Math.max(leftHeight, 113.71);
  fill(doc, 14.17, top - height, 283.47, height, WHITE);
  fill(doc, 297.64, top - height, 283.47, height, WHITE);
  for (const l of lines) write(doc, l.text, 21.67, l.y, { font: l.font, color: l.color || BLACK });
  write(doc, "Tax Invoice", 312.64, top - 35.41, { font: "Helvetica-Bold", size: 22.5, color: GREEN });
  write(doc, `Host Account Number #${inv.host.accountNo}`, 312.64, top - 59.03, { color: GREY });
  write(doc, `Date: ${inv.issued}`, 312.64, top - 72.53, { color: GREY });
  write(doc, `Statement Period: ${inv.statementPeriod}`, 312.64, top - 96.97, { font: "Helvetica-Bold" });
  return top - height;
};

/**
 * One page's table: html2pdf never wraps a cell, so the details column is as wide as
 * its widest line needs (never narrower than 35%) and the table is centred. Past the
 * margins the column stops and lines wrap (the old table ran off the page there).
 */
const layoutFor = (doc, rows) => {
  let widest = 0;
  for (const r of rows) {
    widest = Math.max(widest, widthOf(doc, r.booking, "Helvetica-Bold", 10.5));
    for (const line of String(r.description).split("\n")) widest = Math.max(widest, widthOf(doc, line, "Helvetica", 10.5));
  }
  const natural = Math.max(WIDTHS[1], widest + PAD);
  /* The old table is centred, never starts left of the margin, and may run to the page's edge; past the edge it was cut off. */
  const capped = natural > W - MARGIN - FIXED;
  const details = capped ? W - 2 * MARGIN - FIXED : natural;
  const x0 = Math.max(MARGIN, (W - (FIXED + details)) / 2);
  const widths = [WIDTHS[0], details, WIDTHS[2], WIDTHS[3], WIDTHS[4]];
  const cols = [];
  let x = x0;
  for (const w of widths) {
    cols.push({ fillX: x, fillW: w, left: x - 0.02, right: x + w + 0.03, textX: x + 2.25 });
    x += w;
  }
  cols[0].textX = x0 + 3; // the date cell's text sits 3pt in
  return { x0, dx: x0 - STANDARD_X0, extra: details - WIDTHS[1], cols, wrapAt: capped ? details - PAD : Infinity };
};
const linesOf = (doc, row, L) => (L.wrapAt === Infinity ? String(row.description).split("\n") : wrap(doc, row.description, L.wrapAt, "Helvetica", 10.5));

/** The vertical border strips of one table row between y bottom and top, skipping `skip` boundaries. */
const verticals = (doc, L, bottom, top, skip = []) => {
  const xs = [L.cols[0].left, ...L.cols.map((c) => c.right)];
  xs.forEach((x, k) => {
    if (skip.includes(k)) return;
    fill(doc, k === 0 ? x : x - LINE, bottom, LINE, top - bottom, BLACK);
  });
};
const horizontal = (doc, L, y) => fill(doc, L.cols[0].left, y, L.cols[4].right - L.cols[0].left, LINE, BLACK);

const tableHead = (doc, L, top) => {
  const bottom = top - HEAD.height;
  fill(doc, L.cols[0].left, top - LINE, L.cols[4].right - L.cols[0].left, LINE, BLACK);
  horizontal(doc, L, bottom);
  verticals(doc, L, bottom, top);
  for (const [label, x, kind] of HEAD.labels) {
    const shift = L.dx + (kind === "money" ? L.extra : kind === "details" ? L.extra / 2 : 0);
    write(doc, label, x + shift, top - HEAD.baseline, { font: "Helvetica-Bold", size: 10.5 });
  }
  return bottom;
};

const rowHeight = (lines) => ROW.height + ROW.pitch * (lines - 1);

/*
 * Cell by cell, as the old renderer paints them: a cell's colour, then its borders,
 * then the next cell's colour - which covers the first 0.03pt of the border before it.
 */
const dataRow = (doc, L, top, row, lines) => {
  const height = rowHeight(lines.length);
  const bottom = top - height;
  L.cols.forEach((c, k) => {
    fill(doc, c.fillX, bottom, c.fillW, height, row.debit ? DEBIT : CREDIT);
    if (k === 0) fill(doc, c.left, bottom, LINE, height, BLACK);
    fill(doc, c.right - LINE, bottom, LINE, height, BLACK);
    fill(doc, c.left, bottom, c.right - c.left, LINE, BLACK);
  });
  const middle = top - ROW.single - (ROW.pitch * (lines.length - 1)) / 2;
  const t = { size: 10.5 };
  write(doc, row.date, L.cols[0].textX, middle, t);
  write(doc, row.booking, L.cols[1].textX, top - ROW.bold, { ...t, font: "Helvetica-Bold" });
  lines.forEach((line, k) => write(doc, line, L.cols[1].textX, top - ROW.firstLine - ROW.pitch * k, t));
  write(doc, row.bookingFees, L.cols[2].textX, middle, t);
  write(doc, row.serviceFees, L.cols[3].textX, middle, t);
  write(doc, row.hostPayable, L.cols[4].textX, middle, t);
  return bottom;
};

const notFoundRow = (doc, L, top) => {
  const bottom = top - ROW.height;
  fill(doc, L.x0, bottom, L.cols[4].fillX + L.cols[4].fillW - L.x0, ROW.height, DEBIT);
  horizontal(doc, L, bottom);
  verticals(doc, L, bottom, top, [1, 2, 3, 4]);
  const label = "Record Not Found";
  write(doc, label, 298.365 + L.dx + L.extra / 2 - widthOf(doc, label, "Helvetica-Bold", 10.5) / 2, top - 17.36, { font: "Helvetica-Bold", size: 10.5 });
  return bottom;
};

const totalRow = (doc, L, top, inv) => {
  const bottom = top - TOTAL.height;
  horizontal(doc, L, bottom);
  verticals(doc, L, bottom, top, [1]);
  const b = { font: "Helvetica-Bold", size: 10.5 };
  write(doc, "TOTAL", TOTAL.labelRight + L.dx + L.extra - widthOf(doc, "TOTAL", b.font, b.size), top - TOTAL.baseline, b);
  write(doc, inv.totalsRow.bookingFees, L.cols[2].textX, top - TOTAL.baseline, b);
  write(doc, inv.totalsRow.serviceFees, L.cols[3].textX, top - TOTAL.baseline, b);
  write(doc, inv.totalsRow.hostPayable, L.cols[4].textX, top - TOTAL.baseline, b);
  return bottom;
};

const paymentInfo = (doc, below, inv) => {
  let y = below - PAY.first;
  for (const line of inv.paymentLines) {
    write(doc, line, PAY.x, y, { size: 12 });
    y -= PAY.pitch;
  }
};

/**
 * The invoice as PDF bytes.
 * @param {ReturnType<import("./invoice.model").buildInvoice>} inv
 * @param {{siteUrl?: string}} [options]   where the logo and website line link to
 * @returns {Promise<Buffer>}
 */
const renderInvoicePdf = (inv, { siteUrl = "https://www.sniffspace.com.au" } = {}) =>
  new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: [W, H],
      margin: 0,
      autoFirstPage: false,
      info: { Title: inv.fileName, Author: "sniffspace", Subject: "sniffspace invoice", Keywords: "www.sniffspace.com.au" },
    });
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    try {
      const newPage = () => doc.addPage({ size: [W, H], margin: 0 });
      newPage();
      header(doc, siteUrl);
      /* Each page holds its own table (the old template starts a new one per page), so each is laid out alone. */
      let L = layoutFor(doc, inv.pages[0] || []);
      let y = tableHead(doc, L, details(doc, inv));
      if (inv.empty) {
        notFoundRow(doc, L, y);
        doc.end();
        return;
      }
      inv.pages.forEach((rows, p) => {
        if (p > 0) {
          newPage();
          header(doc, siteUrl);
          L = layoutFor(doc, rows);
          y = tableHead(doc, L, 742.66);
        }
        for (const row of rows) {
          const lines = linesOf(doc, row, L);
          if (y - rowHeight(lines.length) < BOTTOM) {
            // the old renderer's own page break: a new page, the table head repeated, no banner
            newPage();
            y = tableHead(doc, L, TOP);
          }
          y = dataRow(doc, L, y, row, lines);
        }
      });
      if (y - TOTAL.height < BOTTOM) {
        newPage();
        y = tableHead(doc, L, TOP);
      }
      y = totalRow(doc, L, y, inv);
      if (y - PAY.block < BOTTOM) {
        newPage();
        y = TOP;
      }
      paymentInfo(doc, y, inv);
      doc.end();
    } catch (error) {
      reject(error);
    }
  });

module.exports = { renderInvoicePdf, wrap, LOGO, layoutFor, useFont };
