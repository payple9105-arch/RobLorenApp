// Registra el pago de un servicio SOLO si PayPal confirma el cobro
// del precio del servicio + 1% de comisión del cliente.
// La comisión del profesional es la de su plan (igual que en la tienda).
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const CLIENT_FEE_RATE = 1; // % que paga el cliente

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

// deno-lint-ignore no-explicit-any
async function sellerRate(admin: any, sellerId: string) {
  const { data: profile } = await admin
    .from("profiles")
    .select("plan_id, plan_expires_at")
    .eq("id", sellerId)
    .maybeSingle();
  let planId = profile?.plan_id || "free";
  if (profile?.plan_expires_at && new Date(profile.plan_expires_at).getTime() < Date.now()) {
    planId = "free";
  }
  const { data: plan } = await admin
    .from("plans")
    .select("commission_rate")
    .eq("id", planId)
    .maybeSingle();
  return Number(plan?.commission_rate ?? 12);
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
    const serviceId = Number(body?.service_id);
    const note = String(body?.message || "").trim().slice(0, 2000);
    if (!paypalOrderId || !Number.isFinite(serviceId)) {
      return reply({ error: "Faltan datos del pago" }, 400);
    }

    const admin = createClient(supabaseUrl, serviceKey);

    const { data: used } = await admin
      .from("payments")
      .select("kind, user_id, ref_id")
      .eq("paypal_order_id", paypalOrderId)
      .maybeSingle();
    if (used) {
      if (used.kind === "service" && used.user_id === user.id) {
        const { data: existing } = await admin
          .from("service_requests")
          .select("*")
          .eq("paypal_order_id", paypalOrderId)
          .maybeSingle();
        return reply({ ok: true, duplicate: true, request: existing });
      }
      return reply({ error: "Este pago ya fue utilizado" }, 409);
    }

    const { data: service } = await admin
      .from("services")
      .select("id, user_id, price, service_title")
      .eq("id", serviceId)
      .maybeSingle();
    if (!service) return reply({ error: "Servicio no encontrado" }, 404);
    if (service.user_id === user.id) return reply({ error: "No puedes pagar tu propio servicio" }, 400);

    const price = money(Number(service.price || 0));
    if (price <= 0) return reply({ error: "Este servicio no tiene precio" }, 400);
    const expected = money(price * (1 + CLIENT_FEE_RATE / 100));

    const paid = await verifyPayPalOrder(paypalOrderId);
    if (!paid.ok) {
      return reply({ error: "El pago de PayPal no está completado", paypal_status: paid.status }, 400);
    }
    if (paid.currency !== "USD") return reply({ error: "Moneda no soportada" }, 400);
    if (paid.customId !== `service:${serviceId}:${user.id}`) {
      return reply({ error: "El pago no corresponde a este servicio" }, 400);
    }
    if (Math.abs(paid.value - expected) > 0.05) {
      return reply({ error: "El importe pagado no coincide con el precio", expected, paid: paid.value }, 400);
    }

    const { error: claimError } = await admin.from("payments").insert({
      paypal_order_id: paypalOrderId,
      kind: "service",
      user_id: user.id,
      ref_id: String(serviceId),
      amount: paid.value,
    });
    if (claimError) return reply({ error: "Este pago ya fue utilizado" }, 409);

    const { data: request, error: requestError } = await admin
      .from("service_requests")
      .insert({
        service_id: service.id,
        client_id: user.id,
        provider_id: service.user_id,
        status: "pending",
        message: `Pago confirmado ($${paid.value.toFixed(2)}). ${note || "Me interesa contratar este servicio."}`,
        paypal_order_id: paypalOrderId,
        amount_paid: paid.value,
        payment_status: "paid",
      })
      .select()
      .single();

    if (requestError || !request) {
      console.error(requestError);
      await admin.from("payments").delete().eq("paypal_order_id", paypalOrderId);
      return reply({ error: "Pago recibido, pero no se pudo crear la solicitud. Contacta soporte con el ID " + paypalOrderId }, 500);
    }

    // Comisión del profesional según su plan; el dinero queda retenido
    // hasta que el cliente marca el trabajo como completado.
    const rate = await sellerRate(admin, service.user_id);
    await admin.from("commissions").insert({
      service_request_id: request.id,
      seller_id: service.user_id,
      amount: price,
      commission_amount: money(price * (rate / 100)),
      commission_rate: rate,
      status: "pending",
    });

    return reply({ ok: true, request, commission_rate: rate });
  } catch (err) {
    console.error(err);
    return reply({ error: err instanceof Error ? err.message : "Error interno" }, 500);
  }
});
