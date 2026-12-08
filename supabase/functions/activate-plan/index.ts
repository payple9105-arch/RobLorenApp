// Activa un plan SOLO después de comprobar con PayPal que el pago está cobrado
// y que el importe coincide con el precio del plan.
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

function money(value: number) {
  return Math.round(Number(value || 0) * 100) / 100;
}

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
  if (!res.ok) throw new Error(`PayPal token error: ${res.status} ${await res.text()}`);
  const data = await res.json();
  return { token: data.access_token as string, base };
}

// Devuelve el importe COBRADO y el custom_id, o un error si no está cobrado
async function verifyPayPalOrder(orderId: string) {
  const { token, base } = await getPayPalAccessToken();
  const res = await fetch(`${base}/v2/checkout/orders/${encodeURIComponent(orderId)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const order = await res.json();
  if (!res.ok) throw new Error(`PayPal order lookup failed: ${res.status}`);

  const unit = order?.purchase_units?.[0];
  const capture = unit?.payments?.captures?.[0];
  if (order?.status !== "COMPLETED" || capture?.status !== "COMPLETED") {
    return { ok: false as const, status: String(capture?.status || order?.status || "") };
  }
  return {
    ok: true as const,
    value: money(Number(capture?.amount?.value || 0)),
    currency: String(capture?.amount?.currency_code || ""),
    customId: String(unit?.custom_id || capture?.custom_id || ""),
  };
}

function periodDays(planId: string) {
  if (planId.startsWith("weekly")) return 7;
  if (planId.startsWith("annual")) return 365;
  return 30;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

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
    const paypalOrderId = String(body?.paypal_order_id || "").trim();
    const planId = String(body?.plan_id || "").trim();
    if (!paypalOrderId || !planId) return reply({ error: "Faltan datos del pago" }, 400);

    const admin = createClient(supabaseUrl, serviceKey);

    const { data: plan } = await admin
      .from("plans")
      .select("id, name, price, is_active")
      .eq("id", planId)
      .maybeSingle();
    if (!plan || !plan.is_active || Number(plan.price) <= 0) {
      return reply({ error: "Plan no disponible" }, 400);
    }

    // ¿Este pago ya se usó?
    const { data: used } = await admin
      .from("payments")
      .select("kind, user_id, ref_id")
      .eq("paypal_order_id", paypalOrderId)
      .maybeSingle();
    if (used) {
      if (used.kind === "plan" && used.user_id === user.id && used.ref_id === planId) {
        const { data: profile } = await admin
          .from("profiles")
          .select("plan_id, plan_expires_at")
          .eq("id", user.id)
          .maybeSingle();
        return reply({ ok: true, duplicate: true, ...profile });
      }
      return reply({ error: "Este pago ya fue utilizado" }, 409);
    }

    const paid = await verifyPayPalOrder(paypalOrderId);
    if (!paid.ok) {
      return reply({ error: "El pago de PayPal no está completado", paypal_status: paid.status }, 400);
    }
    if (paid.currency !== "USD") return reply({ error: "Moneda no soportada" }, 400);
    if (paid.customId !== `plan:${planId}:${user.id}`) {
      return reply({ error: "El pago no corresponde a este plan" }, 400);
    }
    if (Math.abs(paid.value - money(Number(plan.price))) > 0.05) {
      return reply({ error: "El importe pagado no coincide con el precio del plan", paid: paid.value }, 400);
    }

    const { error: claimError } = await admin.from("payments").insert({
      paypal_order_id: paypalOrderId,
      kind: "plan",
      user_id: user.id,
      ref_id: planId,
      amount: paid.value,
    });
    if (claimError) return reply({ error: "Este pago ya fue utilizado" }, 409);

    // Renovar el mismo plan suma el periodo; cambiar de plan empieza hoy
    const { data: profile } = await admin
      .from("profiles")
      .select("plan_id, plan_expires_at")
      .eq("id", user.id)
      .maybeSingle();

    const now = Date.now();
    const currentEnd = profile?.plan_expires_at ? new Date(profile.plan_expires_at).getTime() : 0;
    const start = profile?.plan_id === planId && currentEnd > now ? currentEnd : now;
    const expiresAt = new Date(start + periodDays(planId) * 86400000).toISOString();

    const { error: updateError } = await admin
      .from("profiles")
      .update({ plan_id: planId, plan_expires_at: expiresAt })
      .eq("id", user.id);

    if (updateError) {
      console.error(updateError);
      await admin.from("payments").delete().eq("paypal_order_id", paypalOrderId);
      return reply({ error: "No se pudo activar el plan. Contacta soporte con el ID " + paypalOrderId }, 500);
    }

    return reply({ ok: true, plan_id: planId, plan_expires_at: expiresAt });
  } catch (err) {
    console.error(err);
    return reply({ error: err instanceof Error ? err.message : "Error interno" }, 500);
  }
});
