import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

function money(value: number) {
  return Math.round(Number(value || 0) * 100) / 100;
}

async function getPayPalAccessToken() {
  const clientId = Deno.env.get("PAYPAL_CLIENT_ID")!;
  const clientSecret = Deno.env.get("PAYPAL_CLIENT_SECRET")!;
  const base = Deno.env.get("PAYPAL_API_BASE") || "https://api-m.paypal.com";

  const credentials = btoa(`${clientId}:${clientSecret}`);
  const res = await fetch(`${base}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${credentials}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`PayPal token error: ${res.status} ${text}`);
  }

  const data = await res.json();
  return { token: data.access_token as string, base };
}

async function fetchPayPalOrder(orderId: string) {
  const { token, base } = await getPayPalAccessToken();
  const res = await fetch(`${base}/v2/checkout/orders/${orderId}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
  });

  const data = await res.json();
  if (!res.ok) {
    throw new Error(
      `PayPal order lookup failed: ${res.status} ${JSON.stringify(data)}`
    );
  }
  return data;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;

    const authHeader = req.headers.get("Authorization") || "";
    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
    });

    const {
      data: { user },
      error: userError,
    } = await userClient.auth.getUser();

    if (userError || !user) {
      return new Response(JSON.stringify({ error: "No autorizado" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const body = await req.json();
    const paypalOrderId = String(body?.paypal_order_id || "").trim();
    const items = Array.isArray(body?.items) ? body.items : [];

    if (!paypalOrderId) {
      return new Response(JSON.stringify({ error: "Falta paypal_order_id" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (items.length === 0) {
      return new Response(JSON.stringify({ error: "No hay productos" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const admin = createClient(supabaseUrl, serviceKey);

    // -------------------------------------------------
    // 1. Idempotencia: no procesar el mismo pago dos veces
    // -------------------------------------------------
    const { data: existing } = await admin
      .from("orders")
      .select("id, status, total, product_id")
      .eq("paypal_order_id", paypalOrderId);

    if (existing && existing.length > 0) {
      return new Response(
        JSON.stringify({
          ok: true,
          message: "Pedido ya registrado",
          orders: existing,
          duplicate: true,
        }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    // Un pago de PayPal solo se puede usar una vez (planes, servicios y tienda)
    const { data: usedPayment } = await admin
      .from("payments")
      .select("kind")
      .eq("paypal_order_id", paypalOrderId)
      .maybeSingle();

    if (usedPayment) {
      return new Response(JSON.stringify({ error: "Este pago ya fue utilizado" }), {
        status: 409,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // -------------------------------------------------
    // 2. Verificar el pago real en PayPal
    //    SOLO aceptamos COMPLETED (dinero capturado)
    // -------------------------------------------------
    const paypalOrder = await fetchPayPalOrder(paypalOrderId);
    const status = String(paypalOrder?.status || "");
    const captureStatus = String(
      paypalOrder?.purchase_units?.[0]?.payments?.captures?.[0]?.status || ""
    );
    const customId = String(paypalOrder?.purchase_units?.[0]?.custom_id || "");

    if (customId && customId !== `store:${user.id}`) {
      return new Response(
        JSON.stringify({ error: "El pago no corresponde a una compra de la tienda" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    if (status !== "COMPLETED" || captureStatus !== "COMPLETED") {
      return new Response(
        JSON.stringify({
          error: "El pago de PayPal no está completado (capturado)",
          paypal_status: status,
          hint: "Solo se aceptan pagos con status COMPLETED",
        }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    // Extraer importe real pagado
    const capture =
      paypalOrder?.purchase_units?.[0]?.payments?.captures?.[0] ||
      paypalOrder?.purchase_units?.[0];

    const paidValue = Number(
      capture?.amount?.value ||
        paypalOrder?.purchase_units?.[0]?.amount?.value ||
        0
    );
    const paidCurrency = String(
      capture?.amount?.currency_code ||
        paypalOrder?.purchase_units?.[0]?.amount?.currency_code ||
        "USD"
    );

    if (paidCurrency !== "USD") {
      return new Response(
        JSON.stringify({ error: "Moneda no soportada", paidCurrency }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    // -------------------------------------------------
    // 3. Validar productos y recalcular total en servidor
    // -------------------------------------------------
    let expectedTotal = 0;
    const prepared: Array<{
      product_id: string;
      seller_id: string;
      qty: number;
      unit_price: number;
      line_total: number;
      title: string;
      has_stock_control: boolean;
    }> = [];

    for (const raw of items) {
      const productId = String(raw?.product_id || raw?.id || "");
      const qty = Math.max(1, Number(raw?.qty || 1));
      if (!productId) continue;

      const { data: product, error: productError } = await admin
        .from("products")
        .select("id, seller_id, price, stock, title")
        .eq("id", productId)
        .single();

      if (productError || !product) {
        return new Response(
          JSON.stringify({ error: `Producto no encontrado: ${productId}` }),
          {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          }
        );
      }

      if (!product.seller_id) {
        return new Response(
          JSON.stringify({ error: `Producto sin vendedor: ${productId}` }),
          {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          }
        );
      }

      // Chequeo preliminar de stock
      const hasStockControl =
        product.stock !== null && product.stock !== undefined;

      if (hasStockControl && Number(product.stock) < qty) {
        return new Response(
          JSON.stringify({
            error: `Stock insuficiente para "${product.title}"`,
          }),
          {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          }
        );
      }

      const unit = Number(product.price || 0);
      const line = money(unit * qty);
      expectedTotal += line;

      prepared.push({
        product_id: product.id,
        seller_id: product.seller_id,
        qty,
        unit_price: unit,
        line_total: line,
        title: product.title || "Producto",
        has_stock_control: hasStockControl,
      });
    }

    if (prepared.length === 0) {
      return new Response(JSON.stringify({ error: "Ningún producto válido" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const expected = money(expectedTotal);
    const paid = money(paidValue);

    // Tolerancia de 0.05 USD por redondeos
    if (Math.abs(expected - paid) > 0.05) {
      return new Response(
        JSON.stringify({
          error: "El importe de PayPal no coincide con el carrito",
          expected,
          paid,
        }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    // -------------------------------------------------
    // 4. Crear pedidos + comisiones + descontar stock
    //    (optimistic locking para evitar race conditions)
    // -------------------------------------------------
    const { error: claimError } = await admin.from("payments").insert({
      paypal_order_id: paypalOrderId,
      kind: "store",
      user_id: user.id,
      ref_id: null,
      amount: paid,
    });

    if (claimError) {
      return new Response(JSON.stringify({ error: "Este pago ya fue utilizado" }), {
        status: 409,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Comisión según el plan vigente de cada vendedor
    const rateCache = new Map<string, number>();
    const sellerRate = async (sellerId: string) => {
      if (rateCache.has(sellerId)) return rateCache.get(sellerId)!;
      const { data: profile } = await admin
        .from("profiles")
        .select("plan_id, plan_expires_at")
        .eq("id", sellerId)
        .maybeSingle();
      let planId = profile?.plan_id || "free";
      if (
        profile?.plan_expires_at &&
        new Date(profile.plan_expires_at).getTime() < Date.now()
      ) {
        planId = "free";
      }
      const { data: plan } = await admin
        .from("plans")
        .select("commission_rate")
        .eq("id", planId)
        .maybeSingle();
      const rate = Number(plan?.commission_rate ?? 12);
      rateCache.set(sellerId, rate);
      return rate;
    };

    const createdOrders = [];
    const warnings: string[] = [];

    for (const line of prepared) {
      // --- Descontar stock de forma segura ---
      if (line.has_stock_control) {
        // Leer stock actual
        const { data: current } = await admin
          .from("products")
          .select("stock")
          .eq("id", line.product_id)
          .single();

        if (!current || current.stock === null || current.stock === undefined) {
          warnings.push(`No se pudo verificar stock de ${line.title}`);
          continue;
        }

        const currentStock = Number(current.stock);
        if (currentStock < line.qty) {
          warnings.push(`Stock insuficiente para ${line.title}`);
          continue;
        }

        const newStock = currentStock - line.qty;

        // Optimistic locking: solo actualiza si el stock sigue siendo el mismo
        const { data: updated, error: stockError } = await admin
          .from("products")
          .update({ stock: newStock })
          .eq("id", line.product_id)
          .eq("stock", currentStock) // clave para evitar race condition
          .select("id")
          .maybeSingle();

        if (stockError || !updated) {
          warnings.push(
            `No se pudo descontar stock de ${line.title} (posible compra simultánea)`
          );
          continue;
        }
      }

      // --- Crear pedido ---
      const rate = await sellerRate(line.seller_id);
      const commissionAmount = money(line.line_total * (rate / 100));

      const { data: order, error: orderError } = await admin
        .from("orders")
        .insert({
          buyer_id: user.id,
          seller_id: line.seller_id,
          product_id: line.product_id,
          amount: line.line_total,
          total: line.line_total,
          status: "paid",
          paypal_order_id: paypalOrderId,
        })
        .select()
        .single();

      if (orderError) {
        if (
          String(orderError.message || "")
            .toLowerCase()
            .includes("duplicate")
        ) {
          // Carrera de idempotencia → ignorar
          continue;
        }
        warnings.push(
          `Error al crear pedido de ${line.title}: ${orderError.message}`
        );
        continue;
      }

      createdOrders.push(order);

      // --- Crear comisión ---
      const { error: commissionError } = await admin.from("commissions").insert({
        order_id: order.id,
        seller_id: line.seller_id,
        product_id: line.product_id,
        amount: line.line_total,
        commission_amount: commissionAmount,
        commission_rate: rate,
        status: "pending",
      });

      if (commissionError) {
        console.error("Commission insert failed:", commissionError);
        warnings.push(
          `Pedido ${order.id} creado, pero falló la comisión: ${commissionError.message}`
        );
      }
    }

    // Si no se creó ningún pedido, devolver error
    if (createdOrders.length === 0) {
      return new Response(
        JSON.stringify({
          error: "No se pudo registrar ningún pedido",
          details: warnings,
        }),
        {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        }
      );
    }

    return new Response(
      JSON.stringify({
        ok: true,
        orders: createdOrders,
        paypal_status: status,
        paid,
        expected,
        warnings: warnings.length > 0 ? warnings : undefined,
      }),
      {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }
    );
  } catch (err) {
    console.error(err);
    return new Response(
      JSON.stringify({
        error: err instanceof Error ? err.message : "Error interno",
      }),
      {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }
    );
  }
});
