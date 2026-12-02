import type { PDFDocument } from "pdf-lib";
import { pdflibAddPlaceholder } from "@signpdf/placeholder-pdf-lib";
import { P12Signer } from "@signpdf/signer-p12";
import signpdf from "@signpdf/signpdf";

/**
 * Optional certificate seal. With ESIGN_P12_BASE64 (and ESIGN_P12_PASSWORD) set,
 * the finished PDF carries a digital signature over its bytes, so any later
 * change shows as "document has been modified" in Adobe Reader. Without them
 * the file is still fingerprinted (SHA-256) and recorded, just not sealed.
 */
export function sealConfigured() {
  return Boolean(process.env.ESIGN_P12_BASE64);
}

export async function saveSealed(doc: PDFDocument, meta: { reason: string; location?: string; contact?: string }): Promise<{ bytes: Uint8Array; sealed: boolean }> {
  const p12 = process.env.ESIGN_P12_BASE64;
  if (!p12) return { bytes: await doc.save(), sealed: false };
  pdflibAddPlaceholder({
    pdfDoc: doc,
    reason: meta.reason,
    contactInfo: meta.contact || "olb@ffg.finance",
    name: "Future F G Limited",
    location: meta.location || "United Kingdom",
    signatureLength: 16384,
  });
  const unsigned = Buffer.from(await doc.save({ useObjectStreams: false }));
  const signer = new P12Signer(Buffer.from(p12, "base64"), { passphrase: process.env.ESIGN_P12_PASSWORD || "" });
  const signed = await signpdf.sign(unsigned, signer);
  return { bytes: new Uint8Array(signed), sealed: true };
}
