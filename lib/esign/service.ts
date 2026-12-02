import type { SupabaseClient } from "@supabase/supabase-js";
import { PDFDocument } from "pdf-lib";
import { GENESIS, eventHash, newToken, sha256, verifyChain, type ChainEvent } from "./crypto";
import { appendAuditReport, flattenForm, ROLE_LABEL, stampHp, stampPg, ukDateTime, type AuditEvent, type StampSigner } from "./stamp";
import { saveSealed } from "./seal";
import { buttonEmail, sendMail } from "./email";
import { driveAccessToken, uploadDriveFile } from "../google/drive";
import { folderIdFromLink } from "../proposals/documents/read-invoice";

export const BUCKET = "esign";
export const ROLES = ["hirer", "co_hirer", "guarantor", "witness", "owner"] as const;
export type Role = (typeof ROLES)[number];

export class SignError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export const baseUrl = () => (process.env.APP_URL || process.env.NEXT_PUBLIC_SITE_URL || "https://ffg.finance").replace(/\/$/, "");
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const lower = (s: unknown) => String(s || "").trim().toLowerCase();
const str = (v: unknown) => {
  const s = String(v ?? "").trim();
  return s || null;
};

export type Ctx = { ip: string | null; ua: string | null };
type Env = Record<string, any>;
type Rec = Record<string, any>;
export type SignDoc = {
  key: string;
  kind: "hp" | "pg";
  title: string;
  file_name: string;
  original_path: string;
  original_sha256: string;
  signed_path?: string;
  signed_sha256?: string;
  drive_link?: string | null;
  sealed?: boolean;
};

/* ---------------- storage ---------------- */

export async function putFile(supabase: SupabaseClient, path: string, bytes: Uint8Array, contentType: string) {
  const { error } = await supabase.storage.from(BUCKET).upload(path, Buffer.from(bytes), { contentType, upsert: true });
  if (error) throw new SignError(`Couldn't save ${path.split("/").pop()}: ${error.message}`, 500);
}

export async function getFile(supabase: SupabaseClient, path: string): Promise<Uint8Array> {
  const { data, error } = await supabase.storage.from(BUCKET).download(path);
  if (error || !data) throw new SignError(`Couldn't read ${path.split("/").pop()}: ${error?.message || "missing"}`, 500);
  return new Uint8Array(await data.arrayBuffer());
}

/* ---------------- sign pack: saved when the documents are raised ---------------- */

export type SignPackFile = { kind: "hp" | "pg"; name: string; bytes: Uint8Array; guarantor?: { name: string; dob: string; address: string } };
export type SignPack = {
  version: number;
  hp: { path: string; file_name: string; sha256: string; signatory_name: string; signatory_position: string; email: string; phone: string } | null;
  guarantees: Array<{ path: string; file_name: string; sha256: string; name: string; dob: string; address: string }>;
};

export async function storeSignPack(
  supabase: SupabaseClient,
  proposalId: string,
  version: number,
  files: SignPackFile[],
  hirer: { signatory_name: string; signatory_position: string; email: string; phone: string }
): Promise<SignPack> {
  const pack: SignPack = { version, hp: null, guarantees: [] };
  for (const f of files) {
    const path = `proposals/${proposalId}/v${version}/${f.name.replace(/[^\w .()-]/g, "_")}`;
    await putFile(supabase, path, f.bytes, "application/pdf");
    const sha = sha256(f.bytes);
    if (f.kind === "hp") pack.hp = { path, file_name: f.name, sha256: sha, ...hirer };
    else if (f.guarantor) pack.guarantees.push({ path, file_name: f.name, sha256: sha, ...f.guarantor });
  }
  return pack;
}

/* ---------------- audit chain ---------------- */

export async function logSign(
  supabase: SupabaseClient,
  envelopeId: string,
  recipientId: string | null,
  kind: string,
  ctx: Partial<Ctx> = {},
  detail: Record<string, unknown> = {}
) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const { data: rows, error } = await supabase.from("ffg_sign_events").select("hash, prev_hash, at").eq("envelope_id", envelopeId);
    if (error) throw new SignError(error.message, 500);
    const used = new Set((rows || []).map((r) => r.prev_hash));
    const tip = (rows || []).find((r) => !used.has(r.hash));
    const prev = tip?.hash || GENESIS;
    const lastAt = Math.max(0, ...(rows || []).map((r) => new Date(r.at).getTime()));
    const at = new Date(Math.max(Date.now(), lastAt + 1)).toISOString();
    const e: ChainEvent = { envelope_id: envelopeId, recipient_id: recipientId, at, kind, ip: ctx.ip || null, user_agent: ctx.ua ? ctx.ua.slice(0, 400) : null, detail };
    const { error: insErr } = await supabase.from("ffg_sign_events").insert({ ...e, prev_hash: prev, hash: eventHash(prev, e) });
    if (!insErr) return;
    if (!/duplicate|unique/i.test(insErr.message)) throw new SignError(insErr.message, 500);
    await new Promise((r) => setTimeout(r, 40 + Math.random() * 120));
  }
  throw new SignError("Couldn't record that step – please try again.", 503);
}

async function loadEvents(supabase: SupabaseClient, envelopeId: string) {
  const { data } = await supabase
    .from("ffg_sign_events")
    .select("envelope_id, recipient_id, at, kind, ip, user_agent, detail, prev_hash, hash")
    .eq("envelope_id", envelopeId);
  // Rebuild exactly the fields that were hashed (timestamps come back from Postgres in another format).
  const rows = (data || []).map((r: any) => ({
    envelope_id: r.envelope_id,
    recipient_id: r.recipient_id ?? null,
    at: new Date(r.at).toISOString(),
    kind: r.kind,
    ip: r.ip ?? null,
    user_agent: r.user_agent ?? null,
    detail: r.detail || {},
    prev_hash: r.prev_hash as string,
    hash: r.hash as string,
  }));
  // Put them in chain order rather than trusting the clock.
  const byPrev = new Map(rows.map((r) => [r.prev_hash, r]));
  const ordered: typeof rows = [];
  let cur = byPrev.get(GENESIS);
  while (cur && ordered.length <= rows.length) {
    ordered.push(cur);
    cur = byPrev.get(cur.hash);
  }
  const intact = ordered.length === rows.length && verifyChain(ordered) === -1;
  return { events: ordered.length === rows.length ? ordered : rows.sort((a, b) => a.at.localeCompare(b.at)), intact };
}

/* ---------------- proposal history ---------------- */

async function proposalEvent(supabase: SupabaseClient, proposalId: string, actor: string, kind: string, detail: Record<string, unknown>) {
  await supabase.from("ffg_proposal_events").insert({ proposal_id: proposalId, actor, kind, detail });
}

/* ---------------- sending ---------------- */

export type SendInput = {
  hirer: { name: string; email: string; phone?: string; position?: string };
  co_hirer?: { name: string; email: string; phone?: string; position?: string } | null;
  guarantors: Array<{ index: number; email: string }>;
  owner: { name: string; email: string; position?: string };
  message?: string;
};

async function invite(supabase: SupabaseClient, env: Env, r: Rec, reminder = false, ctx: Partial<Ctx> = {}) {
  const { token, hash } = newToken();
  const { error } = await supabase
    .from("ffg_sign_recipients")
    .update({ token_hash: hash, sent_at: new Date().toISOString(), status: r.status === "waiting" ? "sent" : r.status, reminders: reminder ? (r.reminders || 0) + 1 : r.reminders || 0 })
    .eq("id", r.id);
  if (error) throw new SignError(error.message, 500);
  const url = `${baseUrl()}/sign/${token}`;
  const first = String(r.name || "").split(/\s+/)[0] || "there";
  const what =
    r.role === "witness"
      ? `You've been named as the witness to ${env._witnessFor || "a guarantor"}'s signature on a personal guarantee for ${env.company_name}. Please confirm you were present and sign as witness.`
      : r.role === "owner"
        ? `All other parties have signed ${env.agreement_number} for ${env.company_name}. It's ready for Future FG's countersignature.`
        : r.role === "guarantor"
          ? `Future FG has sent you a personal guarantee for ${env.company_name} (${env.agreement_number}) to sign. You'll need a witness with you when you sign – an adult who isn't a party to the agreement.`
          : `Future FG has sent the finance agreement ${env.agreement_number} for ${env.company_name} for you to review and sign.`;
  const mail = buttonEmail({
    greeting: `Hi ${first},`,
    paragraphs: [
      ...(reminder ? ["This is a reminder – the documents below are still waiting for your signature."] : []),
      what,
      ...(env._message && !reminder && r.role !== "owner" && r.role !== "witness" ? [env._message] : []),
      "It takes a couple of minutes on a phone or computer. Please read the documents in full before signing.",
    ],
    button: r.role === "witness" ? "Review and witness" : r.role === "owner" ? "Countersign" : "Review and sign",
    url,
  });
  const id = await sendMail({
    to: r.email,
    subject: `${reminder ? "Reminder: " : ""}${r.role === "owner" ? "Ready to countersign" : r.role === "witness" ? "Please witness" : "Please sign"} – ${env.agreement_number} ${env.company_name}`,
    ...mail,
    reply_to: env.created_by_email || undefined,
  });
  await logSign(supabase, env.id, r.id, reminder ? "reminder_sent" : "invite_sent", ctx, { to: r.email, provider_id: id });
}

export async function createEnvelope(supabase: SupabaseClient, p: Rec, actor: { name: string; email: string }, input: SendInput) {
  const pack: SignPack | undefined = p.extras?.docs?.sign_pack;
  if (!pack?.hp && !pack?.guarantees?.length) throw new SignError("Raise the documents first – there's nothing to send yet.");
  const { data: open } = await supabase.from("ffg_sign_envelopes").select("id").eq("proposal_id", p.id).eq("status", "sent");
  if (open?.length) throw new SignError("These documents are already out for signature. Cancel that first if you need to send again.", 409);

  const hirer = { name: str(input.hirer?.name), email: lower(input.hirer?.email), phone: str(input.hirer?.phone), position: str(input.hirer?.position) || "Director" };
  const co = input.co_hirer && str(input.co_hirer.name) ? { name: str(input.co_hirer.name), email: lower(input.co_hirer.email), phone: str(input.co_hirer.phone), position: str(input.co_hirer.position) || "Director" } : null;
  const owner = { name: str(input.owner?.name), email: lower(input.owner?.email), position: str(input.owner?.position) || "Director" };
  if (pack.hp) {
    if (!hirer.name || !EMAIL_RE.test(hirer.email)) throw new SignError("Enter the hirer signatory's name and email.");
    if (co && !EMAIL_RE.test(co.email)) throw new SignError("Enter a valid email for the second signatory.");
  }
  if (!owner.name || !EMAIL_RE.test(owner.email)) throw new SignError("Enter who countersigns for Future FG, with their email.");

  const docs: SignDoc[] = [];
  if (pack.hp) docs.push({ key: "hp", kind: "hp", title: "Fixed Rate Hire Purchase Agreement", file_name: pack.hp.file_name, original_path: pack.hp.path, original_sha256: pack.hp.sha256 });
  const guarantors: Array<{ key: string; name: string; email: string; dob: string; address: string }> = [];
  for (const g of input.guarantors || []) {
    const pg = pack.guarantees[g.index];
    if (!pg) continue;
    const email = lower(g.email);
    if (!EMAIL_RE.test(email)) throw new SignError(`Enter a valid email for ${pg.name}.`);
    const key = `pg${g.index + 1}`;
    docs.push({ key, kind: "pg", title: `Personal Guarantee (unlimited) – ${pg.name}`, file_name: pg.file_name, original_path: pg.path, original_sha256: pg.sha256 });
    guarantors.push({ key, name: pg.name, email, dob: pg.dob, address: pg.address });
  }
  if (!docs.length) throw new SignError("Choose at least one document to send.");

  // Check the stored files are the ones fingerprinted when they were raised.
  for (const d of docs) {
    const bytes = await getFile(supabase, d.original_path);
    if (sha256(bytes) !== d.original_sha256) throw new SignError(`${d.file_name} has changed since it was raised. Raise the documents again.`, 409);
  }

  const { data: env, error } = await supabase
    .from("ffg_sign_envelopes")
    .insert({
      proposal_id: p.id,
      agreement_number: p.extras?.reserved_agreement_number || null,
      company_name: p.company_name,
      created_by: actor.name || actor.email,
      created_by_email: actor.email,
      documents: docs,
    })
    .select("*")
    .single();
  if (error || !env) throw new SignError(error?.message || "Couldn't create the envelope.", 500);

  const rows: Rec[] = [];
  if (pack.hp) {
    rows.push({ envelope_id: env.id, role: "hirer", doc_keys: ["hp"], ...hirer });
    if (co) rows.push({ envelope_id: env.id, role: "co_hirer", doc_keys: ["hp"], ...co });
  }
  for (const g of guarantors) {
    rows.push({ envelope_id: env.id, role: "guarantor", doc_keys: [g.key], name: g.name, email: g.email, address: g.address, dob: /^\d{4}-\d{2}-\d{2}$/.test(g.dob) ? g.dob : null });
  }
  rows.push({ envelope_id: env.id, role: "owner", doc_keys: docs.map((d) => d.key), ...owner });
  const { data: recs, error: rErr } = await supabase.from("ffg_sign_recipients").insert(rows).select("*");
  if (rErr || !recs) {
    await supabase.from("ffg_sign_envelopes").delete().eq("id", env.id);
    throw new SignError(rErr?.message || "Couldn't save the signers.", 500);
  }

  await logSign(supabase, env.id, null, "created", { ip: null, ua: null }, {
    by: actor.name || actor.email,
    documents: docs.map((d) => ({ key: d.key, file: d.file_name, sha256: d.original_sha256 })),
  });
  const withMsg = { ...env, _message: str(input.message) };
  const failures: string[] = [];
  for (const r of recs.filter((x) => x.role !== "owner")) {
    try {
      await invite(supabase, withMsg, r);
    } catch (e: any) {
      failures.push(e.message);
    }
  }
  await proposalEvent(supabase, p.id, actor.name || actor.email, "esign_sent", {
    envelope_id: env.id,
    to: recs.filter((x) => x.role !== "owner").map((x) => `${x.name} <${x.email}>`),
    documents: docs.map((d) => d.file_name),
  });
  return { envelope_id: env.id, failures };
}

/* ---------------- signer side ---------------- */

export async function recipientByToken(supabase: SupabaseClient, token: string) {
  if (!/^[A-Za-z0-9_-]{30,60}$/.test(token)) throw new SignError("This signing link isn't valid.", 404);
  const { data: r } = await supabase.from("ffg_sign_recipients").select("*").eq("token_hash", sha256(token)).maybeSingle();
  if (!r) throw new SignError("This signing link isn't valid any more. If you were sent a newer email, use the link in that one.", 404);
  const { data: env } = await supabase.from("ffg_sign_envelopes").select("*").eq("id", r.envelope_id).single();
  if (!env) throw new SignError("This signing link isn't valid.", 404);
  return { r, env };
}

function assertOpen(env: Env, r: Rec) {
  if (env.status === "voided") throw new SignError("Future FG has cancelled this request. They'll send a new link if it's still needed.", 410);
  if (env.status === "declined") throw new SignError("Signing has stopped because one of the parties declined.", 410);
  if (env.status === "sent" && new Date(env.expires_at).getTime() < Date.now()) throw new SignError("This signing link has expired. Ask Future FG to send it again.", 410);
  if (r.status === "waiting") throw new SignError("It's not your turn to sign yet.", 409);
}

async function openedKeys(supabase: SupabaseClient, envId: string, rid: string) {
  const { data } = await supabase.from("ffg_sign_events").select("detail").eq("envelope_id", envId).eq("recipient_id", rid).eq("kind", "document_opened");
  return new Set((data || []).map((e: any) => String(e.detail?.key)));
}

export async function signerState(supabase: SupabaseClient, token: string, ctx: Ctx) {
  const { r, env } = await recipientByToken(supabase, token);
  const docs = (env.documents as SignDoc[]).filter((d) => r.doc_keys.includes(d.key));
  const done = r.status === "signed" || env.status === "completed";
  if (!done) assertOpen(env, r);
  if (!done && r.status === "sent") {
    await supabase.from("ffg_sign_recipients").update({ status: "viewed", viewed_at: new Date().toISOString() }).eq("id", r.id).eq("status", "sent");
  }
  if (!done) await logSign(supabase, env.id, r.id, "viewed", ctx);
  let witnessFor: string | null = null;
  if (r.role === "witness" && r.witness_for) {
    const { data } = await supabase.from("ffg_sign_recipients").select("name, signed_at").eq("id", r.witness_for).maybeSingle();
    witnessFor = data?.name || null;
  }
  const opened = await openedKeys(supabase, env.id, r.id);
  return {
    agreement_number: env.agreement_number,
    company: env.company_name,
    envelope_status: env.status,
    me: {
      name: r.name,
      email: r.email,
      role: r.role,
      role_label: ROLE_LABEL[r.role] || r.role,
      status: r.status,
      signed_at: r.signed_at,
      needs_check: r.role === "guarantor" && !!r.dob && !r.identity_checked_at,
      locked: r.check_attempts >= 5 && !r.identity_checked_at,
    },
    witness_for: witnessFor,
    documents: docs.map((d) => ({ key: d.key, title: d.title, opened: opened.has(d.key) })),
  };
}

export async function signerDocument(supabase: SupabaseClient, token: string, key: string, ctx: Ctx) {
  const { r, env } = await recipientByToken(supabase, token);
  const d = (env.documents as SignDoc[]).find((x) => x.key === key);
  if (!d || !r.doc_keys.includes(key)) throw new SignError("Document not found.", 404);
  // Once completed, signers get the signed copy.
  if ((env.status === "completed" || r.status === "signed") && d.signed_path) {
    return { bytes: await getFile(supabase, d.signed_path), name: `Signed - ${d.file_name}` };
  }
  assertOpen(env, r);
  const bytes = await getFile(supabase, d.original_path);
  if (sha256(bytes) !== d.original_sha256) throw new SignError("This document has changed since it was sent and can't be signed. Future FG has been told.", 409);
  await logSign(supabase, env.id, r.id, "document_opened", ctx, { key, file: d.file_name, sha256: d.original_sha256 });
  return { bytes, name: d.file_name };
}

const normDob = (s: string) => {
  const t = String(s || "").trim();
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = t.match(/^(\d{1,2})[/.\- ](\d{1,2})[/.\- ](\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  return "";
};

export async function signerCheck(supabase: SupabaseClient, token: string, dob: string, ctx: Ctx) {
  const { r, env } = await recipientByToken(supabase, token);
  assertOpen(env, r);
  if (r.identity_checked_at || !r.dob) return { ok: true };
  if (r.check_attempts >= 5) throw new SignError("Too many attempts. Contact Future FG to be sent a new link.", 423);
  const okDob = normDob(dob) === String(r.dob).slice(0, 10);
  if (!okDob) {
    await supabase.from("ffg_sign_recipients").update({ check_attempts: r.check_attempts + 1 }).eq("id", r.id);
    await logSign(supabase, env.id, r.id, "identity_failed", ctx, { attempt: r.check_attempts + 1 });
    throw new SignError(`That date of birth doesn't match our records.${r.check_attempts + 1 >= 5 ? " The link is now locked – contact Future FG." : ""}`, 400);
  }
  await supabase.from("ffg_sign_recipients").update({ identity_checked_at: new Date().toISOString() }).eq("id", r.id);
  await logSign(supabase, env.id, r.id, "identity_checked", ctx, { method: "date of birth" });
  return { ok: true };
}

function readPng(dataUrl: unknown) {
  const s = String(dataUrl || "");
  const m = s.match(/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/);
  if (!m) throw new SignError("Add your signature first.");
  const bytes = new Uint8Array(Buffer.from(m[1], "base64"));
  if (bytes.length < 400 || bytes.length > 400_000) throw new SignError("That signature didn't come through – please sign again.");
  if (!(bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)) throw new SignError("That signature didn't come through – please sign again.");
  return bytes;
}

export type SignBody = {
  signature: string;
  method: "drawn" | "typed";
  typed_name: string;
  consent: boolean;
  witness?: { name: string; email: string; address: string };
  witness_confirm?: boolean;
};

export async function signerSign(supabase: SupabaseClient, token: string, body: SignBody, ctx: Ctx) {
  const { r, env } = await recipientByToken(supabase, token);
  if (r.status === "signed") return { done: true, completed: env.status === "completed" };
  assertOpen(env, r);
  if (env.status !== "sent") throw new SignError("This request is closed.", 410);
  if (body.consent !== true) throw new SignError("Tick the box to agree to sign electronically.");
  const typed = str(body.typed_name);
  if (!typed || typed.length < 3) throw new SignError("Type your full name.");
  if (r.role === "guarantor" && r.dob && !r.identity_checked_at) throw new SignError("Confirm your date of birth first.");
  const opened = await openedKeys(supabase, env.id, r.id);
  const unread = (r.doc_keys as string[]).filter((k) => !opened.has(k));
  if (unread.length) throw new SignError("Open and read each document before signing.");

  let witness: { name: string; email: string; address: string } | null = null;
  if (r.role === "guarantor") {
    const w = body.witness || ({} as any);
    witness = { name: str(w.name) || "", email: lower(w.email), address: str(w.address) || "" };
    if (!witness.name || !witness.address || !EMAIL_RE.test(witness.email)) throw new SignError("Enter your witness's full name, email and address.");
    const { data: all } = await supabase.from("ffg_sign_recipients").select("email, name").eq("envelope_id", env.id);
    if ((all || []).some((x: any) => lower(x.email) === witness!.email)) throw new SignError("Your witness needs their own email address – not yours or another signer's.");
    if (lower(witness.name) === lower(r.name)) throw new SignError("You can't witness your own signature.");
  }
  if (r.role === "witness" && body.witness_confirm !== true) throw new SignError("Confirm that you were present when the guarantor signed.");

  const png = readPng(body.signature);
  const sigPath = `envelopes/${env.id}/signatures/${r.id}.png`;
  await putFile(supabase, sigPath, png, "image/png");
  const now = new Date().toISOString();
  const { data: claimed, error } = await supabase
    .from("ffg_sign_recipients")
    .update({
      status: "signed",
      signed_at: now,
      signed_ip: ctx.ip,
      signed_user_agent: ctx.ua?.slice(0, 400) || null,
      signed_name: typed,
      signature_method: body.method === "typed" ? "typed" : "drawn",
      signature_path: sigPath,
    })
    .eq("id", r.id)
    .in("status", ["sent", "viewed"])
    .select("id");
  if (error) throw new SignError(error.message, 500);
  if (!claimed?.length) return { done: true, completed: false };

  await logSign(supabase, env.id, r.id, "consented", ctx, { text: "Agreed to sign electronically and that the electronic signature is binding." });
  await logSign(supabase, env.id, r.id, "signed", ctx, {
    typed_name: typed,
    method: body.method === "typed" ? "typed" : "drawn",
    signature_sha256: sha256(png),
    documents: (env.documents as SignDoc[]).filter((d) => r.doc_keys.includes(d.key)).map((d) => ({ key: d.key, sha256: d.original_sha256 })),
    ...(r.role === "witness" ? { confirmed_present: true } : {}),
  });
  await proposalEvent(supabase, env.proposal_id, r.name, "esign_signed", { role: r.role, name: r.name, email: r.email });

  if (witness) {
    const { data: w, error: wErr } = await supabase
      .from("ffg_sign_recipients")
      .insert({ envelope_id: env.id, role: "witness", doc_keys: r.doc_keys, witness_for: r.id, name: witness.name, email: witness.email, address: witness.address })
      .select("*")
      .single();
    if (wErr || !w) throw new SignError(wErr?.message || "Couldn't save your witness.", 500);
    await logSign(supabase, env.id, r.id, "witness_nominated", ctx, { name: witness.name, email: witness.email, address: witness.address });
    await invite(supabase, { ...env, _witnessFor: r.name }, w, false, ctx).catch(async (e) => {
      await logSign(supabase, env.id, w.id, "invite_failed", {}, { error: e.message });
    });
  }

  const completed = await advance(supabase, env.id, ctx);
  return { done: true, completed };
}

export async function signerDecline(supabase: SupabaseClient, token: string, reason: string, ctx: Ctx) {
  const { r, env } = await recipientByToken(supabase, token);
  assertOpen(env, r);
  if (r.status === "signed") throw new SignError("You've already signed.");
  const why = str(reason)?.slice(0, 1000) || "No reason given";
  await supabase.from("ffg_sign_recipients").update({ status: "declined", declined_at: new Date().toISOString(), decline_reason: why }).eq("id", r.id);
  await supabase.from("ffg_sign_envelopes").update({ status: "declined", declined_at: new Date().toISOString(), decline_reason: `${r.name}: ${why}`, updated_at: new Date().toISOString() }).eq("id", env.id).eq("status", "sent");
  await logSign(supabase, env.id, r.id, "declined", ctx, { reason: why });
  await proposalEvent(supabase, env.proposal_id, r.name, "esign_declined", { name: r.name, role: r.role, reason: why });
  if (env.created_by_email) {
    await sendMail({
      to: env.created_by_email,
      subject: `Declined to sign – ${env.agreement_number} ${env.company_name}`,
      text: `${r.name} (${ROLE_LABEL[r.role] || r.role}, ${r.email}) declined to sign ${env.agreement_number} for ${env.company_name}.\n\nReason: ${why}\n\nThe request has been stopped. Open the proposal in the portal to send again.`,
    }).catch(() => undefined);
  }
  return { declined: true };
}

/** Moves the envelope on: FFG countersigns once everyone else has, then it is finalised. */
async function advance(supabase: SupabaseClient, envelopeId: string, ctx: Partial<Ctx> = {}) {
  const { data: env } = await supabase.from("ffg_sign_envelopes").select("*").eq("id", envelopeId).single();
  if (!env || env.status !== "sent") return false;
  const { data: recs } = await supabase.from("ffg_sign_recipients").select("*").eq("envelope_id", envelopeId);
  const all = recs || [];
  const others = all.filter((x) => x.role !== "owner");
  const owner = all.find((x) => x.role === "owner");
  // Every guarantor needs a signed witness before FFG countersigns.
  const guarantorsWitnessed = all
    .filter((x) => x.role === "guarantor")
    .every((g) => all.some((w) => w.role === "witness" && w.witness_for === g.id && w.status === "signed"));
  const othersDone = others.length > 0 ? others.every((x) => x.status === "signed") && guarantorsWitnessed : true;
  if (!owner) return false;
  if (othersDone && owner.status === "waiting") {
    await invite(supabase, env, owner, false, ctx);
    return false;
  }
  if (othersDone && owner.status === "signed") {
    await finalise(supabase, env, all);
    return true;
  }
  return false;
}

/* ---------------- finishing ---------------- */

const EVENT_TEXT: Record<string, (name: string, d: any) => string> = {
  created: (_n, d) => `Sent for signature by ${d.by}`,
  invite_sent: (n, d) => `Signing link emailed to ${n} (${d.to})`,
  reminder_sent: (n, d) => `Reminder emailed to ${n} (${d.to})`,
  viewed: (n) => `Signing page opened by ${n}`,
  document_opened: (n, d) => `${n} opened ${d.file}`,
  identity_checked: (n) => `${n} confirmed their date of birth`,
  identity_failed: (n) => `${n} entered a date of birth that didn't match`,
  consented: (n) => `${n} agreed to sign electronically`,
  witness_nominated: (n, d) => `${n} named ${d.name} (${d.email}) as witness`,
  signed: (n, d) => `Signed by ${n} (${d.method})${d.confirmed_present ? ", confirming they were present when the guarantor signed" : ""}`,
  completed: () => "All parties signed. Document completed.",
};

async function finalise(supabase: SupabaseClient, env: Env, recs: Rec[]) {
  const completedAt = new Date();
  const { events, intact } = await loadEvents(supabase, env.id);
  if (!intact) throw new SignError("The signing history doesn't verify, so the documents weren't completed. Contact support.", 500);
  const byId = new Map(recs.map((r) => [r.id, r]));
  const pngs = new Map<string, Uint8Array>();
  for (const r of recs) if (r.signature_path) pngs.set(r.id, await getFile(supabase, r.signature_path));

  const docs: SignDoc[] = [...(env.documents as SignDoc[])];
  const out: Array<{ doc: SignDoc; bytes: Uint8Array }> = [];
  for (const d of docs) {
    const original = await getFile(supabase, d.original_path);
    if (sha256(original) !== d.original_sha256) throw new SignError(`${d.file_name} changed after it was sent. Not completed.`, 409);
    const signers = recs.filter((r) => r.doc_keys.includes(d.key) && r.status === "signed");
    const stampers: StampSigner[] = signers.map((r) => ({ role: r.role, name: r.name, position: r.position, phone: r.phone, address: r.address, signedAt: new Date(r.signed_at), png: pngs.get(r.id)! }));
    const pdf = await PDFDocument.load(original);
    if (d.kind === "hp") await stampHp(pdf, stampers);
    else await stampPg(pdf, stampers, completedAt);
    flattenForm(pdf);

    const ids = new Set(signers.map((s) => s.id));
    const audit: AuditEvent[] = events
      .filter((e: any) => {
        if (!e.recipient_id) return true;
        if (!ids.has(e.recipient_id)) return false;
        return e.kind !== "document_opened" || e.detail?.key === d.key;
      })
      .map((e: any) => ({ at: new Date(e.at), text: (EVENT_TEXT[e.kind] || ((n: string) => `${e.kind} – ${n}`))(byId.get(e.recipient_id)?.name || "", e.detail), ip: e.ip }));
    audit.push({ at: completedAt, text: EVENT_TEXT.completed("", {}) });
    const order = ["hirer", "co_hirer", "guarantor", "witness", "owner"];
    await appendAuditReport(pdf, {
      documentTitle: d.title,
      fileName: d.file_name,
      agreementNumber: env.agreement_number || "",
      company: env.company_name || "",
      envelopeId: env.id,
      createdAt: new Date(env.created_at),
      createdBy: env.created_by || "",
      completedAt,
      originalSha256: d.original_sha256,
      signers: signers
        .sort((a, b) => order.indexOf(a.role) - order.indexOf(b.role))
        .map((r) => ({ role: r.role, name: r.name, email: r.email, signedAt: new Date(r.signed_at), ip: r.signed_ip, method: r.signature_method, check: r.identity_checked_at ? "date of birth confirmed" : null })),
      events: audit,
    });
    const { bytes, sealed } = await saveSealed(pdf, { reason: `${d.title} – signed by all parties (${env.agreement_number})` });
    const signedName = `Signed - ${d.file_name}`;
    const path = `envelopes/${env.id}/signed/${signedName.replace(/[^\w .()-]/g, "_")}`;
    await putFile(supabase, path, bytes, "application/pdf");
    d.signed_path = path;
    d.signed_sha256 = sha256(bytes);
    d.sealed = sealed;
    out.push({ doc: d, bytes });
  }

  // Into the deal's Drive folder, where the pre-payout check looks for signed documents.
  const { data: proposal } = await supabase.from("ffg_proposals").select("extras").eq("id", env.proposal_id).single();
  const folderLink = proposal?.extras?.docs?.folder_link;
  const folderId = folderLink ? folderIdFromLink(folderLink) : null;
  let driveNote: string | null = null;
  if (folderId) {
    try {
      const token = await driveAccessToken(supabase, { write: true });
      for (const o of out) {
        const up = await uploadDriveFile(token, folderId, `Signed - ${o.doc.file_name}`, "application/pdf", o.bytes);
        o.doc.drive_link = up.link;
      }
    } catch (e: any) {
      driveNote = e?.message || "Drive upload failed";
    }
  } else driveNote = "No Drive folder on the proposal";

  await supabase
    .from("ffg_sign_envelopes")
    .update({ status: "completed", completed_at: completedAt.toISOString(), documents: docs, updated_at: completedAt.toISOString() })
    .eq("id", env.id);
  await logSign(supabase, env.id, null, "completed", {}, {
    documents: docs.map((d) => ({ key: d.key, signed_sha256: d.signed_sha256, sealed: d.sealed })),
    ...(driveNote ? { drive: driveNote } : {}),
  });
  await proposalEvent(supabase, env.proposal_id, "E-signature", "esign_completed", {
    envelope_id: env.id,
    files: docs.map((d) => `Signed - ${d.file_name}`),
    ...(driveNote ? { drive_error: driveNote } : {}),
  });

  // Each signer gets a copy of what they signed; FFG gets everything.
  for (const r of recs.filter((x) => x.status === "signed")) {
    const mine = out.filter((o) => r.doc_keys.includes(o.doc.key));
    if (!mine.length) continue;
    await sendMail({
      to: r.email,
      subject: `Signed – ${env.agreement_number} ${env.company_name}`,
      text: `Hi ${String(r.name).split(/\s+/)[0]},\n\nEveryone has now signed. Your signed ${mine.length === 1 ? "copy is" : "copies are"} attached for your records, each with a Final Audit Report on the last page.\n\nKind regards,\nFuture FG`,
      attachments: mine.map((o) => ({ filename: `Signed - ${o.doc.file_name}`, content: o.bytes })),
      bcc: r.role === "owner" && env.created_by_email && env.created_by_email !== r.email ? [env.created_by_email] : undefined,
    }).catch(() => undefined);
  }
}

/* ---------------- admin ---------------- */

/** Re-runs the last step if completing failed part way (e.g. a timeout) after FFG signed. */
export async function retryFinalise(supabase: SupabaseClient, proposalId: string, envelopeId: string) {
  const env = await adminEnv(supabase, proposalId, envelopeId);
  if (env.status === "completed") return true;
  if (env.status !== "sent") throw new SignError("This request is closed.");
  return advance(supabase, env.id);
}

export async function envelopesFor(supabase: SupabaseClient, proposalId: string) {
  const { data: envs } = await supabase.from("ffg_sign_envelopes").select("*").eq("proposal_id", proposalId).order("created_at", { ascending: false });
  const list = [];
  for (const env of envs || []) {
    const { data: recs } = await supabase
      .from("ffg_sign_recipients")
      .select("id, role, name, email, status, sent_at, viewed_at, signed_at, declined_at, decline_reason, witness_for, reminders, signed_ip, identity_checked_at, check_attempts")
      .eq("envelope_id", env.id)
      .order("created_at");
    const { events, intact } = await loadEvents(supabase, env.id);
    list.push({
      ...env,
      recipients: recs || [],
      history_intact: intact,
      history: events.slice(-40).map((e: any) => ({ at: e.at, kind: e.kind, recipient_id: e.recipient_id, ip: e.ip, detail: e.detail })),
    });
  }
  return list;
}

async function adminEnv(supabase: SupabaseClient, proposalId: string, envelopeId: string) {
  const { data: env } = await supabase.from("ffg_sign_envelopes").select("*").eq("id", envelopeId).eq("proposal_id", proposalId).maybeSingle();
  if (!env) throw new SignError("Envelope not found.", 404);
  return env;
}

export async function resendTo(supabase: SupabaseClient, proposalId: string, envelopeId: string, recipientId: string, actor: string) {
  const env = await adminEnv(supabase, proposalId, envelopeId);
  if (env.status !== "sent") throw new SignError("This request is closed.");
  const { data: r } = await supabase.from("ffg_sign_recipients").select("*").eq("id", recipientId).eq("envelope_id", env.id).maybeSingle();
  if (!r) throw new SignError("Signer not found.", 404);
  if (!["sent", "viewed"].includes(r.status)) throw new SignError(r.status === "waiting" ? "They aren't due to sign yet." : "They've already finished.");
  // A fresh link also unlocks a guarantor who ran out of date-of-birth attempts.
  if (r.check_attempts >= 5) await supabase.from("ffg_sign_recipients").update({ check_attempts: 0 }).eq("id", r.id);
  let witnessFor: string | undefined;
  if (r.role === "witness" && r.witness_for) {
    const { data } = await supabase.from("ffg_sign_recipients").select("name").eq("id", r.witness_for).maybeSingle();
    witnessFor = data?.name;
  }
  await invite(supabase, { ...env, _witnessFor: witnessFor }, r, true, {});
  await proposalEvent(supabase, proposalId, actor, "esign_reminder", { name: r.name, email: r.email });
}

export async function voidEnvelope(supabase: SupabaseClient, proposalId: string, envelopeId: string, actor: string, reason: string) {
  const env = await adminEnv(supabase, proposalId, envelopeId);
  if (env.status !== "sent") throw new SignError("Only an envelope that's still out for signature can be cancelled.");
  const why = str(reason) || "Cancelled";
  await supabase.from("ffg_sign_envelopes").update({ status: "voided", voided_at: new Date().toISOString(), voided_by: actor, void_reason: why, updated_at: new Date().toISOString() }).eq("id", env.id);
  await supabase.from("ffg_sign_recipients").update({ token_hash: null }).eq("envelope_id", env.id).neq("status", "signed");
  await logSign(supabase, env.id, null, "voided", {}, { by: actor, reason: why });
  await proposalEvent(supabase, proposalId, actor, "esign_voided", { envelope_id: env.id, reason: why });
}

export async function signedLink(supabase: SupabaseClient, proposalId: string, envelopeId: string, key: string) {
  const env = await adminEnv(supabase, proposalId, envelopeId);
  const d = (env.documents as SignDoc[]).find((x) => x.key === key);
  const path = d?.signed_path || d?.original_path;
  if (!path) throw new SignError("Document not found.", 404);
  const { data, error } = await supabase.storage.from(BUCKET).createSignedUrl(path, 300, { download: `${d?.signed_path ? "Signed - " : ""}${d!.file_name}` });
  if (error || !data) throw new SignError(error?.message || "Couldn't make a link.", 500);
  return data.signedUrl;
}

export { ukDateTime };
