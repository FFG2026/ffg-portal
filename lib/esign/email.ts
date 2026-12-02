export const FROM = "Future FG <noreply@ffg.finance>";

export type Mail = {
  to: string | string[];
  subject: string;
  text: string;
  html?: string;
  reply_to?: string;
  bcc?: string[];
  attachments?: Array<{ filename: string; content: Uint8Array }>;
};

export async function sendMail(m: Mail): Promise<string | null> {
  const key = process.env.RESEND_API_KEY;
  if (!key) throw new Error("Email isn't set up on the server (RESEND_API_KEY is missing).");
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: FROM,
      to: m.to,
      bcc: m.bcc?.length ? m.bcc : undefined,
      reply_to: m.reply_to || undefined,
      subject: m.subject,
      text: m.text,
      html: m.html,
      attachments: m.attachments?.map((a) => ({ filename: a.filename, content: Buffer.from(a.content).toString("base64") })),
    }),
  });
  const out: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`The email to ${Array.isArray(m.to) ? m.to.join(", ") : m.to} didn't send: ${out?.message || res.status}.`);
  return out?.id || null;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** A plain branded email with one button. */
export function buttonEmail(o: { greeting: string; paragraphs: string[]; button: string; url: string; footer?: string }) {
  const html = `<!doctype html><html><body style="margin:0;background:#f4f6f9;font-family:Arial,Helvetica,sans-serif;color:#10213f">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f9;padding:24px 0"><tr><td align="center">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#fff;border-radius:10px;overflow:hidden">
<tr><td style="background:#0E8CF5;height:6px"></td></tr>
<tr><td style="padding:28px 28px 8px;font-size:20px;font-weight:bold">Future FG</td></tr>
<tr><td style="padding:8px 28px;font-size:15px;line-height:1.5">
<p>${esc(o.greeting)}</p>
${o.paragraphs.map((p) => `<p>${esc(p)}</p>`).join("")}
<p style="margin:26px 0"><a href="${esc(o.url)}" style="background:#0E8CF5;color:#fff;text-decoration:none;padding:13px 22px;border-radius:6px;font-weight:bold;display:inline-block">${esc(o.button)}</a></p>
<p style="font-size:12px;color:#667">If the button doesn't work, copy this link into your browser:<br><span style="word-break:break-all">${esc(o.url)}</span></p>
</td></tr>
<tr><td style="padding:16px 28px 28px;font-size:12px;color:#667;line-height:1.5">${esc(o.footer || "This link is personal to you – please don't forward it. Future F G Limited, No. 9 Magazine B, Ordnance Yard, Upnor Road, Kent, ME2 4UY.")}</td></tr>
</table></td></tr></table></body></html>`;
  const text = [o.greeting, "", ...o.paragraphs.flatMap((p) => [p, ""]), `${o.button}: ${o.url}`, "", o.footer || "This link is personal to you – please don't forward it."].join("\n");
  return { html, text };
}
