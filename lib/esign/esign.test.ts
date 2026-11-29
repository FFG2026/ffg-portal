import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "zlib";
import { randomUUID } from "crypto";
import { writeFileSync } from "fs";
import { PDFDocument } from "pdf-lib";
import { GENESIS, canonical, eventHash, verifyChain, type ChainEvent } from "./crypto";
import { fillHirePurchaseAgreement } from "../proposals/documents/fill-hp";
import { fillPersonalGuarantee } from "../proposals/documents/fill-pg";
import { createEnvelope, envelopesFor, signerCheck, signerDocument, signerSign, signerState, storeSignPack, voidEnvelope } from "./service";

/* ---------- a small in-memory stand-in for the parts of Supabase the signing code uses ---------- */

type Row = Record<string, any>;
const DEFAULTS: Record<string, () => Row> = {
  ffg_sign_envelopes: () => ({ status: "sent", documents: [], created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 30 * 864e5).toISOString() }),
  ffg_sign_recipients: () => ({ status: "waiting", check_attempts: 0, reminders: 0, doc_keys: [], created_at: new Date().toISOString() }),
  ffg_sign_events: () => ({ detail: {} }),
  ffg_proposal_events: () => ({ created_at: new Date().toISOString() }),
  ffg_proposals: () => ({}),
};
const UNIQUE: Record<string, string[][]> = { ffg_sign_events: [["envelope_id", "prev_hash"]], ffg_sign_recipients: [["token_hash"]] };

function fakeSupabase() {
  const tables: Record<string, Row[]> = {};
  const files = new Map<string, Uint8Array>();
  const t = (name: string) => (tables[name] ||= []);

  function query(table: string) {
    let op: "select" | "insert" | "update" | "delete" = "select";
    let payload: any = null;
    let returning = false;
    let single: "one" | "maybe" | null = null;
    const filters: Array<(r: Row) => boolean> = [];
    let orderBy: [string, boolean] | null = null;
    const run = () => {
      const rows = t(table);
      if (op === "insert") {
        const list: Row[] = (Array.isArray(payload) ? payload : [payload]).map((r: Row): Row => ({ id: randomUUID(), ...DEFAULTS[table]?.(), ...r }));
        for (const r of list) {
          for (const cols of UNIQUE[table] || []) {
            if (cols.every((c) => r[c] != null) && rows.some((x) => cols.every((c) => x[c] === r[c]))) return { data: null, error: { message: "duplicate key value violates unique constraint" } };
          }
        }
        rows.push(...list.map((r: Row) => structuredClone(r)));
        return finish(list);
      }
      const hit = rows.filter((r) => filters.every((f) => f(r)));
      if (op === "update") {
        for (const r of hit) Object.assign(r, structuredClone(payload));
        return finish(hit);
      }
      if (op === "delete") {
        tables[table] = rows.filter((r) => !hit.includes(r));
        return finish(hit);
      }
      let out = hit.map((r) => structuredClone(r));
      if (orderBy) {
        const [k, asc] = orderBy;
        out = out.sort((a, b) => (a[k] > b[k] ? 1 : a[k] < b[k] ? -1 : 0) * (asc ? 1 : -1));
      }
      return finish(out, true);
    };
    const finish = (list: Row[], isSelect = false) => {
      const data = isSelect || returning ? list.map((r) => structuredClone(r)) : null;
      if (single === "one") return data && data.length === 1 ? { data: data[0], error: null } : { data: null, error: { message: "not exactly one row" } };
      if (single === "maybe") return { data: data?.[0] ?? null, error: null };
      return { data, error: null };
    };
    const b: any = {
      select: () => ((op === "select" ? null : (returning = true)), b),
      insert: (r: any) => ((op = "insert"), (payload = r), b),
      update: (r: any) => ((op = "update"), (payload = r), b),
      delete: () => ((op = "delete"), b),
      eq: (k: string, v: any) => (filters.push((r) => r[k] === v), b),
      neq: (k: string, v: any) => (filters.push((r) => r[k] !== v), b),
      in: (k: string, v: any[]) => (filters.push((r) => v.includes(r[k])), b),
      order: (k: string, o?: { ascending?: boolean }) => ((orderBy = [k, o?.ascending !== false]), b),
      single: () => ((single = "one"), b),
      maybeSingle: () => ((single = "maybe"), b),
      then: (res: any, rej: any) => Promise.resolve().then(run).then(res, rej),
    };
    return b;
  }
  const client: any = {
    from: query,
    storage: {
      from: () => ({
        upload: async (path: string, bytes: Buffer) => (files.set(path, new Uint8Array(bytes)), { error: null }),
        download: async (path: string) => (files.has(path) ? { data: new Blob([Buffer.from(files.get(path)!)]), error: null } : { data: null, error: { message: "not found" } }),
        createSignedUrl: async (path: string) => ({ data: { signedUrl: `https://storage.test/${path}` }, error: null }),
      }),
    },
  };
  return { client, tables, files };
}

/* ---------- helpers ---------- */

function png(): string {
  const w = 240;
  const h = 70;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * (w * 4 + 1) + 1 + x * 4;
      raw[i + 2] = 90;
      raw[i + 3] = Math.abs(y - 35 - 18 * Math.sin(x / 14)) < 3 ? 255 : 0;
    }
  const crc = (b: Buffer) => {
    let c = ~0;
    for (let j = 0; j < b.length; j++) {
      c ^= b[j];
      for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
    }
    return (~c) >>> 0;
  };
  const chunk = (type: string, d: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(d.length);
    const td = Buffer.concat([Buffer.from(type), d]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const bytes = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
  return `data:image/png;base64,${bytes.toString("base64")}`;
}

const sent: Array<{ to: string; subject: string; text: string; attachments?: any[] }> = [];
const linkFor = (email: string) => {
  const m = [...sent].reverse().find((x) => x.to === email);
  const tok = m?.text.match(/\/sign\/([A-Za-z0-9_-]+)/)?.[1];
  assert.ok(tok, `no signing link emailed to ${email}`);
  return tok!;
};
const ctx = { ip: "81.2.69.160", ua: "test-agent" };

async function setup() {
  process.env.RESEND_API_KEY = "test";
  process.env.APP_URL = "https://portal.test";
  delete process.env.ESIGN_P12_BASE64;
  sent.length = 0;
  (globalThis as any).fetch = async (url: string, init: any) => {
    assert.match(String(url), /api\.resend\.com/);
    const b = JSON.parse(init.body);
    sent.push({ to: Array.isArray(b.to) ? b.to[0] : b.to, subject: b.subject, text: b.text, attachments: b.attachments });
    return new Response(JSON.stringify({ id: `em_${sent.length}` }), { status: 200 });
  };
  const sb = fakeSupabase();
  const hp = await fillHirePurchaseAgreement({
    agreementNumber: "HP300", hirerName: "ACME HAULAGE LTD", companyNumber: "01234567", email: "john@acme.test", contactName: "John Smith", phone: "07700900123", addressLine1: "1 High St", addressLine2: "Rochester", postcode: "ME1 1AA",
    goods: [{ description: "DAF XF 480", chassis: "XLR123", reg: "KX71ABC", condition: "Used", regDate: "01/09/21" }], cashPrice: 65000, vat: 13000, deposit: 6500, documentationFee: 195, termMonths: 48, monthly: 1550.25, optionFee: 100, supplierName: "Truck Sales Ltd", signatoryName: "John Smith", signatoryPosition: "Director",
  });
  const pg = await fillPersonalGuarantee({ guarantorName: "John Smith", guarantorDob: "1975-03-14", guarantorAddress: "22 Acacia Ave, Maidstone", companyName: "ACME HAULAGE LTD", companyNumber: "01234567", companyAddress: "1 High St, Rochester" });
  const proposalId = randomUUID();
  const pack = await storeSignPack(sb.client, proposalId, 1, [
    { kind: "hp", name: "HP Agreement - ACME HAULAGE LTD - HP300.pdf", bytes: hp },
    { kind: "pg", name: "Personal Guarantee - John Smith - ACME HAULAGE LTD - HP300.pdf", bytes: pg, guarantor: { name: "John Smith", dob: "1975-03-14", address: "22 Acacia Ave, Maidstone" } },
  ], { signatory_name: "John Smith", signatory_position: "Director", email: "john@acme.test", phone: "07700900123" });
  const p = { id: proposalId, company_name: "ACME HAULAGE LTD", extras: { reserved_agreement_number: "HP300", docs: { sign_pack: pack } } };
  sb.tables.ffg_proposals = [structuredClone(p)];
  return { sb, p };
}

const sendInput = {
  hirer: { name: "John Smith", email: "john@acme.test", phone: "07700900123", position: "Director" },
  guarantors: [{ index: 0, email: "john.home@personal.test" }],
  owner: { name: "Owen Brunning", email: "olb@ffg.finance", position: "Managing Director" },
};

/* ---------- tests ---------- */

test("event chain: any edited or removed event is detected", () => {
  const rows: Array<ChainEvent & { prev_hash: string; hash: string }> = [];
  let prev = GENESIS;
  for (let i = 0; i < 4; i++) {
    const e: ChainEvent = { envelope_id: "e", recipient_id: null, at: new Date(1e12 + i).toISOString(), kind: `k${i}`, ip: null, user_agent: null, detail: { i, b: { z: 1, a: 2 } } };
    const hash = eventHash(prev, e);
    rows.push({ ...e, prev_hash: prev, hash });
    prev = hash;
  }
  assert.equal(verifyChain(rows), -1);
  assert.equal(canonical({ b: 1, a: [2, { d: 1, c: 2 }] }), '{"a":[2,{"c":2,"d":1}],"b":1}');
  const edited = structuredClone(rows);
  edited[2].detail.i = 99;
  assert.equal(verifyChain(edited), 2);
  assert.equal(verifyChain([rows[0], rows[2], rows[3]]), 1);
});

test("full signing: hirer, guarantor with witness, then Future FG countersigns", async () => {
  const { sb, p } = await setup();
  const out = await createEnvelope(sb.client, p, { name: "Owen Brunning", email: "olb@ffg.finance" }, sendInput);
  assert.deepEqual(out.failures, []);
  assert.deepEqual(sent.map((m) => m.to).sort(), ["john.home@personal.test", "john@acme.test"], "FFG isn't emailed until the others have signed");
  await assert.rejects(createEnvelope(sb.client, p, { name: "x", email: "x@y.z" }, sendInput), /already out for signature/);

  // Hirer
  const hirerTok = linkFor("john@acme.test");
  const st = await signerState(sb.client, hirerTok, ctx);
  assert.equal(st.me.role, "hirer");
  assert.deepEqual(st.documents.map((d) => d.key), ["hp"]);
  const signHirer = { signature: png(), method: "drawn" as const, typed_name: "John Smith", consent: true };
  await assert.rejects(signerSign(sb.client, hirerTok, signHirer, ctx), /Open and read/);
  await signerDocument(sb.client, hirerTok, "hp", ctx);
  await assert.rejects(signerDocument(sb.client, hirerTok, "pg1", ctx), /not found/, "hirer can't open the guarantee");
  await assert.rejects(signerSign(sb.client, hirerTok, { ...signHirer, consent: false }, ctx), /agree to sign/);
  assert.deepEqual(await signerSign(sb.client, hirerTok, signHirer, ctx), { done: true, completed: false });
  assert.deepEqual(await signerSign(sb.client, hirerTok, signHirer, ctx), { done: true, completed: false }, "signing twice is harmless");

  // Guarantor
  const gTok = linkFor("john.home@personal.test");
  assert.equal((await signerState(sb.client, gTok, ctx)).me.needs_check, true);
  await assert.rejects(signerCheck(sb.client, gTok, "1980-01-01", ctx), /doesn't match/);
  await signerCheck(sb.client, gTok, "14/03/1975", ctx);
  await signerDocument(sb.client, gTok, "pg1", ctx);
  const gSign = { signature: png(), method: "typed" as const, typed_name: "John Smith", consent: true };
  await assert.rejects(signerSign(sb.client, gTok, gSign, ctx), /witness/);
  await assert.rejects(signerSign(sb.client, gTok, { ...gSign, witness: { name: "Pat", email: "john@acme.test", address: "x" } }, ctx), /own email/);
  await signerSign(sb.client, gTok, { ...gSign, witness: { name: "Peter Jones", email: "peter@witness.test", address: "5 Church Lane, Chatham, ME4 6QR" } }, ctx);
  assert.ok(!sent.some((m) => m.to === "olb@ffg.finance"), "still waiting for the witness");

  // Witness
  const wTok = linkFor("peter@witness.test");
  const ws = await signerState(sb.client, wTok, ctx);
  assert.equal(ws.me.role, "witness");
  assert.equal(ws.witness_for, "John Smith");
  await signerDocument(sb.client, wTok, "pg1", ctx);
  const wSign = { signature: png(), method: "drawn" as const, typed_name: "Peter Jones", consent: true };
  await assert.rejects(signerSign(sb.client, wTok, wSign, ctx), /present/);
  await signerSign(sb.client, wTok, { ...wSign, witness_confirm: true }, ctx);

  // Future FG
  const oTok = linkFor("olb@ffg.finance");
  const os = await signerState(sb.client, oTok, ctx);
  assert.deepEqual(os.documents.map((d) => d.key), ["hp", "pg1"]);
  await signerDocument(sb.client, oTok, "hp", ctx);
  await signerDocument(sb.client, oTok, "pg1", ctx);
  const done = await signerSign(sb.client, oTok, { signature: png(), method: "drawn", typed_name: "Owen Brunning", consent: true }, ctx);
  assert.equal(done.completed, true);

  const [env] = await envelopesFor(sb.client, p.id);
  assert.equal(env.status, "completed");
  assert.equal(env.history_intact, true);
  assert.ok(env.documents.every((d: any) => d.signed_path && d.signed_sha256));

  const hpSigned = await PDFDocument.load(sb.files.get(env.documents[0].signed_path)!);
  const pgSigned = await PDFDocument.load(sb.files.get(env.documents[1].signed_path)!);
  assert.ok(hpSigned.getPageCount() >= 9, "agreement plus audit report");
  assert.ok(pgSigned.getPageCount() >= 5, "guarantee plus audit report");
  assert.equal(hpSigned.getForm().getFields().length, 0, "fields are burnt in");
  if (process.env.ESIGN_TEST_OUT) {
    writeFileSync(`${process.env.ESIGN_TEST_OUT}/hp.pdf`, sb.files.get(env.documents[0].signed_path)!);
    writeFileSync(`${process.env.ESIGN_TEST_OUT}/pg.pdf`, sb.files.get(env.documents[1].signed_path)!);
  }

  // Everyone gets their own signed copies.
  const finals = sent.filter((m) => m.subject.startsWith("Signed"));
  const att = (to: string) => finals.find((m) => m.to === to)?.attachments?.map((a: any) => a.filename) || [];
  assert.deepEqual(att("john@acme.test"), ["Signed - HP Agreement - ACME HAULAGE LTD - HP300.pdf"]);
  assert.deepEqual(att("peter@witness.test"), ["Signed - Personal Guarantee - John Smith - ACME HAULAGE LTD - HP300.pdf"]);
  assert.equal(att("olb@ffg.finance").length, 2);
  assert.ok(sb.tables.ffg_proposal_events.some((e) => e.kind === "esign_completed"));

  // After completion the signer's link gives the signed copy.
  const copy = await signerDocument(sb.client, hirerTok, "hp", ctx);
  assert.match(copy.name, /^Signed - /);
});

test("a document changed after sending can't be signed", async () => {
  const { sb, p } = await setup();
  await createEnvelope(sb.client, p, { name: "Owen", email: "olb@ffg.finance" }, sendInput);
  const path = (p.extras.docs.sign_pack as any).hp.path;
  const bytes = sb.files.get(path)!;
  sb.files.set(path, new Uint8Array(Buffer.concat([Buffer.from(bytes), Buffer.from(" ")])));
  await assert.rejects(signerDocument(sb.client, linkFor("john@acme.test"), "hp", ctx), /changed since it was sent/);
});

test("cancelling stops the links working", async () => {
  const { sb, p } = await setup();
  const { envelope_id } = await createEnvelope(sb.client, p, { name: "Owen", email: "olb@ffg.finance" }, sendInput);
  const tok = linkFor("john@acme.test");
  await voidEnvelope(sb.client, p.id, envelope_id, "Owen", "Wrong figures");
  await assert.rejects(signerState(sb.client, tok, ctx), /isn't valid/);
  // and a new one can be sent
  await createEnvelope(sb.client, p, { name: "Owen", email: "olb@ffg.finance" }, sendInput);
});

test("five wrong dates of birth lock the guarantor out", async () => {
  const { sb, p } = await setup();
  await createEnvelope(sb.client, p, { name: "Owen", email: "olb@ffg.finance" }, sendInput);
  const tok = linkFor("john.home@personal.test");
  for (let i = 0; i < 5; i++) await assert.rejects(signerCheck(sb.client, tok, "2000-01-01", ctx));
  await assert.rejects(signerCheck(sb.client, tok, "1975-03-14", ctx), /Too many attempts/);
});
