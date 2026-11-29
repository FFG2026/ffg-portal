import { NextResponse } from "next/server";
import { createAdminClient } from "../../../../lib/supabase/admin";
import { requestContext } from "../../../../lib/esign/request";
import { SignError, signerCheck, signerDecline, signerSign, signerState } from "../../../../lib/esign/service";

export const dynamic = "force-dynamic";
// Completing the last signature stamps, seals and files every document.
export const maxDuration = 60;

const NO_CACHE = { "Cache-Control": "no-store, max-age=0", "X-Robots-Tag": "noindex" };

const fail = (err: any) =>
  NextResponse.json({ error: err?.message || "Something went wrong." }, { status: err instanceof SignError ? err.status : 500, headers: NO_CACHE });

export async function GET(request: Request, { params }: { params: { token: string } }) {
  try {
    return NextResponse.json(await signerState(createAdminClient(), params.token, requestContext(request)), { headers: NO_CACHE });
  } catch (err) {
    return fail(err);
  }
}

export async function POST(request: Request, { params }: { params: { token: string } }) {
  const body = await request.json().catch(() => ({}));
  const supabase = createAdminClient();
  const ctx = requestContext(request);
  try {
    switch (String(body.action || "")) {
      case "check":
        return NextResponse.json(await signerCheck(supabase, params.token, String(body.dob || ""), ctx), { headers: NO_CACHE });
      case "sign":
        return NextResponse.json(await signerSign(supabase, params.token, body, ctx), { headers: NO_CACHE });
      case "decline":
        return NextResponse.json(await signerDecline(supabase, params.token, String(body.reason || ""), ctx), { headers: NO_CACHE });
      default:
        return NextResponse.json({ error: "Unknown action" }, { status: 400, headers: NO_CACHE });
    }
  } catch (err) {
    return fail(err);
  }
}
