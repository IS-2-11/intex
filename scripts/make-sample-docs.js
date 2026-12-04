// Builds the SAMPLE accountability documents shown on /financial-reports for the client demo:
//   node scripts/make-sample-docs.js        writes public/assets/sample-docs/<file>.pdf
//
// EVERY DOCUMENT IS INVENTED. Each page carries a "SAMPLE DOCUMENT" band at the top, a faint SAMPLE
// watermark and a footer, so nobody can mistake it for a real record of Solomon Rise & Care
// Association. The figures match the presentation sample spending (scripts/presentation-sample.js):
// 2025 payments total $92,000 and January to October 2026 payments total $138,000.
// Documents that only a government office can issue (the certificate of incorporation, the Registrar's
// own annual-return form) are NOT imitated: the certificate is a placeholder page saying where the real
// scan goes, and the annual return is SR&C's own summary of what it filed.
//
// scripts/demo-extras.js loads SAMPLE_DOCS as `document` rows (title + " (sample)", file_path below).
// No libraries: a tiny PDF 1.4 writer with the built-in Helvetica fonts, ASCII text only.
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const OUT_DIR = path.join(__dirname, "..", "public", "assets", "sample-docs");
const ORG = "SOLOMON RISE AND CARE ASSOCIATION";
const ORG_LINE = "PO Box 739, Honiara, Solomon Islands  |  Charitable trust CT 134 of 2026 (Charitable Trusts Act, Cap. 55)";
const RATE_NOTE = "Amounts are in US dollars. The accounts are kept in Solomon Islands dollars (SBD) and converted at a sample rate of SBD 8.40 = USD 1.";

// ---- Helvetica widths (1/1000 em) for wrapping and right-aligned numbers ---------------------
const W = {};
"278 278 355 556 556 889 667 191 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 278 278 584 584 584 556 1015 667 667 722 722 667 611 778 722 278 500 667 556 833 722 778 667 778 722 667 611 722 667 944 667 667 611 278 278 278 469 556 333 556 556 500 556 556 278 556 556 222 222 500 222 833 556 556 556 556 333 500 278 556 500 722 500 500 500 334 260 334 584"
  .split(" ").forEach((w, i) => { W[String.fromCharCode(32 + i)] = Number(w); });
const textWidth = (s, size, bold = false) => [...s].reduce((sum, c) => sum + (W[c] || 556), 0) * size / 1000 * (bold ? 1.06 : 1);
const esc = (s) => String(s).replace(/[\\()]/g, (c) => `\\${c}`);
const money = (n) => (n < 0 ? "-" : "") + "$" + Math.abs(n).toLocaleString("en-US");
const pct = (n, total) => `${((n / total) * 100).toFixed(1)}%`;

// ---- A tiny page-layout engine --------------------------------------------------------------
const PAGE_W = 612, PAGE_H = 792, LEFT = 54, RIGHT = 558, TOP = 660, BOTTOM = 70;

function createDoc(title) {
  const pages = [];
  let ops, y;
  const newPage = () => { ops = []; pages.push(ops); y = TOP; };
  newPage();
  const need = (h) => { if (y - h < BOTTOM) newPage(); };
  const text = (x, yy, s, size = 10, bold = false, gray = 0) =>
    ops.push(`BT ${gray} g /${bold ? "F2" : "F1"} ${size} Tf ${x.toFixed(2)} ${yy.toFixed(2)} Td (${esc(s)}) Tj ET`);
  const line = (x1, yy, x2, width = 0.6, gray = 0.6) => ops.push(`q ${gray} G ${width} w ${x1} ${yy.toFixed(2)} m ${x2} ${yy.toFixed(2)} l S Q`);
  const wrap = (s, size, maxW, bold = false) => {
    const out = [];
    let cur = "";
    for (const word of String(s).split(/\s+/)) {
      const next = cur ? `${cur} ${word}` : word;
      if (textWidth(next, size, bold) > maxW && cur) { out.push(cur); cur = word; } else cur = next;
    }
    if (cur) out.push(cur);
    return out;
  };

  const api = {
    title(main, sub) {
      need(60);
      for (const l of wrap(main, 17, RIGHT - LEFT, true)) { text(LEFT, y, l, 17, true); y -= 21; }
      if (sub) { for (const l of wrap(sub, 10.5, RIGHT - LEFT)) { text(LEFT, y, l, 10.5, false, 0.25); y -= 14; } }
      y -= 8;
      return api;
    },
    h(s) { need(34); y -= 6; text(LEFT, y, s, 11.5, true); y -= 6; line(LEFT, y, RIGHT, 0.5, 0.75); y -= 14; return api; },
    p(s, size = 10) {
      for (const l of wrap(s, size, RIGHT - LEFT)) { need(size + 4); text(LEFT, y, l, size); y -= size + 4; }
      y -= 5;
      return api;
    },
    bullets(items, size = 10) {
      for (const item of items) {
        const lines = wrap(item, size, RIGHT - LEFT - 14);
        lines.forEach((l, i) => { need(size + 4); if (i === 0) text(LEFT + 2, y, "-", size); text(LEFT + 14, y, l, size); y -= size + 4; });
      }
      y -= 5;
      return api;
    },
    numbered(items, size = 10) {
      items.forEach(([head, body], n) => {
        const label = `${n + 1}. ${head}`;
        need(size + 18);
        text(LEFT, y, label, size, true); y -= size + 4;
        for (const l of wrap(body, size, RIGHT - LEFT - 14)) { need(size + 4); text(LEFT + 14, y, l, size); y -= size + 4; }
        y -= 4;
      });
      y -= 3;
      return api;
    },
    // rows: arrays of cells; numbers are right-aligned. opts.widths (sum <= 504), opts.header, opts.bold (row indexes)
    table(rows, { widths, header = true, bold = [] } = {}) {
      const size = 9.5;
      const xs = [LEFT];
      // A column is right-aligned when its body holds amounts or percentages.
      const body = header ? rows.slice(1) : rows;
      const numericCol = widths.map((_, c) => body.some((r) => typeof r[c] === "number" || /%$/.test(String(r[c]))));
      widths.forEach((w) => xs.push(xs[xs.length - 1] + w));
      rows.forEach((row, r) => {
        const isHead = header && r === 0;
        const isBold = isHead || bold.includes(r);
        const cellLines = row.map((cell, c) => (typeof cell === "number" ? [money(cell)] : wrap(String(cell), size, widths[c] - 8, isBold)));
        const h = Math.max(...cellLines.map((l) => l.length)) * (size + 3) + 6;
        need(h + 2);
        if (isHead) ops.push(`q 0.93 g ${LEFT} ${(y - h + size + 2).toFixed(2)} ${xs[xs.length - 1] - LEFT} ${h} re f Q`);
        cellLines.forEach((lines, c) => {
          lines.forEach((l, i) => {
            const yy = y - i * (size + 3);
            const x = numericCol[c] ? xs[c + 1] - 4 - textWidth(l, size, isBold) : xs[c] + 4;
            text(x, yy, l, size, isBold);
          });
        });
        y -= h;
        line(LEFT, y + size - 1, xs[xs.length - 1], 0.4, isHead || bold.includes(r + 1) ? 0.45 : 0.82);
      });
      y -= 10;
      return api;
    },
    fields(pairs) {
      for (const [label, value] of pairs) {
        const lines = wrap(value, 10, RIGHT - LEFT - 190);
        need(lines.length * 14 + 6);
        text(LEFT, y, label, 9.5, true, 0.2);
        lines.forEach((l, i) => text(LEFT + 190, y - i * 14, l, 10));
        y -= lines.length * 14;
        line(LEFT + 186, y + 9, RIGHT, 0.4, 0.8);
        y -= 6;
      }
      y -= 6;
      return api;
    },
    signatures(names) {
      need(70);
      y -= 26;
      const colW = (RIGHT - LEFT) / names.length;
      names.forEach((n, i) => {
        const x = LEFT + i * colW;
        line(x, y, x + colW - 24, 0.6, 0.3);
        text(x, y - 12, n, 9, true);
        text(x, y - 24, "Signature and date (sample, unsigned)", 8, false, 0.35);
      });
      y -= 40;
      return api;
    },
    space(h = 8) { y -= h; return api; },
  };

  api.render = () => {
    const total = pages.length;
    return pages.map((body, i) => {
      const chrome = [
        // Watermark first so everything else sits on top of it.
        "q 0.91 g BT /F2 110 Tf 0.766 0.643 -0.643 0.766 150 215 Tm (SAMPLE) Tj ET Q",
        // Disclosure band.
        "q 1 0.95 0.82 rg 0.6 0.38 0 RG 1.2 w 54 726 504 46 re B Q",
        `BT 0.42 0.22 0 rg /F2 10.5 Tf 64 756 Td (${esc("SAMPLE DOCUMENT - INVENTED FOR DEMONSTRATION ONLY")}) Tj ET`,
        `BT 0.2 g /F1 8.6 Tf 64 743 Td (${esc("This is not a real record of Solomon Rise and Care Association. Names, dates and figures are made up.")}) Tj ET`,
        `BT 0.2 g /F1 8.6 Tf 64 732 Td (${esc("Staff replace it with the real document in Records & lists > Accountability documents.")}) Tj ET`,
        // Letterhead.
        `BT 0.03 0.18 0.28 rg /F2 12.5 Tf 54 704 Td (${esc(ORG)}) Tj ET`,
        `BT 0.3 g /F1 8.3 Tf 54 692 Td (${esc(ORG_LINE)}) Tj ET`,
        "q 0 0.42 0.4 RG 1.4 w 54 686 m 558 686 l S Q",
        // Footer.
        "q 0.75 G 0.5 w 54 52 m 558 52 l S Q",
        `BT 0.35 g /F1 8 Tf 54 40 Td (${esc(`${title} - sample document`)}) Tj ET`,
        `BT 0.35 g /F1 8 Tf ${(558 - textWidth(`Page ${i + 1} of ${total}`, 8)).toFixed(2)} 40 Td (${esc(`Page ${i + 1} of ${total}`)}) Tj ET`,
      ];
      return [...chrome, ...body].join("\n");
    });
  };
  return api;
}

function toPdf(pageStreams, title) {
  const objects = [];
  const add = (s) => { objects.push(s); return objects.length; };
  const catalog = add(null);
  const pagesObj = add(null);
  const f1 = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  const f2 = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
  const kids = pageStreams.map((stream) => {
    const content = add(`<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`);
    return add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> >> /Contents ${content} 0 R >>`);
  });
  objects[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objects[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`;
  const info = add(`<< /Title (${esc(`${title} (sample)`)}) /Author (Solomon Rise and Care Association - sample) /Subject (Invented sample document for demonstration) /Producer (scripts/make-sample-docs.js) >>`);
  let out = "%PDF-1.4\n%\xE2\xE3\xCF\xD3\n";
  const offsets = [];
  objects.forEach((body, i) => { offsets.push(Buffer.byteLength(out, "latin1")); out += `${i + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

// ---- Shared sample figures (USD) -------------------------------------------------------------
const PAY_2025 = [
  ["Education", "School fees and uniforms", 18400], ["Education", "Reading materials and teacher training", 9600],
  ["Basic human needs", "Rainwater tanks and plumbing", 24800], ["Basic human needs", "Hygiene kits and sanitation", 6200],
  ["Job creation", "Business start-up grants", 14500], ["Job creation", "Skills training and mentoring", 7300],
  ["Administration", "Staff and office", 8100], ["Administration", "Fundraising and donor reporting", 3100],
];
const PAY_2026 = [
  ["Education", "School fees and uniforms", 26900], ["Education", "Reading materials and teacher training", 13800],
  ["Basic human needs", "Rainwater tanks and plumbing", 34600], ["Basic human needs", "Hygiene kits and sanitation", 9100],
  ["Job creation", "Business start-up grants", 22700], ["Job creation", "Skills training and mentoring", 12400],
  ["Administration", "Staff and office", 13200], ["Administration", "Fundraising and donor reporting", 5300],
];
const REC_2025 = [["Gifts from the Lindley Family (USA)", 78000], ["Church P-13 tuition funds (for school fees only)", 12000], ["Other donors", 6500]];
const REC_2026 = [["Gifts from the Lindley Family (USA)", 120000], ["Church P-13 tuition funds (for school fees only)", 18000], ["Other donors", 9000]];
const sum = (rows, i) => rows.reduce((s, r) => s + r[i], 0);
const byArea = (rows) => ["Education", "Basic human needs", "Job creation", "Administration"].map((a) => [a, rows.filter((r) => r[0] === a).reduce((s, r) => s + r[2], 0)]);

// ---- The documents ---------------------------------------------------------------------------
const SAMPLE_DOCS = [
  {
    file: "annual-report-2025.pdf", type: "Annual report", year: 2025, title: "Annual report 2025",
    build(d) {
      const pay = sum(PAY_2025, 2), rec = sum(REC_2025, 1);
      d.title("Annual Report 2025", "For the year 1 January to 31 December 2025. Presented at the annual general meeting (sample date: 14 November 2026).")
        .h("1. Who we are")
        .p("Solomon Rise and Care Association serves vulnerable families and communities in the Solomon Islands through three pillars: education, basic human needs (clean water and safe housing), and job creation through small community businesses. We began work in 2025 and were incorporated as a charitable trust in 2026.")
        .h("2. The year in brief")
        .bullets([
          "Education: school fees, uniforms and books for children from nursery to Form 7, part of it paid from Church P-13 tuition funds.",
          "Basic human needs: rainwater tanks, plumbing, washing sinks and hygiene kits for rural households.",
          "Job creation: start-up grants and mentoring for small businesses that hire community members.",
          "All results on our website come from approved field reports recorded by our staff.",
        ])
        .h("3. Money in 2025")
        .p("Money received")
        .table([["Source", "Amount"], ...REC_2025.map(([s, a]) => [s, a]), ["Total received", rec]], { widths: [380, 124], bold: [REC_2025.length + 1] })
        .p("Money spent, by area")
        .table([["Area", "Amount", "Share"], ...byArea(PAY_2025).map(([a, v]) => [a, v, pct(v, pay)]), ["Total spent", pay, "100%"]], { widths: [300, 124, 80], bold: [5] })
        .p(`Cash at the end of the year: ${money(rec - pay)}. Of this, ${money(600)} is unspent Church P-13 tuition money, kept for school fees in 2026. ${RATE_NOTE}`, 9.5)
        .h("4. How we are governed")
        .p("A committee of trustees approves every payment above the limits in our spending approval policy. The yearly statement of receipts and payments is reviewed by an independent reviewer, and the committee approves it before it is published here.")
        .h("5. Thank you")
        .p("We thank the Lindley Family, whose generosity is the foundation of our work, The Church of Jesus Christ of Latter-day Saints, and every donor and partner who helped in 2025.")
        .signatures(["Chairperson", "Treasurer"]);
    },
  },
  {
    file: "financial-statements-2025.pdf", type: "Reviewed financial statements", year: 2025, title: "Statement of receipts and payments 2025",
    build(d) {
      const pay = sum(PAY_2025, 2), rec = sum(REC_2025, 1);
      d.title("Statement of Receipts and Payments", "For the year ended 31 December 2025. Prepared on a cash basis. Independently reviewed.")
        .h("Receipts")
        .table([["Source", "2025"], ...REC_2025.map(([s, a]) => [s, a]), ["Total receipts", rec]], { widths: [380, 124], bold: [REC_2025.length + 1] })
        .h("Payments")
        .table([["Area", "Item", "2025"], ...PAY_2025.map(([a, i, v]) => [a, i, v]), ["", "Total payments", pay]], { widths: [140, 240, 124], bold: [PAY_2025.length + 1] })
        .h("Cash position")
        .table([["", "2025"], ["Cash at 1 January 2025", 0], ["Receipts less payments", rec - pay], ["Cash at 31 December 2025", rec - pay]], { widths: [380, 124], bold: [3] })
        .h("Notes")
        .numbered([
          ["Basis of preparation", "These statements record money when it is received or paid (cash basis). They do not include equipment, amounts owed to us or amounts we owe."],
          ["Currency", RATE_NOTE],
          ["Money given for a set purpose", `Church P-13 tuition funds may only be used for school fees. Received ${money(12000)}, spent ${money(11400)} on school fees, unspent ${money(600)} carried into 2026.`],
          ["Start of operations", "The association began work in 2025, so there are no figures for an earlier year."],
        ])
        .h("Independent reviewer's report (sample)")
        .p("We have reviewed the statement of receipts and payments above. Nothing has come to our attention that causes us to believe it does not fairly present the receipts and payments of the association for 2025 on a cash basis. A review is less detailed than an audit and we do not express an audit opinion. Reviewer name and firm are left out of this sample.")
        .signatures(["Treasurer", "Chairperson", "Independent reviewer"]);
    },
  },
  {
    file: "annual-return-2026.pdf", type: "Annual regulatory filing", year: 2026, title: "Annual return to the Registrar 2026",
    build(d) {
      d.title("Annual Return to the Registrar: Summary", "Our own record of the annual return filed after the annual general meeting. The real return is made on the Registrar's form; this sample does not reproduce that form.")
        .fields([
          ["Name of the trust board", "Solomon Rise and Care Association"],
          ["Registration number", "CT 134 of 2026 (Charitable Trusts Act, Cap. 55)"],
          ["Registered address", "PO Box 739, Honiara, Solomon Islands"],
          ["Annual general meeting held", "14 November 2026 (sample date)"],
          ["Date the return was filed", "28 November 2026 (sample date)"],
          ["Secretary", "Name left out of this sample"],
          ["Members of the trust board", "Chairperson, Secretary, Treasurer and four committee members (see Trustees and committee)"],
          ["Changes to the rules this year", "None"],
          ["Changes to the registered address", "None"],
        ])
        .h("Attached to the return")
        .bullets(["List of trust board members and their addresses", "Minutes of the annual general meeting", "Statement of receipts and payments for 2025"])
        .signatures(["Secretary", "Chairperson"]);
    },
  },
  {
    file: "financial-report-2026-ytd.pdf", type: "Financial", year: 2026, title: "Financial report January to October 2026",
    build(d) {
      const pay = sum(PAY_2026, 2), rec = sum(REC_2026, 1), opening = 4500;
      const months = [["January", 11200], ["February", 12600], ["March", 13900], ["April", 12800], ["May", 14100], ["June", 15300], ["July", 13600], ["August", 14700], ["September", 15100], ["October", 14700]];
      d.title("Financial Report: January to October 2026", "Year to date, built from our monthly reports to donors. The full-year statement follows after 31 December 2026.")
        .h("Receipts so far")
        .table([["Source", "Jan to Oct 2026"], ...REC_2026.map(([s, a]) => [s, a]), ["Total receipts", rec]], { widths: [380, 124], bold: [REC_2026.length + 1] })
        .h("Payments so far, by area")
        .table([["Area", "Jan to Oct 2026", "Share"], ...byArea(PAY_2026).map(([a, v]) => [a, v, pct(v, pay)]), ["Total payments", pay, "100%"]], { widths: [300, 124, 80], bold: [5] })
        .h("Payments by month")
        .table([["Month", "Payments"], ...months, ["Total", months.reduce((s, m) => s + m[1], 0)]], { widths: [380, 124], bold: [months.length + 1] })
        .h("Cash position")
        .table([["", "Amount"], ["Cash at 1 January 2026", opening], ["Receipts less payments", rec - pay], ["Cash at 31 October 2026", opening + rec - pay]], { widths: [380, 124], bold: [3] })
        .p(`Church P-13 tuition funds: ${money(600)} carried from 2025 plus ${money(18000)} received, ${money(17900)} spent on school fees, ${money(700)} unspent. ${RATE_NOTE}`, 9.5)
        .signatures(["Prepared by: Finance officer", "Reviewed by: Treasurer"]);
    },
  },
  {
    file: "registration-placeholder.pdf", type: "Registration and tax status", year: null, title: "Certificate of incorporation: placeholder",
    build(d) {
      d.title("Certificate of Incorporation: Placeholder", "This page holds the place of the real certificate. It is not a certificate.")
        .p("The real certificate of incorporation is issued by the Registrar under the Charitable Trusts Act (Cap. 55). A copy of the government document cannot be made up for a demonstration, so this sample shows only where it goes.")
        .h("What to upload here")
        .bullets([
          "A clear scan (PDF) of the certificate of incorporation, all pages.",
          "Registration number as shown on our company profile: CT 134 of 2026.",
          "If the Inland Revenue Division has confirmed our tax position, add that letter as a separate document.",
        ])
        .h("How to replace this page")
        .bullets(["Records & lists > Accountability documents.", "Click Edit on this row, then Choose PDF to upload and pick the scan.", "Change the title to \"Certificate of incorporation\", keep Published ticked, and click Save changes."]);
    },
  },
  {
    file: "trustees-and-committee.pdf", type: "Board roster and affiliations", year: null, title: "Trustees and committee members",
    build(d) {
      d.title("Trustees and Committee Members", "As at the annual general meeting (sample date: 14 November 2026). Names are left out of this sample.")
        .table([["Role", "Name", "Other roles and affiliations", "Since"],
          ["Chairperson", "Sample name 1", "Retired school principal", "2025"],
          ["Secretary", "Sample name 2", "Relief Society leader, Honiara", "2025"],
          ["Treasurer", "Sample name 3", "Accountant, local business", "2025"],
          ["Committee member", "Sample name 4", "Representative of the founding donors (USA)", "2025"],
          ["Committee member", "Sample name 5", "Community leader, Malaita Province", "2026"],
          ["Committee member", "Sample name 6", "Water and sanitation technician", "2026"],
          ["Committee member", "Sample name 7", "Small business owner, Western Province", "2026"]], { widths: [110, 100, 234, 60] })
        .p("Committee members are not paid for serving on the committee. Each member declares other roles every year under the conflict of interest policy.");
    },
  },
  {
    file: "trust-deed-and-rules.pdf", type: "Bylaws", year: null, title: "Trust deed and rules",
    build(d) {
      d.title("Trust Deed and Rules", "The rules of Solomon Rise and Care Association, a charitable trust board under the Charitable Trusts Act (Cap. 55). Sample wording.")
        .numbered([
          ["Name", "The name of the trust board is Solomon Rise and Care Association (\"the Association\")."],
          ["Purposes", "To relieve poverty and advance education in the Solomon Islands by: supporting children's schooling from nursery to Form 7; providing clean water, sanitation and safe housing; starting small businesses that employ community members; and giving humanitarian aid in emergencies."],
          ["Not for profit", "All money and property are used only for these purposes. No member receives any profit from the Association."],
          ["The committee", "The Association is managed by a committee of 3 to 9 trustees, including a Chairperson, Secretary and Treasurer, elected at the annual general meeting for two years."],
          ["Meetings", "An annual general meeting is held every year. Half of the committee members make a quorum. Decisions are by majority vote and are recorded in minutes."],
          ["Money", "Money is kept in a bank account in the Association's name, with two signatures needed for every payment. The committee approves spending under the spending approval policy. Accounts are kept on a cash basis and a yearly statement is reviewed independently."],
          ["Annual return", "After each annual general meeting the Secretary files the annual return with the Registrar."],
          ["Changes to these rules", "These rules can be changed by a two-thirds vote at a general meeting, and the change is sent to the Registrar."],
          ["Winding up", "If the Association closes, anything left after paying debts goes to another charitable body in the Solomon Islands with similar purposes."],
        ])
        .signatures(["Chairperson", "Secretary"]);
    },
  },
  {
    file: "conflict-of-interest-policy.pdf", type: "Conflict of interest policy", year: null, title: "Conflict of interest policy",
    build(d) {
      d.title("Conflict of Interest Policy", "Applies to committee members, staff and volunteers. Sample wording.")
        .numbered([
          ["What a conflict is", "A conflict of interest happens when a decision could benefit you, your family, your church unit or a business you are part of."],
          ["Declare it", "Tell the Chairperson (or the Secretary, if it concerns the Chairperson) as soon as you know. Committee members also list their other roles every year."],
          ["Step aside", "Do not take part in the discussion or the vote on that decision. The minutes record that you stepped aside."],
          ["Hiring and buying", "Family members may be hired or used as suppliers only if the committee approves it in writing and the price is fair."],
          ["Gifts", "Do not accept gifts worth more than SBD 200 from suppliers or people asking for help."],
        ])
        .signatures(["Approved by the committee: Chairperson"]);
    },
  },
  {
    file: "spending-approval-policy.pdf", type: "Financial policy and internal controls", year: null, title: "Spending approval and financial controls policy",
    build(d) {
      d.title("Spending Approval and Financial Controls", "How money is approved, paid and checked. Sample wording and limits.")
        .h("Who can approve a payment")
        .table([["Amount (SBD)", "Who approves"], ["Up to 2,000", "Program officer for the project"], ["2,001 to 20,000", "Operations manager"], ["Over 20,000", "The committee, recorded in the minutes"]], { widths: [180, 324] })
        .numbered([
          ["Two signatures", "Every bank payment needs two authorised signatories. No one signs a payment to themselves."],
          ["Receipts", "Every payment has a receipt or invoice, kept for at least seven years. Field purchases without a receipt need a signed statement from two staff."],
          ["Cash on hand", "No more than SBD 5,000 is kept as cash, in a locked box, counted every Friday."],
          ["Monthly checks", "Each month the bank statement is matched to the cash book and the Treasurer signs the monthly report to donors."],
          ["Money for a set purpose", "Money given for a purpose (for example Church P-13 tuition funds) is tracked separately and used only for that purpose."],
        ])
        .signatures(["Approved by the committee: Chairperson"]);
    },
  },
  {
    file: "expense-reimbursement-policy.pdf", type: "Expense reimbursement policy", year: null, title: "Expense reimbursement policy",
    build(d) {
      d.title("Expense Reimbursement Policy", "Paying staff back for work costs. Sample wording and rates.")
        .numbered([
          ["What is paid back", "Transport, boat fares, approved meals and accommodation while travelling to the provinces, and small purchases approved in advance."],
          ["How to claim", "Use the claim form within 30 days, with receipts. A manager approves the claim before it is paid."],
          ["Travel allowance", "Provincial travel: SBD 150 per day for meals when no meals are provided (sample rate)."],
          ["Not paid back", "Personal costs, alcohol, fines, and costs without a receipt unless two staff sign a statement."],
        ])
        .signatures(["Approved by the committee: Chairperson"]);
    },
  },
  {
    file: "staff-pay-policy.pdf", type: "Executive compensation policy", year: null, title: "Staff pay and allowances policy",
    build(d) {
      d.title("Staff Pay and Allowances Policy", "How pay is set for staff and managers. Sample wording.")
        .numbered([
          ["Pay scale", "The committee sets a pay scale every year, based on local rates for similar jobs in Honiara and the provinces."],
          ["Managers", "The pay of the operations manager and other senior staff is decided by the committee without them in the room, and recorded in the minutes."],
          ["Committee members", "Committee members are not paid for serving on the committee."],
          ["Allowances", "Travel and housing allowances follow the expense reimbursement policy."],
          ["Records", "Pay records are kept for seven years and checked during the yearly independent review."],
        ])
        .signatures(["Approved by the committee: Chairperson"]);
    },
  },
  {
    file: "raising-concerns-policy.pdf", type: "Whistleblower policy", year: null, title: "Raising concerns policy",
    build(d) {
      d.title("Raising Concerns Policy", "How to report wrongdoing safely. Sample wording.")
        .numbered([
          ["What to report", "Misuse of money or goods, fraud, harm to a child or vulnerable person, or breaking our policies."],
          ["Who to tell", "Your manager, the Chairperson, or any committee member. You can also write to the Association's postal address marked \"Confidential\"."],
          ["No punishment", "No one is punished for raising a concern honestly, even if it turns out to be wrong."],
          ["What happens next", "Two committee members look into the concern within 30 days and report to the committee. Serious matters are reported to the police."],
        ])
        .signatures(["Approved by the committee: Chairperson"]);
    },
  },
  {
    file: "donor-report-2025.pdf", type: "Use of funds and donor reporting", year: null, title: "Use of funds report 2025",
    build(d) {
      d.title("Use of Funds Report 2025", "How donated money was used in 2025, by source. Sample figures matching the 2025 statement of receipts and payments.")
        .table([["Source", "Received", "Used for", "Spent", "Unspent"],
          ["Lindley Family (USA)", 78000, "All programs and running costs", 74500, 3500],
          ["Church P-13 tuition funds", 12000, "School fees only", 11400, 600],
          ["Other donors", 6500, "Water tanks and hygiene kits", 6100, 400],
          ["Total", 96500, "", 92000, 4500]], { widths: [130, 80, 134, 80, 80], bold: [4] })
        .p("Unspent money is carried into 2026 and used for the same purpose. " + RATE_NOTE, 9.5)
        .signatures(["Treasurer"]);
    },
  },
];

function build(doc) {
  const d = createDoc(doc.title);
  doc.build(d);
  return toPdf(d.render(), doc.title);
}

if (require.main === module) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  for (const doc of SAMPLE_DOCS) {
    const bytes = build(doc);
    fs.writeFileSync(path.join(OUT_DIR, doc.file), bytes);
    console.log(`${doc.file}  ${(bytes.length / 1024).toFixed(1)} KB`);
  }
}

module.exports = { SAMPLE_DOCS, build, OUT_DIR };
