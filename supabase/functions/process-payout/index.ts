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
    if (!payoutId) return reply({ error: "Falta payout_id" }, 400);

    const admin = createClient(supabaseUrl, serviceKey);

    // 1. Cargar la solicitud y comprobar que es del usuario
    const { data: payout } = await admin
      .from("payout_requests")
      .select("*")
      .eq("id", payoutId)
      .maybeSingle();

    if (!payout) return reply({ error: "Solicitud no encontrada" }, 404);
    if (payout.seller_id !== user.id) return reply({ error: "No autorizado" }, 403);
    if (payout.status === "paid") return reply({ ok: true, message: "Ya estaba pagado" });
    if (payout.status === "processing") {
      return reply({ ok: true, message: "El retiro ya se está procesando" });
    }
    if (payout.status !== "pending") {
      return reply({ error: `Estado no válido: ${payout.status}` }, 400);
    }

    // 2. Bloquear la solicitud: si dos llamadas llegan a la vez, solo una sigue
    const { data: locked } = await admin
      .from("payout_requests")
      .update({ status: "processing" })
      .eq("id", payoutId)
      .eq("status", "pending")
      .select("id");

    if (!locked || locked.length === 0) {
      return reply({ ok: true, message: "El retiro ya se está procesando" });
    }

    // 3. Reservar las comisiones liberadas del vendedor. El importe se calcula
    //    aquí, nunca se toma del navegador, y una comisión reservada no puede
    //    entrar en otro retiro.
    const { data: claimedRows } = await admin
      .from("commissions")
      .update({ status: "payout_requested" })
      .eq("seller_id", user.id)
      .eq("status", "released")
      .select("id, amount, commission_amount");

    const claimed = claimedRows || [];
    const claimedIds = claimed.map((c) => c.id);
    const amountToPay = money(
      claimed.reduce(
        (sum, c) => sum + Number(c.amount || 0) - Number(c.commission_amount || 0),
        0
      )
    );

    const releaseClaimed = async () => {
      if (claimedIds.length === 0) return;
      await admin
        .from("commissions")
        .update({ status: "released" })
        .in("id", claimedIds)
        .eq("status", "payout_requested");
    };

    if (amountToPay < 0.01) {
      await releaseClaimed();
      await admin
        .from("payout_requests")
        .update({ status: "rejected", notes: "Sin saldo liberado para retirar" })
        .eq("id", payoutId);
      return reply({ error: "No tienes saldo liberado para retirar" }, 400);
    }

    await admin
      .from("payout_requests")
      .update({ amount: amountToPay, commission_ids: claimedIds })
      .eq("id", payoutId);

    // 4. Enviar a PayPal
    let paypalAuth: { token: string; base: string };
    try {
      paypalAuth = await getPayPalAccessToken();
    } catch (err) {
      // No se pudo conectar con PayPal: no se envió nada, se devuelve el saldo
      await releaseClaimed();
      await admin
        .from("payout_requests")
        .update({ status: "rejected", notes: String(err).slice(0, 400) })
        .eq("id", payoutId);
      return reply({ error: "No se pudo conectar con PayPal. Inténtalo más tarde." }, 502);
    }
    const { token, base } = paypalAuth;
    const batchId = `robloren-${payoutId.slice(0, 8)}-${Date.now()}`;

    const payoutRes = await fetch(`${base}/v1/payments/payouts`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "PayPal-Request-Id": batchId,
      },
      body: JSON.stringify({
        sender_batch_header: {
          sender_batch_id: batchId,
          recipient_type: "EMAIL",
          email_subject: "Has recibido un pago de RobLoren",
          email_message:
            "Tu retiro de ganancias en RobLoren se ha procesado. ¡Gracias por vender en la plataforma!",
        },
        items: [
          {
            recipient_type: "EMAIL",
            amount: { value: amountToPay.toFixed(2), currency: "USD" },
            receiver: payout.paypal_email,
            note: "Retiro de ganancias RobLoren",
            sender_item_id: payoutId,
            recipient_wallet: "PAYPAL",
          },
        ],
      }),
    });

    const payoutJson = await payoutRes.json();

    // 5. Respuesta de PayPal
    if (!payoutRes.ok) {
      // PayPal no envió nada: se devuelve el saldo y se puede pedir otra vez
      await releaseClaimed();
      await admin
        .from("payout_requests")
        .update({
          status: "rejected",
          notes: `PayPal error: ${JSON.stringify(payoutJson).slice(0, 400)}`,
        })
        .eq("id", payoutId);

      return reply({ error: "PayPal rechazó el retiro", details: payoutJson }, 502);
    }

    const batchStatus = String(payoutJson?.batch_header?.batch_status || "");
    const paypalBatchId = payoutJson?.batch_header?.payout_batch_id;

    if (batchStatus === "SUCCESS") {
      await admin
        .from("payout_requests")
        .update({
          status: "paid",
          paid_at: new Date().toISOString(),
          notes: `paypal_batch_id=${paypalBatchId}; status=SUCCESS`,
        })
        .eq("id", payoutId);

      await admin
        .from("commissions")
        .update({ status: "paid" })
        .in("id", claimedIds);
    } else {
      // PENDING / PROCESSING u otro: PayPal aceptó el envío. Queda en proceso
      // con las comisiones reservadas para no pagar dos veces.
      await admin
        .from("payout_requests")
        .update({
          status: "processing",
          notes: `paypal_batch_id=${paypalBatchId}; status=${batchStatus}`,
        })
        .eq("id", payoutId);
    }

    return reply({
      ok: true,
      batch_status: batchStatus,
      payout_batch_id: paypalBatchId,
      amount_paid: amountToPay,
    });
  } catch (err) {
    console.error(err);
    return reply({ error: err instanceof Error ? err.message : "Error interno" }, 500);
  }
});
