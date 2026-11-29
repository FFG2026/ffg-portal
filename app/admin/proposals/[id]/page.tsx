"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import AdminShell, { adminHeaders } from "../../AdminShell";
import PageHero from "../../PageHero";
import { priceProposal } from "../../../../lib/proposals/calc";
import { PRODUCT_NAME } from "../../../../lib/proposals/labels";
import { evaluatePayout, type EvaluatedItem, type EvaluatedManual } from "../../../../lib/proposals/payout-gate";
import "../proposals.css";

type P = Record<string, any>;
type Check = { id: string; label: string; level: "ok" | "info" | "review" | "issue"; detail: string };
type Ev = { id: string; created_at: string; actor: string | null; kind: string; detail: any };

const gbp = (v: any) =>
  v === null || v === undefined || v === ""
    ? "–"
    : `£${Number(v).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const numOrNull = (v: string) => {
  const t = String(v ?? "").replace(/[£,\s]/g, "");
  return t === "" || isNaN(Number(t)) ? null : Number(t);
};

const EVENT_TEXT: Record<string, string> = {
  received: "Proposal received",
  edited: "Figures edited",
  underwriting_approve: "Approved at underwriting",
  underwriting_refer: "Referred",
  underwriting_decline: "Declined at underwriting",
  rate_agreed: "Rate agreed",
  acceptance_sent: "Acceptance sent",
  put_on_book: "Put on the book",
  payout_check_run: "Pre-payout check run",
  payout_check_manual: "Pre-payout tick-off",
  payout_check_accept: "Pre-payout item accepted",
  documents_raised: "Finance documents raised",
  declined: "Declined",
  reopened: "Reopened",
  note: "Note added",
  approval_emailed: "Approval emailed to the rep",
  approval_record_saved: "Approval record saved to the deal folder",
  resubmitted: "Resubmitted from DCF",
  esign_sent: "Sent for e-signature",
  esign_signed: "E-signed",
  esign_declined: "Declined to e-sign",
  esign_reminder: "E-signature reminder sent",
  esign_voided: "E-signature request cancelled",
  esign_completed: "E-signature completed – signed copies filed",
};

export default function ProposalPage() {
  return (
    <AdminShell>
      <ProposalInner />
    </AdminShell>
  );
}

function ProposalInner() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [p, setP] = useState<P | null>(null);
  const [events, setEvents] = useState<Ev[]>([]);
  const [error, setError] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState("");

  const load = useCallback(async () => {
    const res = await fetch(`/api/admin/proposals/${id}`, { headers: adminHeaders(), cache: "no-store" });
    const json = await res.json();
    if (!res.ok) {
      setError(json.error || "Could not load this proposal");
      return;
    }
    setP(json.proposal);
    setEvents(json.events || []);
  }, [id]);
  useEffect(() => {
    load();
  }, [load]);

  const act = async (action: string, extra: Record<string, unknown> = {}, success = "") => {
    setBusy(action);
    setError("");
    setOk("");
    try {
      const res = await fetch(`/api/admin/proposals/${id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...adminHeaders() },
        body: JSON.stringify({ action, ...extra }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "That didn't work");
      if (success) setOk(success);
      await load();
      return json;
    } catch (e: any) {
      setError(e.message);
      return null;
    } finally {
      setBusy("");
    }
  };

  if (!p) {
    return (
      <>
        <PageHero title="Proposal" subtitle="" />
        {error ? <div className="admin-error">{error}</div> : <p>Loading…</p>}
      </>
    );
  }

  const status: string = p.status;
  const editable = ["new", "underwriting", "approved"].includes(status);
  const steps: [string, boolean, boolean][] = [
    ["Received", true, false],
    ["Underwritten", ["approved", "accepted", "on_book"].includes(status), status === "new" || status === "underwriting"],
    ["Rate agreed", p.agreed_monthly !== null && ["approved", "accepted", "on_book"].includes(status), status === "approved" && p.agreed_monthly === null],
    ["Acceptance sent", ["accepted", "on_book"].includes(status), status === "approved" && p.agreed_monthly !== null],
    ["On the book", status === "on_book", status === "accepted"],
  ];

  return (
    <>
      <PageHero
        title={p.company_name || "Proposal"}
        subtitle={`${PRODUCT_NAME[p.product_type] || "Proposal"}${p.asset_description ? ` · ${p.asset_description}` : ""} · received ${new Date(p.created_at).toLocaleDateString("en-GB")}`}
        action={<Link className="admin-view-btn" href="/admin/proposals">← All proposals</Link>}
      />
      {error && <div className="admin-error">{error}</div>}
      {ok && <div className="admin-ok">{ok}</div>}

      <ol className="pp-steps">
        {status === "declined" ? (
          <li className="now" style={{ background: "#B4232C", borderColor: "#B4232C" }}>Declined</li>
        ) : (
          steps.map(([label, done, now]) => (
            <li key={label} className={done ? "done" : now ? "now" : ""}>{label}</li>
          ))
        )}
      </ol>

      <div className="pp-stack">
        <DetailsPanel p={p} editable={editable} busy={busy === "edit"} onSave={(fields) => act("edit", { fields }, "Saved – checks re-run.")} />
        <DealPackPanel id={id} p={p} />
        <ChecksPanel p={p} busy={busy === "run_checks"} onRerun={() => act("run_checks", {}, "Checks re-run.")} />
        {["new", "underwriting", "approved"].includes(status) && (
          <UnderwritePanel p={p} busy={busy === "underwrite"} onSave={async (decision, notes) => {
            const r = await act("underwrite", { decision, notes });
            if (!r) return;
            if (decision === "approve") {
              const done = [
                "Approved – now agree a rate.",
                r.emailed_to ? `Emailed ${r.emailed_to}.` : "",
                r.approval_record ? `Approval record saved to the deal folder (${r.approval_record.file_name}).` : "",
                ...(r.warnings || []),
              ].filter(Boolean);
              setOk(done.join(" "));
            } else {
              setOk(decision === "refer" ? "Marked as referred." : "Declined.");
            }
          }} />
        )}
        {["approved", "accepted"].includes(status) && p.uw_decision === "approve" && (
          <DocumentsPanel id={id} p={p} onDone={load} setError={setError} setOk={setOk} />
        )}
        {["approved", "accepted", "on_book"].includes(status) && (p.extras?.docs?.sign_pack || p.extras?.docs) && (
          <SigningPanel id={id} p={p} onChanged={load} />
        )}
        {status === "approved" && (
          <RatePanel p={p} busy={busy === "set_rate"} onSave={(v) => act("set_rate", v, "Rate saved.")} />
        )}
        {["accepted", "on_book"].includes(status) && <AgreedSummary p={p} />}
        {status === "approved" && p.agreed_monthly !== null && (
          <AcceptancePanel id={id} p={p} busy={busy === "send_acceptance"} onSend={(v) => act("send_acceptance", v, "Acceptance sent.")} setError={setError} />
        )}
        {["accepted", "on_book"].includes(status) && p.acceptance_sent_at && <SentAcceptance p={p} />}
        {(status === "accepted" || (status === "approved" && p.agreed_monthly !== null && p.agreed_term_months)) && (
          <PayoutPanel p={p} act={act} busy={busy} error={error} />
        )}
        {(status === "accepted" || (status === "approved" && p.agreed_monthly !== null && p.agreed_term_months)) && (
          <BookPanel p={p} busy={busy === "put_on_book"} onBook={async (v) => {
            const r = await act("put_on_book", v);
            if (r) setOk(`${r.agreement_number} is on the book with ${r.instalments} instalments.${r.mandate_source === "inherited" ? " It picked up this customer's existing direct debit mandate." : r.mandate_source === "none" ? " No direct debit mandate yet – add it on the deal sheet once it's set up." : ""}`);
          }} />
        )}
        {status === "on_book" && (
          <div className="page-panel">
            <h2>On the book</h2>
            <p className="admin-lead">
              This is agreement <strong>{p.agreement_number}</strong>, loaded {p.booked_at ? new Date(p.booked_at).toLocaleDateString("en-GB") : ""}.{" "}
              <Link href={`/admin/lookup?agreement=${encodeURIComponent(p.agreement_number)}`}>Open the deal sheet →</Link>
            </p>
          </div>
        )}
        {!["on_book", "declined"].includes(status) && (
          <DeclinePanel busy={busy === "decline"} onDecline={(reason) => act("decline", { reason }, "Declined.")} />
        )}
        {status === "declined" && (
          <div className="page-panel">
            <h2>Declined</h2>
            <p className="admin-lead">{p.decline_reason}</p>
            <div className="pp-btns"><button onClick={() => act("reopen", {}, "Reopened.")} disabled={!!busy}>Reopen</button></div>
          </div>
        )}

        <DeletePanel
          status={status}
          agreementNumber={p.agreement_number}
          busy={busy === "delete"}
          onDelete={async () => {
            const r = await act("delete", { confirm: true });
            if (r) router.push("/admin/proposals");
          }}
        />

        <div className="page-panel">
          <h2>History</h2>
          <ul className="pp-events">
            {events.map((e) => (
              <li key={e.id}>
                <span>
                  {EVENT_TEXT[e.kind] || e.kind}
                  {e.actor ? ` · ${e.actor}` : ""}
                  {e.detail?.notes ? ` – “${e.detail.notes}”` : ""}
                  {e.detail?.reason ? ` – “${e.detail.reason}”` : ""}
                  {e.detail?.note ? ` – “${e.detail.note}”` : ""}
                  {e.detail?.agreement_number ? ` – ${e.detail.agreement_number}` : ""}
                  {e.kind === "rate_agreed" && e.detail?.rate !== undefined ? ` – ${e.detail.rate}%, ${gbp(e.detail.monthly)}/month` : ""}
                  {e.detail?.snapshot && <Snapshot s={e.detail.snapshot} />}
                </span>
                <time>{new Date(e.created_at).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })}</time>
              </li>
            ))}
          </ul>
          <NoteBox busy={busy === "add_note"} onAdd={(note) => act("add_note", { note }, "Note added to the file.")} />
        </div>
      </div>
    </>
  );
}

function NoteBox({ busy, onAdd }: { busy: boolean; onAdd: (note: string) => Promise<unknown> }) {
  const [note, setNote] = useState("");
  return (
    <div style={{ marginTop: 14 }}>
      <label style={{ fontSize: 13, fontWeight: 600 }}>Add a note to the file</label>
      <textarea
        value={note}
        onChange={(e) => setNote(e.target.value)}
        rows={3}
        style={{ width: "100%", marginTop: 6 }}
        placeholder="e.g. Spoke to the director, agreed to supply the invoice by Friday. Notes can't be edited or removed."
      />
      <div className="pp-btns">
        <button
          className="primary"
          disabled={busy || !note.trim()}
          onClick={async () => {
            const r = await onAdd(note.trim());
            if (r) setNote("");
          }}
        >
          {busy ? "Saving…" : "Add note"}
        </button>
      </div>
    </div>
  );
}

/** What was on the file when the decision was made: figures, checks and documents, frozen at that moment. */
function Snapshot({ s }: { s: any }) {
  const f = s.figures || {};
  const money = (k: string) => (f[k] === undefined ? null : gbp(f[k]));
  const rows: [string, string | null][] = [
    ["Customer", f.company_name ? `${f.company_name}${f.company_number ? ` (${f.company_number})` : ""}` : null],
    ["Cash price", money("cash_price")],
    ["Deposit", money("agreed_deposit") || money("deposit")],
    ["Commission", money("agreed_commission") || money("commission")],
    ["Amount financed", money("agreed_financed") || money("financed")],
    ["Term", f.agreed_term_months || f.term_months ? `${f.agreed_term_months || f.term_months} months` : null],
    ["Rate", f.agreed_rate_pct !== undefined ? `${f.agreed_rate_pct}% (agreed)` : f.quoted_rate_pct !== undefined ? `${f.quoted_rate_pct}% (quoted)` : null],
    ["Monthly", money("agreed_monthly") || money("quoted_monthly")],
  ];
  return (
    <details style={{ marginTop: 4, fontSize: 13 }}>
      <summary style={{ cursor: "pointer", color: "var(--muted, #6b7280)" }}>What was on file at the time</summary>
      <dl className="pp-kv" style={{ marginTop: 6 }}>
        {rows.filter(([, v]) => v).map(([k, v]) => (
          <span key={k} style={{ display: "contents" }}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </span>
        ))}
      </dl>
      {Array.isArray(s.checks) && s.checks.length > 0 && (
        <>
          <strong>Checks{s.checks_run_at ? ` (run ${new Date(s.checks_run_at).toLocaleString("en-GB")})` : ""}</strong>
          <ul style={{ margin: "4px 0 6px", paddingLeft: 18 }}>
            {s.checks.map((c: any) => (
              <li key={c.id}>{c.label} [{c.level}]: {c.detail}</li>
            ))}
          </ul>
        </>
      )}
      {Array.isArray(s.documents) && s.documents.length > 0 && (
        <>
          <strong>Documents in the folder ({s.documents.length})</strong>
          <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>
            {s.documents.map((d: any, i: number) => (
              <li key={i}>{d.name}{d.modified ? ` · ${new Date(d.modified).toLocaleDateString("en-GB")}` : ""}</li>
            ))}
          </ul>
        </>
      )}
    </details>
  );
}

/* ---------- 1. the proposal as received ---------- */

function DetailsPanel({ p, editable, busy, onSave }: { p: P; editable: boolean; busy: boolean; onSave: (f: Record<string, unknown>) => void }) {
  const keys = ["company_name", "company_number", "customer_email", "rep_name", "rep_email", "asset_description", "supplier_name", "supplier_number", "cash_price", "deposit", "commission", "financed", "term_months", "quoted_rate_pct", "quoted_monthly"] as const;
  const moneyKeys = ["cash_price", "deposit", "commission", "financed", "quoted_monthly"];
  const shown = (k: string) => {
    if (p[k] === null || p[k] === undefined) return "";
    const n = Number(p[k]);
    return moneyKeys.includes(k) && Number.isFinite(n) ? n.toFixed(2) : String(p[k]);
  };
  const init = useMemo(() => Object.fromEntries(keys.map((k) => [k, shown(k)])) as Record<string, string>, [p]); // eslint-disable-line react-hooks/exhaustive-deps
  const [f, setF] = useState(init);
  useEffect(() => setF(init), [init]);
  const dirty = keys.some((k) => f[k] !== init[k]);
  const set = (k: string, v: string) => setF((x) => ({ ...x, [k]: v }));
  const field = (k: (typeof keys)[number], label: string, full = false) => (
    <div className={full ? "full" : ""}>
      <label>{label}</label>
      <input value={f[k]} disabled={!editable} onChange={(e) => set(k, e.target.value)} />
    </div>
  );
  return (
    <div className="page-panel">
      <div className="page-panel-head">
        <div>
          <h2>The proposal</h2>
          <div className="panel-sub">
            As read from the email{p.dcf_quote_id ? " · matched to the DCF calculator quote" : " · no matching DCF quote found, so the rep's email needs adding by hand"}
          </div>
        </div>
      </div>
      <div className="admin-form">
        {field("company_name", "Customer", true)}
        {field("company_number", "Company number")}
        {field("customer_email", "Customer email")}
        {field("rep_name", "Sent by (rep)")}
        {field("rep_email", "Rep email – acceptance goes here")}
        {field("asset_description", "Asset", true)}
        {field("supplier_name", "Supplier")}
        {field("supplier_number", "Supplier number")}
        {field("cash_price", "Cash price (£)")}
        {field("deposit", "Deposit (£)")}
        {field("commission", "Commission (£)")}
        {field("financed", "Amount financed (£)")}
        {field("term_months", "Term (months)")}
        {field("quoted_rate_pct", "Quoted rate (%)")}
        {field("quoted_monthly", "Quoted monthly (£)")}
      </div>
      {editable && (
        <div className="pp-btns">
          <button className="primary" disabled={!dirty || busy} onClick={() => onSave(f)}>
            {busy ? "Saving…" : "Save changes"}
          </button>
        </div>
      )}
    </div>
  );
}

/* ---------- 2. checks ---------- */

function ChecksPanel({ p, busy, onRerun }: { p: P; busy: boolean; onRerun: () => void }) {
  const checks: Check[] = p.checks || [];
  const order = { issue: 0, review: 1, info: 2, ok: 3 } as const;
  const sorted = [...checks].sort((a, b) => order[a.level] - order[b.level]);
  return (
    <div className="page-panel">
      <div className="page-panel-head">
        <div>
          <h2>Checks</h2>
          <div className="panel-sub">
            Red = doesn't add up · amber = worth a look · green = fine · grey = for information.
            {p.checks_at ? ` Run ${new Date(p.checks_at).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}.` : ""}
          </div>
        </div>
        <div className="pp-btns" style={{ marginTop: 0 }}>
          <button disabled={busy} onClick={onRerun}>{busy ? "Checking…" : "Re-run checks"}</button>
        </div>
      </div>
      {sorted.length === 0 ? (
        <p className="admin-lead">No checks have run yet.</p>
      ) : (
        <ul className="pp-checks">
          {sorted.map((c) => (
            <li key={c.id}>
              <span className={`pp-dot ${c.level}`} />
              <span className="lbl">{c.label}</span>
              <span className="txt">{c.detail}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/* ---------- 3. underwriting ---------- */

function UnderwritePanel({ p, busy, onSave }: { p: P; busy: boolean; onSave: (d: string, n: string) => void }) {
  const [notes, setNotes] = useState(p.uw_notes || "");
  return (
    <div className="page-panel">
      <h2>Underwriting</h2>
      <div className="panel-sub">
        {p.uw_decision ? `Last recorded: ${p.uw_decision}${p.uw_by ? ` by ${p.uw_by}` : ""}.` : "Record your decision and why."}
      </div>
      <textarea className="pp-textarea" rows={4} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Notes – what you looked at and why you've decided this" />
      <div className="pp-btns">
        <button className={`primary ${p.uw_decision === "approve" ? "on" : ""}`} disabled={busy} onClick={() => onSave("approve", notes)}>Approve</button>
        <button disabled={busy} onClick={() => onSave("refer", notes)}>Refer / hold</button>
        <button className="danger" disabled={busy || !notes.trim()} onClick={() => onSave("decline", notes)} title={!notes.trim() ? "Add a note first" : ""}>Decline</button>
      </div>
    </div>
  );
}

/* ---------- 3b. finance documents ---------- */

type Director = { name: string; birth: string; address: string; dob: string; include: boolean };

/** A registration date more than a year ago means the vehicle is used, whatever the proposal said. */
function usedFromRegDate(value: string | null): string {
  const m = String(value || "").match(/(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})/);
  if (!m) return "";
  const year = Number(m[3].length === 2 ? `20${m[3]}` : m[3]);
  const d = new Date(year, Number(m[2]) - 1, Number(m[1]));
  return Number.isNaN(d.getTime()) ? "" : Date.now() - d.getTime() > 365 * 86400000 ? "Used" : "";
}

function DocumentsPanel({ id, p, onDone, setError, setOk }: { id: string; p: P; onDone: () => void; setError: (m: string) => void; setOk: (m: string) => void }) {
  const [pre, setPre] = useState<any>(null);
  const [busy, setBusy] = useState("");
  const [hirer, setHirer] = useState({ contact_name: "", email: "", phone: "", address_line1: "", address_line2: "", postcode: "" });
  const [dirs, setDirs] = useState<Director[]>([]);
  const [goods, setGoods] = useState({ description: "", chassis: "", reg: "", reg_date: "", condition: "", goods_location1: "", goods_location_postcode: "", supplier_address1: "", supplier_address2: "", supplier_postcode: "" });
  const [ins, setIns] = useState({ insurer_name: "", insurer_address1: "", insurer_address2: "", insurer_address3: "", insurer_postcode: "", insurer_policy: "", insurer_expiry: "" });
  const [invoiceNote, setInvoiceNote] = useState<{ file: string | null; warnings: string[] } | null>(null);
  const [invoiceError, setInvoiceError] = useState("");
  const [docFee, setDocFee] = useState("");
  const [optionFee, setOptionFee] = useState("");
  const [done, setDone] = useState<any>(null);
  const [raiseError, setRaiseError] = useState("");
  const docs = p.extras?.docs;

  const call = async (action: string, extra: Record<string, unknown> = {}) => {
    const res = await fetch(`/api/admin/proposals/${id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...adminHeaders() },
      body: JSON.stringify({ action, ...extra }),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error || "That didn't work");
    return json;
  };

  const prepare = async () => {
    setBusy("prefill");
    setError("");
    try {
      const { prefill } = await call("documents_prefill");
      setPre(prefill);
      setHirer(prefill.hirer);
      setDirs(prefill.directors.map((d: any) => ({ ...d, dob: "", include: true })));
      setGoods((g) => ({ ...g, description: g.description || p.asset_description || "", condition: p.asset_condition || "" }));
      setDocFee(String(prefill.documentation_fee ?? ""));
      setOptionFee(String(prefill.option_fee ?? ""));
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy("");
    }
  };

  const readInvoice = async () => {
    setBusy("invoice");
    setError("");
    setInvoiceError("");
    setInvoiceNote(null);
    try {
      const { invoice } = await call("read_invoice");
      const f = invoice.facts;
      setGoods((g) => ({
        description: f.description || g.description,
        chassis: f.chassis || g.chassis,
        reg: f.reg || g.reg,
        reg_date: f.reg_date || g.reg_date,
        condition: f.condition || usedFromRegDate(f.reg_date) || g.condition,
        goods_location1: f.goods_location1 || g.goods_location1,
        goods_location_postcode: f.goods_location_postcode || g.goods_location_postcode,
        supplier_address1: f.supplier_address1 || g.supplier_address1,
        supplier_address2: f.supplier_address2 || g.supplier_address2,
        supplier_postcode: f.supplier_postcode || g.supplier_postcode,
      }));
      setInvoiceNote({ file: f.file || invoice.files_read[0] || null, warnings: invoice.warnings });
    } catch (e: any) {
      setInvoiceError(e.message);
    } finally {
      setBusy("");
    }
  };

  const raise = async () => {
    setBusy("raise");
    setError("");
    setRaiseError("");
    try {
      const guarantors = dirs.filter((d) => d.include && d.name.trim()).map((d) => ({ name: d.name, dob: d.dob, address: d.address }));
      const { documents } = await call("raise_documents", {
        input: { ...hirer, ...goods, ...ins, signatory_name: guarantors[0]?.name || hirer.contact_name, documentation_fee: numOrNull(docFee), option_fee: numOrNull(optionFee), guarantors },
      });
      setDone(documents);
      setOk(`${documents.agreement_number}: ${documents.files.length} document${documents.files.length === 1 ? "" : "s"} saved to Drive.`);
      onDone();
    } catch (e: any) {
      setRaiseError(e.message || "Could not raise the documents.");
    } finally {
      setBusy("");
    }
  };

  const setDir = (i: number, patch: Partial<Director>) => setDirs((x) => x.map((d, j) => (j === i ? { ...d, ...patch } : d)));
  const agreed = p.agreed_monthly !== null && p.agreed_monthly !== undefined;

  return (
    <div className="page-panel">
      <h2>Finance documents</h2>
      <div className="panel-sub">
        Saves an approval record, the hire purchase agreement and a personal guarantee for each director into a new folder in the Future FG Drive folder.
        {!agreed ? " The rate isn't agreed yet, so the documents would carry the quoted figures – agree the rate first if it has changed." : ""}
      </div>
      {docs?.folder_link && (
        <p className="admin-lead">
          Raised {docs.raised_at ? new Date(docs.raised_at).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : ""} as <strong>{p.extras?.reserved_agreement_number}</strong>.{" "}
          <a href={docs.folder_link} target="_blank" rel="noreferrer">Open the folder in Drive →</a>
        </p>
      )}
      {!pre ? (
        <div className="pp-btns">
          <button className="primary" disabled={!!busy} onClick={prepare}>{busy === "prefill" ? "Looking up Companies House…" : docs ? "Raise again (new versions)" : "Prepare the documents"}</button>
        </div>
      ) : (
        <>
          <p className="admin-lead">
            Number <strong>{pre.agreement_number}</strong>{pre.reserved ? " (already reserved for this deal)" : " (will be reserved for this deal)"} · folder <strong>{pre.agreement_number} - {pre.company?.name || p.company_name}</strong>
          </p>
          {!pre.hp_supported && <p className="admin-field-hint">There's no template for this product yet, so only the approval record and guarantees will be raised.</p>}
          <h3 style={{ margin: "14px 0 6px", fontSize: 14 }}>Hirer</h3>
          <div className="admin-form">
            <div><label>Main contact</label><input value={hirer.contact_name} onChange={(e) => setHirer({ ...hirer, contact_name: e.target.value })} /></div>
            <div><label>Hirer's email</label><input value={hirer.email} onChange={(e) => setHirer({ ...hirer, email: e.target.value })} /></div>
            <div><label>Telephone</label><input value={hirer.phone} onChange={(e) => setHirer({ ...hirer, phone: e.target.value })} /></div>
            <div><label>Address line 1</label><input value={hirer.address_line1} onChange={(e) => setHirer({ ...hirer, address_line1: e.target.value })} /></div>
            <div><label>Address line 2</label><input value={hirer.address_line2} onChange={(e) => setHirer({ ...hirer, address_line2: e.target.value })} /></div>
            <div><label>Postcode</label><input value={hirer.postcode} onChange={(e) => setHirer({ ...hirer, postcode: e.target.value })} /></div>
            <div><label>Documentation fee (£)</label><input value={docFee} onChange={(e) => setDocFee(e.target.value)} inputMode="decimal" /></div>
            <div><label>Option to purchase fee (£)</label><input value={optionFee} onChange={(e) => setOptionFee(e.target.value)} inputMode="decimal" /></div>
          </div>
          <h3 style={{ margin: "14px 0 6px", fontSize: 14 }}>Goods</h3>
          <p className="admin-field-hint">The documents aren't raised until the chassis, registration and registration date are in.</p>
          <div className="pp-btns" style={{ marginTop: 6 }}>
            <button disabled={!!busy} onClick={readInvoice}>{busy === "invoice" ? "Reading the invoice…" : "Read these from the supplier invoice"}</button>
          </div>
          {invoiceError && <p className="admin-field-hint" style={{ color: "#B4232C" }}>Couldn't read the invoice: {invoiceError}</p>}
          {invoiceNote && (
            <p className="admin-field-hint">
              Filled from {invoiceNote.file || "the invoice"} – check each box against it.
              {invoiceNote.warnings.map((w) => <span key={w} style={{ display: "block", color: "#B4232C" }}>{w}</span>)}
            </p>
          )}
          <div className="admin-form">
            <div className="full"><label>Description of goods</label><input value={goods.description} onChange={(e) => setGoods({ ...goods, description: e.target.value })} placeholder="e.g. Ford Transit Custom 280 L1 H1 Limited" /></div>
            <div><label>Chassis / serial no.</label><input value={goods.chassis} onChange={(e) => setGoods({ ...goods, chassis: e.target.value })} /></div>
            <div><label>Registration (N/A if none)</label><input value={goods.reg} onChange={(e) => setGoods({ ...goods, reg: e.target.value })} /></div>
            <div><label>Date of reg / year of manufacture</label><input value={goods.reg_date} onChange={(e) => setGoods({ ...goods, reg_date: e.target.value })} placeholder="dd/mm/yy or year" /></div>
            <div><label>New / used</label><select value={goods.condition} onChange={(e) => setGoods({ ...goods, condition: e.target.value })}><option value="">Choose…</option><option value="New">New</option><option value="Used">Used</option></select></div>
            <div><label>Goods location (if not the hirer's address)</label><input value={goods.goods_location1} onChange={(e) => setGoods({ ...goods, goods_location1: e.target.value })} /></div>
            <div><label>Goods location postcode</label><input value={goods.goods_location_postcode} onChange={(e) => setGoods({ ...goods, goods_location_postcode: e.target.value })} /></div>
            <div><label>Supplier address</label><input value={goods.supplier_address1} onChange={(e) => setGoods({ ...goods, supplier_address1: e.target.value })} /></div>
            <div><label>Supplier address line 2</label><input value={goods.supplier_address2} onChange={(e) => setGoods({ ...goods, supplier_address2: e.target.value })} /></div>
            <div><label>Supplier postcode</label><input value={goods.supplier_postcode} onChange={(e) => setGoods({ ...goods, supplier_postcode: e.target.value })} /></div>
          </div>
          <h3 style={{ margin: "14px 0 6px", fontSize: 14 }}>Insurance (optional)</h3>
          <div className="admin-form">
            <div><label>Insurer</label><input value={ins.insurer_name} onChange={(e) => setIns({ ...ins, insurer_name: e.target.value })} /></div>
            <div><label>Policy number</label><input value={ins.insurer_policy} onChange={(e) => setIns({ ...ins, insurer_policy: e.target.value })} /></div>
            <div><label>Insurer address</label><input value={ins.insurer_address1} onChange={(e) => setIns({ ...ins, insurer_address1: e.target.value })} /></div>
            <div><label>Insurer address line 2</label><input value={ins.insurer_address2} onChange={(e) => setIns({ ...ins, insurer_address2: e.target.value })} /></div>
            <div><label>Insurer postcode</label><input value={ins.insurer_postcode} onChange={(e) => setIns({ ...ins, insurer_postcode: e.target.value })} /></div>
            <div><label>Policy expiry (dd/mm/yyyy)</label><input value={ins.insurer_expiry} onChange={(e) => setIns({ ...ins, insurer_expiry: e.target.value })} placeholder="dd/mm/yyyy" /></div>
          </div>
          <h3 style={{ margin: "14px 0 6px", fontSize: 14 }}>Personal guarantees</h3>
          <p className="admin-field-hint">Directors from Companies House. It only gives birth month and year, so add the full date of birth and home address for each guarantor.</p>
          {!dirs.length && <p className="admin-field-hint">No directors came back from Companies House – add one below.</p>}
          {dirs.map((d, i) => (
            <div key={i} className="admin-form" style={{ marginTop: 8, paddingTop: 8, borderTop: "1px solid var(--rule)" }}>
              <div className="full"><label><input type="checkbox" checked={d.include} onChange={(e) => setDir(i, { include: e.target.checked })} /> Guarantee for {d.name || "this person"}{d.birth ? ` (born ${d.birth})` : ""}</label></div>
              <div><label>Full name</label><input value={d.name} onChange={(e) => setDir(i, { name: e.target.value })} /></div>
              <div><label>Date of birth</label><input type="date" value={d.dob} onChange={(e) => setDir(i, { dob: e.target.value })} /></div>
              <div className="full"><label>Home address</label><input value={d.address} onChange={(e) => setDir(i, { address: e.target.value })} /></div>
            </div>
          ))}
          <div className="pp-btns">
            <button onClick={() => setDirs([...dirs, { name: "", birth: "", address: "", dob: "", include: true }])}>Add a guarantor</button>
            <button className="primary" disabled={!!busy} onClick={raise}>{busy === "raise" ? "Saving to Drive…" : "Raise the documents"}</button>
          </div>
          {raiseError && <div className="admin-error" role="alert" style={{ marginTop: 10 }}>{raiseError}</div>}
        </>
      )}
      {done && (
        <div style={{ marginTop: 12 }}>
          <p className="admin-lead"><a href={done.folder_link} target="_blank" rel="noreferrer">Open {done.folder_name} in Drive →</a></p>
          <ul className="pp-events">{done.files.map((f: any) => <li key={f.link}><span><a href={f.link} target="_blank" rel="noreferrer">{f.name}</a></span></li>)}</ul>
          {done.skipped.map((m: string) => <p key={m} className="admin-field-hint">{m}</p>)}
        </div>
      )}
    </div>
  );
}

/* ---------- e-signature ---------- */

type Recip = { id: string; role: string; name: string; email: string; status: string; sent_at: string | null; viewed_at: string | null; signed_at: string | null; declined_at: string | null; decline_reason: string | null; witness_for: string | null; reminders: number; signed_ip: string | null; identity_checked_at: string | null; check_attempts: number };
type Envelope = { id: string; created_at: string; status: string; created_by: string; agreement_number: string; documents: Array<{ key: string; title: string; file_name: string; signed_path?: string; drive_link?: string | null; sealed?: boolean }>; recipients: Recip[]; history_intact: boolean; completed_at: string | null; decline_reason: string | null; void_reason: string | null; expires_at: string };

const ROLE_NAME: Record<string, string> = { hirer: "Hirer", co_hirer: "Second signatory", guarantor: "Guarantor", witness: "Witness", owner: "Future FG" };
const SIGN_STATUS: Record<string, [string, string]> = {
  waiting: ["Not sent yet", "#7A8899"],
  sent: ["Emailed", "#0A6FCB"],
  viewed: ["Opened", "#C4933B"],
  signed: ["Signed", "#1F9254"],
  declined: ["Declined", "#B4232C"],
};
const ENV_STATUS: Record<string, [string, string]> = {
  sent: ["Out for signature", "#0A6FCB"],
  completed: ["Completed", "#1F9254"],
  declined: ["Declined", "#B4232C"],
  voided: ["Cancelled", "#7A8899"],
};
const when = (v: string | null) => (v ? new Date(v).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "");
const pill = (label: string, color: string) => (
  <span style={{ display: "inline-block", fontSize: 11.5, fontWeight: 600, color, border: `1px solid ${color}`, borderRadius: 20, padding: "2px 9px", whiteSpace: "nowrap" }}>{label}</span>
);

function SigningPanel({ id, p, onChanged }: { id: string; p: P; onChanged: () => void }) {
  const pack = p.extras?.docs?.sign_pack as
    | { version: number; hp: { file_name: string; signatory_name: string; signatory_position: string; email: string; phone: string } | null; guarantees: Array<{ file_name: string; name: string; dob: string; address: string }> }
    | null
    | undefined;
  const [envs, setEnvs] = useState<Envelope[] | null>(null);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [composing, setComposing] = useState(false);
  const [hirer, setHirer] = useState({ name: "", email: "", phone: "", position: "Director" });
  const [co, setCo] = useState({ on: false, name: "", email: "", phone: "", position: "Director" });
  const [gs, setGs] = useState<Array<{ include: boolean; email: string }>>([]);
  const [owner, setOwner] = useState({ name: "", email: "", position: "Managing Director" });
  const [message, setMessage] = useState("");

  const call = useCallback(async (action: string, extra: Record<string, unknown> = {}) => {
    const res = await fetch(`/api/admin/proposals/${id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...adminHeaders() },
      body: JSON.stringify({ action, ...extra }),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error || "That didn't work");
    return json;
  }, [id]);

  const refresh = useCallback(async () => {
    try {
      const { envelopes } = await call("esign_list");
      setEnvs(envelopes);
    } catch (e: any) {
      setErr(e.message);
      setEnvs([]);
    }
  }, [call]);
  useEffect(() => {
    refresh();
  }, [refresh]);

  const startCompose = async () => {
    setComposing(true);
    setHirer({ name: pack?.hp?.signatory_name || "", email: pack?.hp?.email || p.customer_email || "", phone: pack?.hp?.phone || "", position: pack?.hp?.signatory_position || "Director" });
    setGs((pack?.guarantees || []).map(() => ({ include: true, email: "" })));
    try {
      const res = await fetch("/api/admin/me", { headers: adminHeaders(), cache: "no-store" });
      const me = await res.json();
      setOwner((o) => ({ ...o, name: o.name || me.name || "", email: o.email || me.email || "" }));
    } catch {
      /* fill by hand */
    }
  };

  const run = async (key: string, fn: () => Promise<unknown>, done: string) => {
    setBusy(key);
    setErr("");
    setMsg("");
    try {
      await fn();
      setMsg(done);
      await refresh();
      onChanged();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy("");
    }
  };

  const send = () =>
    run(
      "send",
      async () => {
        const out = await call("esign_send", {
          input: {
            hirer,
            co_hirer: co.on ? co : null,
            guarantors: gs.map((g, index) => ({ index, ...g })).filter((g) => g.include).map(({ index, email }) => ({ index, email })),
            owner,
            message,
          },
        });
        setComposing(false);
        if (out.failures?.length) throw new Error(`Created, but some emails failed: ${out.failures.join(" ")} Use Resend once fixed.`);
      },
      "Sent. Each signer has their own link by email; you'll be emailed to countersign once everyone else has signed."
    );

  const open = (envelopeId: string, key: string) =>
    run(`link-${envelopeId}-${key}`, async () => {
      const { url } = await call("esign_link", { envelope_id: envelopeId, key });
      window.open(url, "_blank", "noopener");
    }, "");

  const active = envs?.find((e) => e.status === "sent");
  const latestDone = envs?.find((e) => e.status === "completed");

  return (
    <div className="page-panel">
      <h2>E-signature</h2>
      <div className="panel-sub">
        Sends the raised agreement and guarantees to sign online. Guarantors name a witness who signs after them; Future FG countersigns last. Signed copies, each with a Final Audit Report, go into the deal's Drive folder and to every signer.
      </div>
      {err && <div className="admin-error" role="alert">{err}</div>}
      {msg && <div className="admin-ok">{msg}</div>}
      {envs === null && <p>Loading…</p>}

      {envs?.map((e) => {
        const [label, color] = ENV_STATUS[e.status] || [e.status, "#7A8899"];
        const ownerSignedStuck = e.status === "sent" && e.recipients.some((r) => r.role === "owner" && r.status === "signed");
        return (
          <div key={e.id} style={{ border: "1px solid var(--rule)", borderRadius: 10, padding: 14, marginTop: 12 }}>
            <div style={{ display: "flex", justifyContent: "space-between", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
              <div>
                {pill(label, color)}{" "}
                <span style={{ fontSize: 13, color: "var(--slate)" }}>
                  sent {when(e.created_at)} by {e.created_by}
                  {e.completed_at ? ` · completed ${when(e.completed_at)}` : ""}
                  {e.status === "sent" ? ` · link expires ${when(e.expires_at)}` : ""}
                </span>
              </div>
              <span style={{ fontSize: 12, color: e.history_intact ? "#1F9254" : "#B4232C" }}>{e.history_intact ? "✓ History verified" : "⚠ History doesn't verify"}</span>
            </div>
            {e.decline_reason && <p className="admin-field-hint" style={{ color: "#B4232C" }}>Declined – {e.decline_reason}</p>}
            {e.void_reason && <p className="admin-field-hint">Cancelled – {e.void_reason}</p>}
            <table style={{ width: "100%", fontSize: 13, borderCollapse: "collapse", marginTop: 10 }}>
              <tbody>
                {e.recipients.map((r) => {
                  const [sl, sc] = SIGN_STATUS[r.status] || [r.status, "#7A8899"];
                  const forName = r.witness_for ? e.recipients.find((x) => x.id === r.witness_for)?.name : null;
                  return (
                    <tr key={r.id} style={{ borderTop: "1px solid var(--rule)" }}>
                      <td style={{ padding: "8px 6px 8px 0", verticalAlign: "top" }}>
                        <strong>{r.name}</strong>
                        <div style={{ color: "var(--slate)" }}>{ROLE_NAME[r.role] || r.role}{forName ? ` for ${forName}` : ""} · {r.email}</div>
                        {r.check_attempts >= 5 && !r.identity_checked_at && <div style={{ color: "#B4232C" }}>Locked after 5 wrong dates of birth – Resend unlocks it.</div>}
                      </td>
                      <td style={{ padding: "8px 6px", verticalAlign: "top", whiteSpace: "nowrap" }}>
                        {pill(sl, sc)}
                        <div style={{ color: "var(--slate)", fontSize: 12, marginTop: 3 }}>
                          {r.signed_at ? when(r.signed_at) : r.viewed_at ? `opened ${when(r.viewed_at)}` : r.sent_at ? `emailed ${when(r.sent_at)}` : ""}
                          {r.reminders ? ` · ${r.reminders} reminder${r.reminders === 1 ? "" : "s"}` : ""}
                        </div>
                      </td>
                      <td style={{ padding: "8px 0", verticalAlign: "top", textAlign: "right" }}>
                        {e.status === "sent" && ["sent", "viewed"].includes(r.status) && (
                          <button disabled={!!busy} onClick={() => run(`resend-${r.id}`, () => call("esign_resend", { envelope_id: e.id, recipient_id: r.id }), `New link emailed to ${r.name}.`)}>
                            {busy === `resend-${r.id}` ? "Sending…" : "Resend"}
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <ul className="pp-events" style={{ marginTop: 8 }}>
              {e.documents.map((d) => (
                <li key={d.key}>
                  <span>{d.signed_path ? "✓ " : ""}{d.title}{d.sealed ? " · sealed" : ""}</span>
                  <span style={{ display: "flex", gap: 10 }}>
                    {d.drive_link && <a href={d.drive_link} target="_blank" rel="noreferrer">Drive ↗</a>}
                    <a href="#" onClick={(ev) => { ev.preventDefault(); open(e.id, d.key); }}>{d.signed_path ? "Signed copy" : "Original"}</a>
                  </span>
                </li>
              ))}
            </ul>
            {e.status === "sent" && (
              <div className="pp-btns">
                {ownerSignedStuck && (
                  <button className="primary" disabled={!!busy} onClick={() => run("finalise", () => call("esign_finalise", { envelope_id: e.id }), "Completed.")}>
                    {busy === "finalise" ? "Completing…" : "Finish completing"}
                  </button>
                )}
                <button
                  disabled={!!busy}
                  onClick={() => {
                    const reason = window.prompt("Why are you cancelling this signature request?");
                    if (reason !== null) run("void", () => call("esign_void", { envelope_id: e.id, reason }), "Cancelled. The links no longer work.");
                  }}
                >
                  Cancel request
                </button>
              </div>
            )}
          </div>
        );
      })}

      {envs && !active && (
        !pack ? (
          <p className="admin-field-hint" style={{ marginTop: 10 }}>Raise the documents (again) above to make them ready to send for signature.</p>
        ) : !composing ? (
          <div className="pp-btns">
            <button className={latestDone ? "" : "primary"} onClick={startCompose}>{latestDone ? "Send again for signature" : "Send for signature"}</button>
          </div>
        ) : (
          <div style={{ marginTop: 12 }}>
            {pack.hp && (
              <>
                <h3 style={{ margin: "6px 0", fontSize: 14 }}>Hirer – signs {pack.hp.file_name}</h3>
                <div className="admin-form">
                  <div><label>Signatory name</label><input value={hirer.name} onChange={(e) => setHirer({ ...hirer, name: e.target.value })} /></div>
                  <div><label>Email</label><input type="email" value={hirer.email} onChange={(e) => setHirer({ ...hirer, email: e.target.value })} /></div>
                  <div><label>Position</label><input value={hirer.position} onChange={(e) => setHirer({ ...hirer, position: e.target.value })} /></div>
                  <div><label>Mobile</label><input value={hirer.phone} onChange={(e) => setHirer({ ...hirer, phone: e.target.value })} /></div>
                </div>
                <label style={{ display: "block", margin: "8px 0", fontSize: 13 }}>
                  <input type="checkbox" checked={co.on} onChange={(e) => setCo({ ...co, on: e.target.checked })} /> A second director also signs the agreement
                </label>
                {co.on && (
                  <div className="admin-form">
                    <div><label>Second signatory name</label><input value={co.name} onChange={(e) => setCo({ ...co, name: e.target.value })} /></div>
                    <div><label>Email</label><input type="email" value={co.email} onChange={(e) => setCo({ ...co, email: e.target.value })} /></div>
                    <div><label>Position</label><input value={co.position} onChange={(e) => setCo({ ...co, position: e.target.value })} /></div>
                    <div><label>Mobile</label><input value={co.phone} onChange={(e) => setCo({ ...co, phone: e.target.value })} /></div>
                  </div>
                )}
              </>
            )}
            {!!pack.guarantees.length && (
              <>
                <h3 style={{ margin: "14px 0 6px", fontSize: 14 }}>Guarantors</h3>
                <p className="admin-field-hint">Each guarantor confirms their date of birth before signing, then names a witness, who gets their own email. Use a personal email for each guarantor.</p>
                {pack.guarantees.map((g, i) => (
                  <div key={i} className="admin-form" style={{ marginTop: 6 }}>
                    <div className="full"><label><input type="checkbox" checked={gs[i]?.include ?? true} onChange={(e) => setGs((x) => x.map((y, j) => (j === i ? { ...y, include: e.target.checked } : y)))} /> {g.name}{g.dob ? "" : " – no date of birth on file, so no identity check"}</label></div>
                    <div className="full"><label>{g.name}'s email</label><input type="email" value={gs[i]?.email || ""} onChange={(e) => setGs((x) => x.map((y, j) => (j === i ? { ...y, email: e.target.value } : y)))} /></div>
                  </div>
                ))}
              </>
            )}
            <h3 style={{ margin: "14px 0 6px", fontSize: 14 }}>Countersigns for Future FG</h3>
            <div className="admin-form">
              <div><label>Name</label><input value={owner.name} onChange={(e) => setOwner({ ...owner, name: e.target.value })} /></div>
              <div><label>Email</label><input type="email" value={owner.email} onChange={(e) => setOwner({ ...owner, email: e.target.value })} /></div>
              <div><label>Position</label><input value={owner.position} onChange={(e) => setOwner({ ...owner, position: e.target.value })} /></div>
            </div>
            <div className="admin-form">
              <div className="full"><label>Note in the email to the hirer and guarantors (optional)</label><textarea rows={2} value={message} onChange={(e) => setMessage(e.target.value)} /></div>
            </div>
            <div className="pp-btns">
              <button onClick={() => setComposing(false)} disabled={!!busy}>Back</button>
              <button className="primary" onClick={send} disabled={!!busy}>{busy === "send" ? "Sending…" : "Send for signature"}</button>
            </div>
          </div>
        )
      )}
    </div>
  );
}

/* ---------- 4. the rate ---------- */

function RatePanel({ p, busy, onSave }: { p: P; busy: boolean; onSave: (v: Record<string, unknown>) => void }) {
  const [rate, setRate] = useState(String(p.agreed_rate_pct ?? p.quoted_rate_pct ?? ""));
  const [term, setTerm] = useState(String(p.agreed_term_months ?? p.term_months ?? ""));
  const [deposit, setDeposit] = useState(String(p.agreed_deposit ?? p.deposit ?? 0));
  const [commission, setCommission] = useState<string | null>(p.agreed_commission !== null ? String(p.agreed_commission) : null);
  // A charged monthly figure that is not simply the rate's own payment (usually the quoted one). Blank = calculate from the rate.
  const [monthlyFixed, setMonthlyFixed] = useState<string>(() => {
    if (p.agreed_monthly === null || p.agreed_rate_pct === null || p.agreed_term_months === null || p.cash_price === null) return "";
    const calc = priceProposal({
      cashPrice: Number(p.cash_price),
      deposit: Number(p.agreed_deposit ?? 0),
      commissionPct: null,
      commission: p.agreed_commission === null ? 0 : Number(p.agreed_commission),
      ratePct: Number(p.agreed_rate_pct),
      termMonths: Number(p.agreed_term_months),
    });
    return Math.abs(calc.monthly - Number(p.agreed_monthly)) > 0.01 ? String(p.agreed_monthly) : "";
  });

  const priced = useMemo(() => {
    const r = numOrNull(rate), t = numOrNull(term), d = numOrNull(deposit) ?? 0;
    if (r === null || !t || p.cash_price === null) return null;
    return priceProposal({
      cashPrice: Number(p.cash_price),
      deposit: d,
      commissionPct: p.commission_pct === null ? null : Number(p.commission_pct),
      commission: commission !== null ? numOrNull(commission) : p.commission_pct !== null ? null : p.commission === null ? null : Number(p.commission),
      ratePct: r,
      termMonths: t,
      monthlyOverride: numOrNull(monthlyFixed),
    });
  }, [rate, term, deposit, commission, monthlyFixed, p]);

  const q = p.quoted_monthly === null ? null : Number(p.quoted_monthly);
  return (
    <div className="page-panel">
      <h2>Agree a rate</h2>
      <div className="panel-sub">Quoted at {p.quoted_rate_pct}% over {p.term_months} months. Change anything and the payment recalculates.</div>
      <div className="admin-form">
        <div><label>Rate (%)</label><input value={rate} onChange={(e) => setRate(e.target.value)} inputMode="decimal" /></div>
        <div><label>Term (months)</label><input value={term} onChange={(e) => setTerm(e.target.value)} inputMode="numeric" /></div>
        <div><label>Deposit (£)</label><input value={deposit} onChange={(e) => setDeposit(e.target.value)} inputMode="decimal" /></div>
        <div>
          <label>Commission (£)</label>
          <input value={commission ?? (priced ? String(priced.commission) : "")} onChange={(e) => setCommission(e.target.value)} inputMode="decimal" />
          <p className="admin-field-hint">{p.commission_pct !== null ? `Quoted at ${p.commission_pct}% of net lend.` : ""}</p>
        </div>
        <div>
          <label>Monthly payment charged (£)</label>
          <input value={monthlyFixed} placeholder="Calculated from the rate" onChange={(e) => setMonthlyFixed(e.target.value)} inputMode="decimal" />
          <p className="admin-field-hint">
            Leave blank to calculate from the rate. Type the figure you are charging and the total repayable follows it.
            {q !== null && String(q) !== monthlyFixed ? <> <a href="#" onClick={(e) => { e.preventDefault(); setMonthlyFixed(String(q)); }}>Use the quoted {gbp(q)}</a>.</> : null}
          </p>
        </div>
      </div>
      {priced && (
        <dl className="pp-kv" style={{ marginTop: 12 }}>
          <dt>Net lend (cash price − deposit)</dt><dd>{gbp(priced.netLend)}</dd>
          <dt>Commission</dt><dd>{gbp(priced.commission)}</dd>
          <dt>Amount financed</dt><dd>{gbp(priced.financed)}</dd>
          <dt className="hl">Monthly payment</dt>
          <dd className="hl">{gbp(priced.monthly)}{q !== null && Math.abs(priced.monthly - q) > 0.01 ? <span className="pp-diff"> (quoted {gbp(q)})</span> : ""}</dd>
          <dt>Total repayable</dt><dd>{gbp(priced.totalRepayable)}{numOrNull(monthlyFixed) ? <span className="pp-diff"> ({gbp(priced.monthly)} × {term})</span> : ""}</dd>
          <dt>Profit (repayable − net lend − commission)</dt><dd>{gbp(priced.profit)}</dd>
        </dl>
      )}
      <div className="pp-btns">
        <button className="primary" disabled={busy || !priced} onClick={() => onSave({ rate_pct: rate, term_months: term, deposit, commission, monthly: monthlyFixed })}>
          {busy ? "Saving…" : p.agreed_monthly !== null ? "Update agreed rate" : "Agree this rate"}
        </button>
      </div>
    </div>
  );
}

function AgreedSummary({ p }: { p: P }) {
  return (
    <div className="page-panel">
      <h2>Agreed terms</h2>
      <dl className="pp-kv">
        <dt>Rate</dt><dd>{p.agreed_rate_pct}%</dd>
        <dt>Term</dt><dd>{p.agreed_term_months} months</dd>
        <dt>Deposit</dt><dd>{gbp(p.agreed_deposit)}</dd>
        <dt>Amount financed</dt><dd>{gbp(p.agreed_financed)}</dd>
        <dt className="hl">Monthly payment</dt><dd className="hl">{gbp(p.agreed_monthly)}</dd>
        <dt>Total repayable</dt><dd>{gbp(p.agreed_total_repayable)}</dd>
      </dl>
    </div>
  );
}

/* ---------- 5. acceptance ---------- */

function AcceptancePanel({ id, p, busy, onSend, setError }: { id: string; p: P; busy: boolean; onSend: (v: Record<string, unknown>) => void; setError: (m: string) => void }) {
  const [to, setTo] = useState(p.rep_email || "");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [confirm, setConfirm] = useState(false);

  const draft = async () => {
    setError("");
    const res = await fetch(`/api/admin/proposals/${id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...adminHeaders() },
      body: JSON.stringify({ action: "acceptance_draft" }),
    });
    const json = await res.json();
    if (!res.ok) return setError(json.error || "Could not draft the email");
    setSubject(json.email.subject);
    setBody(json.email.body);
    setTo((t: string) => t || json.to || "");
    setLoaded(true);
  };

  return (
    <div className="page-panel">
      <h2>Send the acceptance</h2>
      <div className="panel-sub">Goes back to the rep who sent the proposal. You can edit it first; you'll be copied in.</div>
      {!loaded ? (
        <div className="pp-btns" style={{ marginTop: 0 }}>
          <button className="primary" onClick={draft}>Draft the acceptance email</button>
        </div>
      ) : (
        <>
          {!p.rep_email && <div className="pp-warn">No email address was found for {p.rep_name || "the rep"} – type one in below (or save it on the proposal above).</div>}
          <div className="admin-form">
            <div className="full"><label>To</label><input value={to} onChange={(e) => setTo(e.target.value)} type="email" /></div>
            <div className="full"><label>Subject</label><input value={subject} onChange={(e) => setSubject(e.target.value)} /></div>
            <div className="full"><label>Message</label><textarea className="pp-textarea pp-mono" rows={18} value={body} onChange={(e) => setBody(e.target.value)} /></div>
          </div>
          <div className="pp-btns">
            {!confirm ? (
              <button className="primary" disabled={!to.trim()} onClick={() => setConfirm(true)}>Send acceptance…</button>
            ) : (
              <>
                <button className="primary" disabled={busy} onClick={() => onSend({ to, subject, body })}>{busy ? "Sending…" : `Yes, send to ${to}`}</button>
                <button disabled={busy} onClick={() => setConfirm(false)}>Not yet</button>
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function SentAcceptance({ p }: { p: P }) {
  return (
    <div className="page-panel">
      <h2>Acceptance sent</h2>
      <div className="panel-sub">
        To {p.acceptance_to} · {new Date(p.acceptance_sent_at).toLocaleString("en-GB")}{p.acceptance_sent_by ? ` · by ${p.acceptance_sent_by}` : ""}
      </div>
      <details>
        <summary style={{ cursor: "pointer", fontWeight: 600 }}>{p.acceptance_subject}</summary>
        <pre className="pp-mono" style={{ whiteSpace: "pre-wrap", marginTop: 8 }}>{p.acceptance_body}</pre>
      </details>
    </div>
  );
}

/* ---------- 6. onto the book ---------- */

function PayoutPanel({ p, act, busy, error }: { p: P; act: (action: string, extra?: Record<string, unknown>, success?: string) => Promise<any>; busy: string; error: string }) {
  const ev = useMemo(() => evaluatePayout(p), [p]);
  const st = p.extras?.payout_check;
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  const working = busy.startsWith("payout_check");
  const groups = Array.from(new Set(ev.items.map((i) => i.group)));
  const dot = (i: EvaluatedItem) => (i.state === "accepted" ? "ok" : i.level);
  const inv = st?.facts?.invoice;
  return (
    <div className="page-panel" style={{ borderLeft: `4px solid ${ev.cleared ? "#2E9E55" : "#E0A526"}` }}>
      <div className="page-panel-head">
        <div>
          <h2>Last check before payout</h2>
          <div className="panel-sub">
            Reads the signed agreement, the signed guarantee, the supplier's invoice and our commission invoice from the deal folder and checks them against this proposal. Booking is locked until the figures on the finance documents, supplier invoice and commission invoice all agree. Everything else is shown for information.
            {st?.run_at ? ` Run ${new Date(st.run_at).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}${st.run_by ? ` by ${st.run_by}` : ""}.` : ""}
          </div>
        </div>
        <div className="pp-btns" style={{ marginTop: 0 }}>
          <button className={ev.ran ? "" : "primary"} disabled={!!busy} onClick={() => act("payout_check_run", {}, "Pre-payout check run.")}>
            {busy === "payout_check_run" ? "Reading the documents…" : ev.ran ? "Re-run check" : "Run the check"}
          </button>
        </div>
      </div>
      {error && working === false && busy === "" && /pre-payout|documents|Drive|GEMINI/i.test(error) && <div className="admin-error">{error}</div>}

      <div className="pp-warn" style={{ borderColor: ev.cleared ? "#2E9E55" : undefined }}>
        {ev.cleared ? (
          <strong>Cleared – the figures agree across the documents.</strong>
        ) : (
          <>
            <strong>Not cleared yet.</strong>
            <ul style={{ margin: "6px 0 0 18px", padding: 0 }}>
              {ev.blockers.map((b) => <li key={b}>{b}</li>)}
            </ul>
          </>
        )}
      </div>

      {ev.ran && groups.map((g) => (
        <div key={g} style={{ marginTop: 14 }}>
          <h3 style={{ fontSize: 14, margin: "0 0 4px", color: "var(--navy)" }}>{g}</h3>
          <ul className="pp-checks">
            {ev.items.filter((i) => i.group === g).map((i) => (
              <li key={i.id}>
                <span className={`pp-dot ${dot(i)}`} />
                <span className="lbl">{i.label}</span>
                <span className="txt">
                  {i.detail}
                  {i.state === "accepted" && i.override && (
                    <div style={{ marginTop: 4, color: "#2E6B45" }}>
                      Accepted by {i.override.by || "someone"}: “{i.override.reason}”{" "}
                      <button style={{ marginLeft: 6 }} disabled={!!busy} onClick={() => act("payout_check_accept", { item: i.id, remove: true })}>Undo</button>
                    </div>
                  )}
                  {i.state === "open" && (
                    <div style={{ marginTop: 6, display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <input
                        style={{ flex: "1 1 220px", minWidth: 160 }}
                        placeholder="Fix it, or accept it with a reason…"
                        value={reasons[i.id] || ""}
                        onChange={(e) => setReasons({ ...reasons, [i.id]: e.target.value })}
                      />
                      <button disabled={!!busy || !(reasons[i.id] || "").trim()} onClick={() => act("payout_check_accept", { item: i.id, reason: reasons[i.id] })}>Accept anyway</button>
                    </div>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ))}

      {ev.ran && (
        <div style={{ marginTop: 16 }}>
          <h3 style={{ fontSize: 14, margin: "0 0 4px", color: "var(--navy)" }}>Reminders (don't block booking)</h3>
          <ul className="pp-checks">
            {ev.manual.map((m: EvaluatedManual) => (
              <li key={m.key}>
                <span className={`pp-dot ${m.done ? "ok" : "review"}`} />
                <span className="lbl">{m.label}</span>
                <span className="txt">
                  {m.hint}
                  {m.key === "bank_verified" && inv?.sort_code && (
                    <div style={{ marginTop: 4 }}>Invoice says: <strong>{inv.payee_name || inv.supplier_name}</strong> · sort code <strong>{inv.sort_code}</strong> · account <strong>{inv.account_number}</strong></div>
                  )}
                  {m.reset_reason && <div style={{ marginTop: 4, color: "#B4232C" }}>{m.reset_reason}</div>}
                  {m.done ? (
                    <div style={{ marginTop: 4, color: "#2E6B45" }}>
                      Done by {m.by || "someone"}{m.at ? `, ${new Date(m.at).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}` : ""}{m.note ? ` – ${m.note}` : ""}{" "}
                      <button style={{ marginLeft: 6 }} disabled={!!busy} onClick={() => act("payout_check_manual", { key: m.key, done: false })}>Undo</button>
                    </div>
                  ) : (
                    <div style={{ marginTop: 6, display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <input
                        style={{ flex: "1 1 220px", minWidth: 160 }}
                        placeholder={m.noteRequired ? "How did you verify it? (required)" : "Note (optional)"}
                        value={notes[m.key] || ""}
                        onChange={(e) => setNotes({ ...notes, [m.key]: e.target.value })}
                      />
                      <button disabled={!!busy || (m.noteRequired && !(notes[m.key] || "").trim())} onClick={() => act("payout_check_manual", { key: m.key, done: true, note: notes[m.key] || "" })}>Tick off</button>
                    </div>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function BookPanel({ p, busy, onBook }: { p: P; busy: boolean; onBook: (v: Record<string, unknown>) => void }) {
  const gate = useMemo(() => evaluatePayout(p), [p]);
  const today = new Date().toISOString().slice(0, 10);
  const [start, setStart] = useState("");
  const [written, setWritten] = useState(today);
  const [docFee, setDocFee] = useState("195");
  const [mandate, setMandate] = useState("");
  const [number, setNumber] = useState("");
  const [confirm, setConfirm] = useState(false);
  return (
    <div className="page-panel">
      <h2>Put it on the book</h2>
      <div className="panel-sub">
        Do this once the documents are signed. It creates the customer (or finds them), the agreement and the {p.agreed_term_months}-instalment schedule, exactly as the New deal form does.
      </div>
      {p.product_type !== "hp" && (
        <div className="pp-warn">
          This is a {PRODUCT_NAME[p.product_type] || "non-HP"} proposal. Check the VAT treatment – finance lease schedules are held VAT-inclusive to match what GoCardless collects.
        </div>
      )}
      <div className="admin-form">
        <div><label>Start date (commencement)</label><input type="date" value={start} onChange={(e) => setStart(e.target.value)} /><p className="admin-field-hint">First collection is one month after this date.</p></div>
        <div><label>Deal written date</label><input type="date" value={written} onChange={(e) => setWritten(e.target.value)} /></div>
        <div><label>Documentation fee (£)</label><input value={docFee} onChange={(e) => setDocFee(e.target.value)} /></div>
        <div><label>Agreement number</label><input value={number} onChange={(e) => setNumber(e.target.value)} placeholder="Blank = next number" /></div>
        <div className="full"><label>GoCardless mandate id</label><input value={mandate} onChange={(e) => setMandate(e.target.value)} placeholder="MD… – left blank, an existing customer's mandate is picked up" /></div>
      </div>
      <dl className="pp-kv" style={{ marginTop: 12 }}>
        <dt>Monthly instalment</dt><dd>{gbp(p.agreed_monthly)}</dd>
        <dt>Purchase price / deposit</dt><dd>{gbp(p.cash_price)} / {gbp(p.agreed_deposit)}</dd>
        <dt>Commission</dt><dd>{gbp(p.agreed_commission)}</dd>
      </dl>
      {!gate.cleared && (
        <p className="admin-field-hint" style={{ color: "#B4232C" }}>
          Locked until the “Last check before payout” above is cleared{gate.blockers.length ? ` (${gate.blockers.length} thing${gate.blockers.length === 1 ? "" : "s"} open)` : ""}.
        </p>
      )}
      <div className="pp-btns">
        {!confirm ? (
          <button className="primary" disabled={!start || !gate.cleared} onClick={() => setConfirm(true)}>Add to the book…</button>
        ) : (
          <>
            <button className="primary" disabled={busy} onClick={() => onBook({ start_date: start, written_date: written, documentation_fee: docFee, agreement_number: number, gocardless_mandate_id: mandate })}>
              {busy ? "Adding…" : "Yes, add it to the book"}
            </button>
            <button disabled={busy} onClick={() => setConfirm(false)}>Not yet</button>
          </>
        )}
      </div>
    </div>
  );
}

function DeclinePanel({ busy, onDecline }: { busy: boolean; onDecline: (reason: string) => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  if (!open) {
    return (
      <div className="pp-btns" style={{ marginTop: 0 }}>
        <button className="danger" onClick={() => setOpen(true)}>Decline this proposal…</button>
      </div>
    );
  }
  return (
    <div className="page-panel">
      <h2>Decline</h2>
      <textarea className="pp-textarea" rows={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason" />
      <div className="pp-btns">
        <button className="danger" disabled={busy || !reason.trim()} onClick={() => onDecline(reason)}>{busy ? "Declining…" : "Decline"}</button>
        <button onClick={() => setOpen(false)}>Cancel</button>
      </div>
    </div>
  );
}

/* ---------- the deal pack sent over from the DCF portal ---------- */

function DealPackPanel({ id, p }: { id: string; p: P }) {
  const x = p.extras || {};
  const [live, setLive] = useState<{ name: string; kind: string; modified: string | null; url: string | null; folder: string | null }[] | null>(null);
  const [liveErr, setLiveErr] = useState("");
  const hasFolder = typeof x.drive_folder_link === "string";
  useEffect(() => {
    if (!hasFolder) return;
    fetch(`/api/admin/proposals/${id}/drive-files`, { headers: adminHeaders(), cache: "no-store" })
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j.error || "Could not read the Drive folder");
        setLive(j.files || []);
      })
      .catch((e) => setLiveErr(e.message || "Could not read the Drive folder"));
  }, [id, hasFolder, p.updated_at]);
  const docs: { category: string | null; file_name: string | null }[] = Array.isArray(x.documents) ? x.documents : [];
  const link: string | null = typeof x.drive_folder_link === "string" && /^https:\/\//.test(x.drive_folder_link) ? x.drive_folder_link : null;
  const other: { term: number; monthly_payment: number }[] = Array.isArray(x.other_terms_offered) ? x.other_terms_offered : [];
  if (!link && !docs.length && x.shareholders_funds == null && !x.customer_phone && !other.length) return null;
  const byCategory: Record<string, string[]> = {};
  for (const d of docs) (byCategory[d.category || "other"] ||= []).push(d.file_name || "(unnamed)");
  return (
    <div className="page-panel">
      <h2>Deal pack</h2>
      <div className="panel-sub">Sent over from the DCF portal with the proposal.</div>
      <dl className="pp-kv">
        {link && (<><dt>Documents folder</dt><dd><a href={link} target="_blank" rel="noopener noreferrer">Open in Google Drive ↗</a></dd></>)}
        {x.customer_phone && (<><dt>Customer phone</dt><dd>{x.customer_phone}</dd></>)}
        {x.shareholders_funds != null && (<><dt>Shareholders' funds{x.shareholders_funds_period_end ? ` (${String(x.shareholders_funds_period_end).slice(0, 10)})` : ""}</dt><dd>{gbp(x.shareholders_funds)}</dd></>)}
        {other.length > 0 && (<><dt>Other terms the customer was offered</dt><dd>{other.map((o) => `${o.term}m ${gbp(o.monthly_payment)}`).join(" · ")}</dd></>)}
      </dl>
      {live && live.length > 0 && (
        <div style={{ marginTop: 10, fontSize: 13.5 }}>
          <strong style={{ color: "var(--navy)" }}>In the Drive folder now ({live.length})</strong>
          <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
            {live.map((f, i) => (
              <li key={i}>
                <a href={f.url || "#"} target="_blank" rel="noopener noreferrer">{f.name}</a>
                {" "}<span style={{ color: "var(--muted, #6b7280)" }}>{f.kind}{f.folder ? ` · ${f.folder}` : ""}{f.modified ? ` · ${new Date(f.modified).toLocaleDateString("en-GB")}` : ""}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {liveErr && <div className="pp-warn" style={{ marginTop: 10 }}>Couldn't read the Drive folder: {liveErr}</div>}
      {!live && docs.length > 0 && (
        <div style={{ marginTop: 10, fontSize: 13.5 }}>
          <strong style={{ color: "var(--navy)" }}>Documents on file ({docs.length})</strong>
          <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
            {Object.entries(byCategory).map(([cat, names]) => (
              <li key={cat}>{cat.replace(/_/g, " ")}: {names.join(", ")}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function DeletePanel({ status, agreementNumber, busy, onDelete }: { status: string; agreementNumber: string | null; busy: boolean; onDelete: () => void }) {
  const [open, setOpen] = useState(false);
  if (!open) {
    return (
      <div className="pp-btns" style={{ marginTop: 0 }}>
        <button className="danger" onClick={() => setOpen(true)}>Delete this proposal…</button>
      </div>
    );
  }
  return (
    <div className="page-panel">
      <h2>Delete this proposal</h2>
      <p className="admin-lead">
        This removes the proposal and its history from the FFG portal for good. The quote on the DCF portal isn't touched, and it can be sent to FFG again.
        {status === "accepted" ? " The acceptance email has already gone out and can't be recalled." : ""}
        {status === "on_book" ? ` Agreement ${agreementNumber} stays on the book – only the proposal record is deleted.` : ""}
      </p>
      <div className="pp-btns">
        <button className="danger" disabled={busy} onClick={onDelete}>{busy ? "Deleting…" : "Yes, delete it"}</button>
        <button disabled={busy} onClick={() => setOpen(false)}>Cancel</button>
      </div>
    </div>
  );
}
