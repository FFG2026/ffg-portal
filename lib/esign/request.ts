/** The caller's IP and browser, as recorded in the signing history. */
export function requestContext(request: Request) {
  const h = request.headers;
  const fwd = h.get("x-forwarded-for") || "";
  const ip = (fwd.split(",")[0] || h.get("x-real-ip") || "").trim() || null;
  return { ip, ua: h.get("user-agent") || null };
}
