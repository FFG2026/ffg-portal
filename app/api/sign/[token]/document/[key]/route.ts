import { createAdminClient } from "../../../../../../lib/supabase/admin";
import { requestContext } from "../../../../../../lib/esign/request";
import { SignError, signerDocument } from "../../../../../../lib/esign/service";

export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: { token: string; key: string } }) {
  try {
    const { bytes, name } = await signerDocument(createAdminClient(), params.token, params.key, requestContext(request));
    const download = new URL(request.url).searchParams.get("download") === "1";
    return new Response(Buffer.from(bytes), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `${download ? "attachment" : "inline"}; filename="${name.replace(/[^\w .()-]/g, "_")}"`,
        "Cache-Control": "no-store, max-age=0",
        "X-Robots-Tag": "noindex",
      },
    });
  } catch (err: any) {
    return new Response(err?.message || "Not found", { status: err instanceof SignError ? err.status : 500 });
  }
}
