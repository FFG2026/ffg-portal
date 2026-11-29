"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import "./sign.css";

type Doc = { key: string; title: string; opened: boolean };
type State = {
  agreement_number: string;
  company: string;
  envelope_status: string;
  me: { name: string; email: string; role: string; role_label: string; status: string; signed_at: string | null; needs_check: boolean; locked: boolean };
  witness_for: string | null;
  documents: Doc[];
};

const SCRIPT_FONT = "'Brush Script MT', 'Segoe Script', 'Snell Roundhand', 'Apple Chancery', cursive";

export default function SignPage() {
  const { token } = useParams<{ token: string }>();
  const [s, setS] = useState<State | null>(null);
  const [fatal, setFatal] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const [dob, setDob] = useState("");
  const [mode, setMode] = useState<"draw" | "type">("draw");
  const [fullName, setFullName] = useState("");
  const [consent, setConsent] = useState(false);
  const [present, setPresent] = useState(false);
  const [witness, setWitness] = useState({ name: "", email: "", address: "" });
  const [hasInk, setHasInk] = useState(false);
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState("");
  const [finished, setFinished] = useState<"" | "signed" | "declined">("");

  const load = useCallback(async () => {
    const res = await fetch(`/api/sign/${token}`, { cache: "no-store" });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      setFatal(json.error || "This link isn't working.");
      return;
    }
    setS(json);
    setFullName((n) => n || json.me.name || "");
    setOpened((o) => ({ ...Object.fromEntries(json.documents.map((d: Doc) => [d.key, d.opened])), ...o }));
  }, [token]);
  useEffect(() => {
    load();
  }, [load]);

  const post = async (body: Record<string, unknown>) => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/sign/${token}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "That didn't work – please try again.");
      return json;
    } catch (e: any) {
      setError(e.message);
      return null;
    } finally {
      setBusy(false);
    }
  };

  /* ---- signature pad ---- */
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const drawing = useRef(false);
  const setupCanvas = useCallback((el: HTMLCanvasElement | null) => {
    canvas.current = el;
    if (!el) return;
    const ratio = Math.max(window.devicePixelRatio || 1, 2);
    const w = el.clientWidth;
    const h = el.clientHeight;
    el.width = w * ratio;
    el.height = h * ratio;
    const ctx = el.getContext("2d")!;
    ctx.scale(ratio, ratio);
    ctx.lineWidth = 2.4;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = "#0B1F3A";
  }, []);
  const pos = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const down = (e: React.PointerEvent<HTMLCanvasElement>) => {
    drawing.current = true;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* some browsers refuse capture; drawing still works */
    }
    const ctx = e.currentTarget.getContext("2d")!;
    const p = pos(e);
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(p.x + 0.1, p.y + 0.1);
    ctx.stroke();
  };
  const move = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawing.current) return;
    const ctx = e.currentTarget.getContext("2d")!;
    const p = pos(e);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
    setHasInk(true);
  };
  const up = () => {
    drawing.current = false;
  };
  const clear = () => {
    const el = canvas.current;
    if (!el) return;
    el.getContext("2d")!.clearRect(0, 0, el.width, el.height);
    setHasInk(false);
  };

  const signatureImage = () => {
    if (mode === "draw") return canvas.current?.toDataURL("image/png") || "";
    const c = document.createElement("canvas");
    c.width = 900;
    c.height = 220;
    const ctx = c.getContext("2d")!;
    let size = 120;
    ctx.font = `${size}px ${SCRIPT_FONT}`;
    while (ctx.measureText(fullName).width > 860 && size > 30) {
      size -= 4;
      ctx.font = `${size}px ${SCRIPT_FONT}`;
    }
    ctx.fillStyle = "#0B1F3A";
    ctx.textBaseline = "middle";
    ctx.fillText(fullName.trim(), 20, 115);
    return c.toDataURL("image/png");
  };

  if (fatal) {
    return (
      <Shell>
        <div className="sg-card">
          <h1>Link not available</h1>
          <p>{fatal}</p>
          <p className="sg-muted">Questions? Email <a href="mailto:olb@ffg.finance">olb@ffg.finance</a>.</p>
        </div>
      </Shell>
    );
  }
  if (!s) {
    return (
      <Shell>
        <div className="sg-card"><p>Loading…</p></div>
      </Shell>
    );
  }

  const me = s.me;
  const docLink = (key: string, download = false) => `/api/sign/${token}/document/${key}${download ? "?download=1" : ""}`;

  if (finished === "declined" || me.status === "declined") {
    return (
      <Shell>
        <div className="sg-card">
          <h1>You declined to sign</h1>
          <p>We've let Future FG know. They'll be in touch.</p>
        </div>
      </Shell>
    );
  }
  if (finished === "signed" || me.status === "signed") {
    const completed = s.envelope_status === "completed";
    return (
      <Shell>
        <div className="sg-card">
          <div className="sg-tick">✓</div>
          <h1>Thank you, {me.name.split(/\s+/)[0]}</h1>
          <p>
            {me.role === "witness" ? "Your signature as witness has been recorded." : "Your signature has been recorded."}{" "}
            {completed ? "Everyone has signed – your copy is below and has been emailed to you." : "Once everyone has signed, you'll get a copy by email."}
          </p>
          {completed && (
            <ul className="sg-docs">
              {s.documents.map((d) => (
                <li key={d.key}>
                  <span>{d.title}</span>
                  <a className="sg-btn sg-btn-ghost" href={docLink(d.key, true)}>Download signed copy</a>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Shell>
    );
  }

  const allOpened = s.documents.every((d) => opened[d.key]);
  const needsWitness = me.role === "guarantor";
  const witnessOk = !needsWitness || (witness.name.trim() && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(witness.email.trim()) && witness.address.trim());
  const haveSig = mode === "draw" ? hasInk : fullName.trim().length >= 3;
  const ready = !me.needs_check && allOpened && witnessOk && haveSig && fullName.trim().length >= 3 && consent && (me.role !== "witness" || present);

  const sign = async () => {
    const out = await post({
      action: "sign",
      signature: signatureImage(),
      method: mode === "draw" ? "drawn" : "typed",
      typed_name: fullName,
      consent,
      witness: needsWitness ? witness : undefined,
      witness_confirm: me.role === "witness" ? present : undefined,
    });
    if (out) {
      setFinished("signed");
      await load();
    }
  };

  let step = 0;
  return (
    <Shell>
      <div className="sg-card">
        <p className="sg-kicker">{s.agreement_number} · {s.company}</p>
        <h1>
          {me.role === "witness" ? "Witness a signature" : me.role === "owner" ? "Countersign for Future FG" : "Review and sign"}
        </h1>
        <p>
          Hello {me.name}. {me.role === "witness"
            ? `${s.witness_for || "The guarantor"} named you as the witness to their signature on a personal guarantee. A witness must have been physically with them when they signed, be over 18 and not be a party to the agreement.`
            : `You're signing as ${me.role_label.toLowerCase().startsWith("future") ? "Future F G Limited" : me.role_label.toLowerCase()}.`}
        </p>

        {me.needs_check && (
          <section className="sg-step">
            <h2><span>{++step}</span>Confirm it's you</h2>
            {me.locked ? (
              <p className="sg-error">Too many attempts. Please contact Future FG for a new link.</p>
            ) : (
              <>
                <p className="sg-muted">Enter your date of birth as it appears on the guarantee.</p>
                <div className="sg-row">
                  <input type="date" value={dob} onChange={(e) => setDob(e.target.value)} aria-label="Date of birth" />
                  <button className="sg-btn" disabled={busy || !dob} onClick={async () => { if (await post({ action: "check", dob })) load(); }}>Continue</button>
                </div>
              </>
            )}
            {error && <p className="sg-error">{error}</p>}
          </section>
        )}

        {!me.needs_check && (
          <>
            <section className="sg-step">
              <h2><span>{++step}</span>Read the {s.documents.length === 1 ? "document" : "documents"}</h2>
              <p className="sg-muted">Open each one and read it in full. You can't sign until you've opened them.</p>
              <ul className="sg-docs">
                {s.documents.map((d) => (
                  <li key={d.key} className={opened[d.key] ? "done" : ""}>
                    <span>{opened[d.key] ? "✓ " : ""}{d.title}</span>
                    <a className="sg-btn sg-btn-ghost" href={docLink(d.key)} target="_blank" rel="noopener" onClick={() => setOpened((o) => ({ ...o, [d.key]: true }))}>
                      {opened[d.key] ? "Open again" : "Open"}
                    </a>
                  </li>
                ))}
              </ul>
            </section>

            {needsWitness && (
              <section className="sg-step">
                <h2><span>{++step}</span>Your witness</h2>
                <p className="sg-muted">
                  A personal guarantee is a deed, so your signature must be witnessed. Your witness must be with you now, watching you sign, aged over 18 and not a party to this agreement (ideally not a relative). We'll email them to confirm and sign as witness.
                </p>
                <div className="sg-grid">
                  <label>Witness's full name<input value={witness.name} onChange={(e) => setWitness({ ...witness, name: e.target.value })} autoComplete="off" /></label>
                  <label>Witness's email<input type="email" value={witness.email} onChange={(e) => setWitness({ ...witness, email: e.target.value })} autoComplete="off" /></label>
                  <label className="full">Witness's address<input value={witness.address} onChange={(e) => setWitness({ ...witness, address: e.target.value })} autoComplete="off" /></label>
                </div>
              </section>
            )}

            {me.role === "witness" && (
              <section className="sg-step">
                <h2><span>{++step}</span>Confirm you were there</h2>
                <label className="sg-check">
                  <input type="checkbox" checked={present} onChange={(e) => setPresent(e.target.checked)} />
                  <span>I was physically present when {s.witness_for || "the guarantor"} signed this personal guarantee. I am over 18 and I am not a party to the agreement.</span>
                </label>
              </section>
            )}

            <section className="sg-step">
              <h2><span>{++step}</span>Your signature</h2>
              <label className="sg-label">Your full name<input value={fullName} onChange={(e) => setFullName(e.target.value)} autoComplete="name" /></label>
              <div className="sg-tabs" role="tablist">
                <button role="tab" aria-selected={mode === "draw"} className={mode === "draw" ? "on" : ""} onClick={() => setMode("draw")}>Draw</button>
                <button role="tab" aria-selected={mode === "type"} className={mode === "type" ? "on" : ""} onClick={() => setMode("type")}>Type</button>
              </div>
              {mode === "draw" ? (
                <div className="sg-pad">
                  <canvas ref={setupCanvas} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerLeave={up} aria-label="Draw your signature" />
                  <span className="sg-pad-hint">{hasInk ? "" : "Sign here with your finger or mouse"}</span>
                  <button className="sg-link" onClick={clear}>Clear</button>
                </div>
              ) : (
                <div className="sg-pad sg-typed" style={{ fontFamily: SCRIPT_FONT }}>{fullName || "Your name"}</div>
              )}
              <label className="sg-check">
                <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
                <span>
                  I agree to sign electronically. I understand my electronic signature is legally binding in the same way as signing on paper
                  {me.role === "guarantor" ? ", and that by signing this deed I may become personally liable for the company's obligations to Future FG" : ""}.
                </span>
              </label>
              {error && <p className="sg-error" role="alert">{error}</p>}
              <button className="sg-btn sg-btn-big" disabled={!ready || busy} onClick={sign}>
                {busy ? "Signing…" : me.role === "witness" ? "Sign as witness" : "Sign"}
              </button>
              {!allOpened && <p className="sg-muted sg-center">Open {s.documents.length === 1 ? "the document" : "each document"} above first.</p>}
            </section>

            <div className="sg-decline">
              {!declining ? (
                <button className="sg-link" onClick={() => setDeclining(true)}>I don't want to sign</button>
              ) : (
                <div>
                  <label className="sg-label">Tell Future FG why (optional)<textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} /></label>
                  <div className="sg-row">
                    <button className="sg-btn sg-btn-ghost" onClick={() => setDeclining(false)}>Back</button>
                    <button className="sg-btn sg-btn-danger" disabled={busy} onClick={async () => { if (await post({ action: "decline", reason })) setFinished("declined"); }}>Decline to sign</button>
                  </div>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="sg-wrap">
      <header className="sg-head">
        <img src="/logo-full.png" alt="Future FG" />
        <span>Secure signing</span>
      </header>
      <main>{children}</main>
      <footer className="sg-foot">Future F G Limited · No. 9 Magazine B, Ordnance Yard, Upnor Road, Kent, ME2 4UY · Company no. 13707744</footer>
    </div>
  );
}
