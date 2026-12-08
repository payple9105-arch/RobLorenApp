// Consulta en PayPal los retiros que quedaron "en proceso" y los cierra:
// pagado, o rechazado devolviendo el saldo al vendedor.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// Estados del pago individual (no del lote) según PayPal
const ITEM_PAID = ["SUCCESS"];
const ITEM_FAILED = ["FAILED", "RETURNED", "BLOCKED", "REFUNDED", "REVERSED", "DENIED", "CANCELED"];

async function getPayPalAccessToken() {
  const clientId = Deno.env.get("PAYPAL_CLIENT_ID")!;
  const clientSecret = Deno.env.get("PAYPAL_CLIENT_SECRET")!;
  const base = Deno.env.get("PAYPAL_API_BASE") || "https://api-m.paypal.com";

  const res = await fetch(`${base}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });

  if (!res.ok) {
    throw new Error(`PayPal token error: ${res.status} ${await res.text()}`);
  }

  const data = await res.json();
  return { token: data.access_token as string, base };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;

    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: req.headers.get("Authorization") || "" } },
    });
    const { data: { user } } = await userClient.auth.getUser();
    if (!user) return reply({ error: "No autorizado" }, 401);

    const body = await req.json().catch(() => ({}));
    const payoutId = String(body?.payout_id || "").trim();

    const admin = createClient(supabaseUrl, serviceKey);

    let query = admin
      .from("payout_requests")
      .select("*")
      .eq("seller_id", user.id)
      .eq("status", "processing");
    if (payoutId) query = query.eq("id", payoutId);

    const { data: payouts, error: listError } = await query;
    if (listError) return reply({ error: "Error al cargar solicitudes" }, 500);
    if (!payouts || payouts.length === 0) {
      return reply({ ok: true, message: "No hay retiros en proceso", updated: [] });
    }

    const { token, base } = await getPayPalAccessToken();
    const updated: Array<{ id: string; status: string }> = [];

    for (const payout of payouts) {
      const notes = String(payout.notes || "");
      const batchId = notes.match(/paypal_batch_id=([A-Z0-9-]+)/i)?.[1];
      if (!batchId) continue;

      const res = await fetch(`${base}/v1/payments/payouts/${encodeURIComponent(batchId)}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (!res.ok) {
        console.error("Error consultando batch:", data);
        continue;
      }

      const batchStatus = String(data?.batch_header?.batch_status || "");
      const item =
        (data?.items || []).find(
          (i: { payout_item?: { sender_item_id?: string } }) =>
            i?.payout_item?.sender_item_id === payout.id
        ) || data?.items?.[0];
      const itemStatus = String(item?.transaction_status || "");

      // Solo se tocan las comisiones de ESTE retiro
      const ids: string[] = Array.isArray(payout.commission_ids) ? payout.commission_ids : [];

      const paid = ITEM_PAID.includes(itemStatus);
      const failed =
        ITEM_FAILED.includes(itemStatus) ||
        (!itemStatus && ["DENIED", "CANCELED", "FAILED"].includes(batchStatus));

      if (paid) {
        await admin
          .from("payout_requests")
          .update({
            status: "paid",
            paid_at: new Date().toISOString(),
            notes: `${notes}; final_status=${itemStatus}`,
          })
          .eq("id", payout.id);

        if (ids.length > 0) {
          await admin
            .from("commissions")
            .update({ status: "paid" })
            .in("id", ids)
            .eq("seller_id", user.id)
            .eq("status", "payout_requested");
        }
        updated.push({ id: payout.id, status: "paid" });
      } else if (failed) {
        await admin
          .from("payout_requests")
          .update({
            status: "rejected",
            notes: `${notes}; final_status=${itemStatus || batchStatus}`,
          })
          .eq("id", payout.id);

        // Devolver el saldo para que pueda retirarlo otra vez
        if (ids.length > 0) {
          await admin
            .from("commissions")
            .update({ status: "released" })
            .in("id", ids)
            .eq("seller_id", user.id)
            .eq("status", "payout_requested");
        }
        updated.push({ id: payout.id, status: "rejected" });
      }
      // PENDING, UNCLAIMED, ONHOLD...: sigue en proceso
    }

    return reply({ ok: true, checked: payouts.length, updated });
  } catch (err) {
    console.error(err);
    return reply({ error: err instanceof Error ? err.message : "Error interno" }, 500);
  }
});
