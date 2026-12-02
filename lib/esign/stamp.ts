import { PDFArray, PDFDocument, PDFFont, PDFName, PDFPage, PDFRef, StandardFonts, rgb } from "pdf-lib";
import { winAnsi } from "../proposals/documents/pdf-util";

/**
 * Where each signature goes on the Future FG templates. Points from the
 * bottom-left of the page, measured from the blank forms in
 * lib/proposals/documents (A4, 595 x 842).
 */
type Box = { page: number; x: number; y: number; w: number; h: number };

export const HP_LAYOUT = {
  hirer: { sig: { page: 1, x: 80, y: 222, w: 205, h: 19 }, name: "Text80", position: "Text81", mobile: "Text82", date: ["Text83", "Text84", "Text85", "Text86", "Text87", "Text88", "Text89", "Text90"] },
  co_hirer: { sig: { page: 1, x: 350, y: 222, w: 205, h: 19 }, name: "Text91", position: "Text92", mobile: "Text93", date: ["Text94", "Text95", "Text96", "Text97", "Text98", "Text99", "Text100", "Text101"] },
  owner: { sig: { page: 1, x: 80, y: 68, w: 205, h: 28 }, name: { page: 1, x: 337, y: 90 }, position: { page: 1, x: 343, y: 72 }, note: { page: 1, x: 310, y: 52 } },
} as const;

export const PG_LAYOUT = {
  dated: { page: 0, x: 380, y: 737 },
  guarantor: { sig: { page: 3, x: 82, y: 373, w: 240, h: 28 }, note: { page: 3, x: 335, y: 381 } },
  witnessBlock: { page: 3, top: 352 },
  owner: { sig: { page: 3, x: 80, y: 166, w: 240, h: 26 }, name: { page: 3, x: 74, y: 202 }, note: { page: 3, x: 335, y: 174 } },
} as const;

export type StampSigner = {
  role: "hirer" | "co_hirer" | "guarantor" | "witness" | "owner";
  name: string;
  position?: string | null;
  phone?: string | null;
  address?: string | null;
  signedAt: Date;
  png: Uint8Array;
};

const ukDigits = (d: Date) => {
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", day: "2-digit", month: "2-digit", year: "numeric" }).formatToParts(d);
  const get = (t: string) => p.find((x) => x.type === t)?.value || "";
  return `${get("day")}${get("month")}${get("year")}`;
};
export const ukDateTime = (d: Date) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "short" }).format(d);
export const ukLongDate = (d: Date) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", day: "numeric", month: "long", year: "numeric" }).format(d);

async function drawSig(doc: PDFDocument, box: Box, png: Uint8Array) {
  const img = await doc.embedPng(png);
  const scale = Math.min(box.w / img.width, box.h / img.height);
  const w = img.width * scale;
  const h = img.height * scale;
  doc.getPages()[box.page].drawImage(img, { x: box.x, y: box.y + (box.h - h) / 2, width: w, height: h });
}

const text = (page: PDFPage, s: string, x: number, y: number, font: PDFFont, size = 9, color = rgb(0, 0, 0)) =>
  page.drawText(winAnsi(s), { x, y, size, font, color });

function setField(doc: PDFDocument, name: string, value: string | null | undefined) {
  const v = winAnsi(value);
  if (!v) return;
  try {
    const f = doc.getForm().getTextField(name);
    if (!f.getText()) f.setText(v);
  } catch {
    /* field missing from this template */
  }
}
function setDigits(doc: PDFDocument, names: readonly string[], d: Date) {
  const digits = ukDigits(d);
  const form = doc.getForm();
  names.forEach((n, i) => {
    try {
      form.getTextField(n).setText(digits[i]);
    } catch {
      /* ignore */
    }
  });
}

/**
 * Burns the form fields into the page so nothing can be typed over afterwards.
 * pdf-lib's flatten can leave page annotations pointing at deleted widgets,
 * which PDF readers report as broken; those references are removed here.
 */
export function flattenForm(doc: PDFDocument) {
  const form = doc.getForm();
  form.updateFieldAppearances();
  form.flatten();
  for (const page of doc.getPages()) {
    const annots = page.node.lookup(PDFName.of("Annots"));
    if (!(annots instanceof PDFArray)) continue;
    const keep = annots.asArray().filter((a) => !(a instanceof PDFRef) || doc.context.lookup(a) !== undefined);
    if (keep.length === annots.size()) continue;
    if (keep.length) page.node.set(PDFName.of("Annots"), doc.context.obj(keep));
    else page.node.delete(PDFName.of("Annots"));
  }
}

const note = (s: StampSigner) => `Signed electronically ${ukDateTime(s.signedAt)}`;

/** Places every signature on the hire purchase agreement. */
export async function stampHp(doc: PDFDocument, signers: StampSigner[]) {
  const helv = await doc.embedFont(StandardFonts.Helvetica);
  const pages = doc.getPages();
  for (const s of signers) {
    if (s.role === "hirer" || s.role === "co_hirer") {
      const L = HP_LAYOUT[s.role];
      await drawSig(doc, L.sig, s.png);
      setField(doc, L.name, s.name);
      setField(doc, L.position, s.position || "Director");
      setField(doc, L.mobile, s.phone);
      setDigits(doc, L.date, s.signedAt);
    } else if (s.role === "owner") {
      const L = HP_LAYOUT.owner;
      await drawSig(doc, L.sig, s.png);
      text(pages[L.name.page], s.name, L.name.x, L.name.y, helv);
      text(pages[L.position.page], s.position || "Director", L.position.x, L.position.y, helv);
      text(pages[L.note.page], note(s), L.note.x, L.note.y, helv, 7, rgb(0.35, 0.35, 0.35));
    }
  }
}

function wrap(s: string, font: PDFFont, size: number, width: number) {
  const words = winAnsi(s).split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = "";
  for (const w of words) {
    const next = line ? `${line} ${w}` : w;
    if (font.widthOfTextAtSize(next, size) > width && line) {
      lines.push(line);
      line = w;
    } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}

/** Places the guarantor's, the witness's and FFG's signatures on one personal guarantee. */
export async function stampPg(doc: PDFDocument, signers: StampSigner[], completedAt: Date) {
  const helv = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const pages = doc.getPages();
  const grey = rgb(0.35, 0.35, 0.35);

  text(pages[PG_LAYOUT.dated.page], `Dated: ${ukLongDate(completedAt)}`, PG_LAYOUT.dated.x, PG_LAYOUT.dated.y, bold, 11);

  const g = signers.find((s) => s.role === "guarantor");
  if (g) {
    await drawSig(doc, PG_LAYOUT.guarantor.sig, g.png);
    const n = PG_LAYOUT.guarantor.note;
    text(pages[n.page], note(g), n.x, n.y, helv, 7, grey);
  }

  const w = signers.find((s) => s.role === "witness");
  if (w) {
    const page = pages[PG_LAYOUT.witnessBlock.page];
    let y = PG_LAYOUT.witnessBlock.top;
    text(page, "in the presence of:", 34, y, bold, 9);
    y -= 38;
    page.drawRectangle({ x: 34, y: y - 4, width: 527, height: 32, borderColor: rgb(0.6, 0.6, 0.6), borderWidth: 0.6, color: rgb(1, 1, 1) });
    text(page, "Witness signature:", 40, y + 9, helv, 9);
    await drawSig(doc, { page: PG_LAYOUT.witnessBlock.page, x: 125, y: y - 1, w: 200, h: 26 }, w.png);
    text(page, note(w), 335, y + 9, helv, 7, grey);
    y -= 18;
    text(page, "Witness name:", 40, y, helv, 9);
    text(page, w.name, 125, y, helv, 9);
    y -= 14;
    text(page, "Witness address:", 40, y, helv, 9);
    for (const line of wrap(w.address || "", helv, 9, 430).slice(0, 3)) {
      text(page, line, 125, y, helv, 9);
      y -= 12;
    }
  }

  const o = signers.find((s) => s.role === "owner");
  if (o) {
    const L = PG_LAYOUT.owner;
    text(pages[L.name.page], o.name, L.name.x, L.name.y, helv, 9);
    await drawSig(doc, L.sig, o.png);
    text(pages[L.note.page], note(o), L.note.x, L.note.y, helv, 7, grey);
  }
}

export type AuditSigner = {
  role: string;
  name: string;
  email: string;
  signedAt: Date;
  ip: string | null;
  method: string | null;
  check: string | null;
};
export type AuditEvent = { at: Date; text: string; ip?: string | null };

export const ROLE_LABEL: Record<string, string> = {
  hirer: "Hirer",
  co_hirer: "Hirer (second signatory)",
  guarantor: "Guarantor",
  witness: "Witness",
  owner: "Future F G Limited",
};

/**
 * Adds the "Final Audit Report" page(s) to the end of a signed document. The
 * pre-payout check reads this page (Status, completion date and signers).
 */
export async function appendAuditReport(
  doc: PDFDocument,
  a: {
    documentTitle: string;
    fileName: string;
    agreementNumber: string;
    company: string;
    envelopeId: string;
    createdAt: Date;
    createdBy: string;
    completedAt: Date;
    originalSha256: string;
    signers: AuditSigner[];
    events: AuditEvent[];
  }
) {
  const helv = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const navy = rgb(0.06, 0.13, 0.27);
  const blue = rgb(0.055, 0.549, 0.961);
  const grey = rgb(0.4, 0.4, 0.4);
  const W = 595.28;
  const H = 841.89;
  const M = 40;
  let page = doc.addPage([W, H]);
  let y = H - M;
  let pageNo = 1;

  const header = () => {
    page.drawRectangle({ x: 0, y: H - 6, width: W, height: 6, color: blue });
    text(page, "Future F G Limited  |  Electronic signature", M, H - 26, helv, 8, grey);
    text(page, `${a.agreementNumber}  |  Envelope ${a.envelopeId}`, W - M - helv.widthOfTextAtSize(winAnsi(`${a.agreementNumber}  |  Envelope ${a.envelopeId}`), 8), H - 26, helv, 8, grey);
    y = H - 60;
  };
  const ensure = (need: number) => {
    if (y - need < M + 20) {
      text(page, `Final Audit Report - page ${pageNo}`, M, M - 10, helv, 7, grey);
      page = doc.addPage([W, H]);
      pageNo += 1;
      header();
    }
  };
  const row = (label: string, value: string) => {
    const lines = wrap(value, helv, 9, W - M * 2 - 150);
    ensure(12 * lines.length + 4);
    text(page, label, M, y, bold, 9, navy);
    lines.forEach((l, i) => text(page, l, M + 150, y - i * 12, helv, 9));
    y -= 12 * lines.length + 4;
  };

  header();
  text(page, "Final Audit Report", M, y, bold, 20, navy);
  y -= 28;
  row("Document", a.documentTitle);
  row("File", a.fileName);
  row("Agreement number", a.agreementNumber);
  row("Customer", a.company);
  row("Envelope ID", a.envelopeId);
  row("Created", `${ukDateTime(a.createdAt)} by ${a.createdBy}`);
  row("Status", "Signed");
  row("Completed", `${ukDateTime(a.completedAt)} (${a.completedAt.toISOString()})`);
  row("Original document SHA-256", a.originalSha256);
  y -= 8;

  ensure(30);
  text(page, "Signers", M, y, bold, 13, navy);
  y -= 18;
  for (const s of a.signers) {
    ensure(70);
    page.drawRectangle({ x: M, y: y - 52, width: W - M * 2, height: 62, borderColor: rgb(0.85, 0.87, 0.9), borderWidth: 0.6 });
    text(page, `${s.name}`, M + 8, y - 4, bold, 10);
    text(page, ROLE_LABEL[s.role] || s.role, W - M - 8 - helv.widthOfTextAtSize(ROLE_LABEL[s.role] || s.role, 9), y - 4, helv, 9, grey);
    text(page, `Email: ${s.email}`, M + 8, y - 18, helv, 9);
    text(page, `Signed: ${ukDateTime(s.signedAt)}   Date signed: ${s.signedAt.toISOString().slice(0, 10)}`, M + 8, y - 30, helv, 9);
    text(page, `IP address: ${s.ip || "-"}   Signature: ${s.method || "-"}${s.check ? `   Identity: ${s.check}` : ""}`, M + 8, y - 42, helv, 8, grey);
    y -= 70;
  }
  y -= 4;

  ensure(30);
  text(page, "Document history", M, y, bold, 13, navy);
  y -= 18;
  for (const e of a.events) {
    const lines = wrap(`${e.text}${e.ip ? ` (IP ${e.ip})` : ""}`, helv, 8.5, W - M * 2 - 140);
    ensure(11 * lines.length + 4);
    text(page, ukDateTime(e.at), M, y, helv, 8, grey);
    lines.forEach((l, i) => text(page, l, M + 140, y - i * 11, helv, 8.5));
    y -= 11 * lines.length + 4;
  }

  y -= 10;
  const foot = wrap(
    "Each signer reached this document through a link sent to their own email address, opened the document, agreed to sign electronically and applied the signature shown. The original document's SHA-256 fingerprint was recorded when it was sent and checked again before signing was completed. The history above is kept in an append-only, hash-chained log by Future F G Limited.",
    helv,
    8,
    W - M * 2
  );
  ensure(10 * foot.length);
  foot.forEach((l) => {
    text(page, l, M, y, helv, 8, grey);
    y -= 10;
  });
  text(page, `Final Audit Report - page ${pageNo}`, M, M - 10, helv, 7, grey);
}
