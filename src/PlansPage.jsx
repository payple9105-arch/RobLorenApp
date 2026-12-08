import { showToast } from "./toast";
import React, { useEffect, useState } from "react";
import { supabase } from "./supabaseClient";
import PayPalCheckout from "./PayPalCheckout";

function periodLabel(planId) {
  if (planId.startsWith("weekly")) return "/semana";
  if (planId.startsWith("annual")) return "/año";
  return "/mes";
}

function periodName(planId) {
  if (planId.startsWith("weekly")) return "7 días";
  if (planId.startsWith("annual")) return "1 año";
  return "1 mes";
}

function dateText(value) {
  try {
    return new Date(value).toLocaleDateString("es", {
      day: "numeric",
      month: "long",
      year: "numeric",
    });
  } catch {
    return "";
  }
}

export default function PlansPage({ user, onPlanChanged }) {
  const [plans, setPlans] = useState([]);
  const [currentPlan, setCurrentPlan] = useState("free");
  const [expiresAt, setExpiresAt] = useState(null);
  const [loading, setLoading] = useState(true);
  const [paying, setPaying] = useState(null);
  const [verifying, setVerifying] = useState(false);

  useEffect(() => {
    const load = async () => {
      setLoading(true);

      const { data: plansData } = await supabase
        .from("plans")
        .select("*")
        .eq("is_active", true)
        .order("price", { ascending: true });

      setPlans(plansData || []);

      if (user?.id) {
        const { data: profile } = await supabase
          .from("profiles")
          .select("plan_id, plan_expires_at")
          .eq("id", user.id)
          .maybeSingle();

        const expired =
          profile?.plan_expires_at &&
          new Date(profile.plan_expires_at).getTime() < Date.now();

        setCurrentPlan(expired ? "free" : profile?.plan_id || "free");
        setExpiresAt(expired ? null : profile?.plan_expires_at || null);
      }

      setLoading(false);
    };

    load();
  }, [user]);

  const handlePaid = async (plan, details) => {
    const orderId = details?.id;
    if (!orderId) {
      showToast("No se recibió el ID del pago de PayPal.", "error");
      return;
    }

    setVerifying(true);

    try {
      const { data, error } = await supabase.functions.invoke("activate-plan", {
        body: { paypal_order_id: orderId, plan_id: plan.id },
      });

      if (error || data?.error || !data?.ok) {
        showToast(
          (data?.error || "No se pudo verificar el pago.") +
            " Si se cobró, contacta soporte con el ID: " +
            orderId,
          "error"
        );
        return;
      }

      setCurrentPlan(data.plan_id || plan.id);
      setExpiresAt(data.plan_expires_at || null);
      setPaying(null);
      onPlanChanged?.(data.plan_id || plan.id);
      showToast(`¡Plan ${plan.name} activado!`, "success");
    } catch {
      showToast(
        "No se pudo verificar el pago. Si se cobró, contacta soporte con el ID: " + orderId,
        "error"
      );
    } finally {
      setVerifying(false);
    }
  };

  if (loading) {
    return (
      <main className="page-container">
        <p style={{ textAlign: "center", marginTop: 40 }}>Cargando planes...</p>
      </main>
    );
  }

  return (
    <main className="page-container">
      <header className="page-header">
        <span className="eyebrow">PROFESIONALES</span>
        <h1>Elige tu plan</h1>
        <p>
          La comisión de tu plan se aplica a todo lo que vendes: productos de la
          tienda y servicios.
        </p>
        {currentPlan !== "free" && expiresAt && (
          <p style={{ marginTop: 8 }}>
            Tu plan actual está activo hasta el <strong>{dateText(expiresAt)}</strong>.
            Después vuelve al plan Gratis si no lo renuevas.
          </p>
        )}
      </header>

      <div
        className="services-grid"
        style={{ gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))" }}
      >
        {plans.map((plan) => {
          const isCurrent = plan.id === currentPlan;
          const isFree = Number(plan.price) <= 0;
          const canRenew = isCurrent && !isFree;

          return (
            <article
              key={plan.id}
              className="service-card"
              style={{
                border: isCurrent ? "2px solid #2563eb" : undefined,
                position: "relative",
              }}
            >
              {isCurrent && (
                <span
                  style={{
                    position: "absolute",
                    top: 12,
                    right: 12,
                    background: "#2563eb",
                    color: "#fff",
                    padding: "4px 10px",
                    borderRadius: 999,
                    fontSize: 12,
                  }}
                >
                  Actual
                </span>
              )}

              <h3 style={{ marginTop: 8 }}>{plan.name}</h3>
              <div style={{ fontSize: 28, fontWeight: 700, margin: "8px 0" }}>
                ${plan.price}
                {!isFree && (
                  <span style={{ fontSize: 14, fontWeight: 400, color: "var(--muted)" }}>
                    {periodLabel(plan.id)}
                  </span>
                )}
              </div>

              <p style={{ color: "var(--muted)", marginBottom: 12 }}>
                Comisión: <strong>{plan.commission_rate}%</strong> en ventas y servicios
              </p>

              <ul style={{ paddingLeft: 18, margin: "12px 0 20px", fontSize: 14 }}>
                {(plan.features || [])
                  .filter((f) => !/comisi/i.test(f))
                  .map((f) => (
                    <li key={f}>{f}</li>
                  ))}
                {!(plan.features || []).some((f) => /producto/i.test(f)) && (
                  <li>
                    {plan.max_products === 999
                      ? "Productos ilimitados"
                      : `Hasta ${plan.max_products} productos`}
                  </li>
                )}
                {!isFree && <li>Pago único por {periodName(plan.id)}, sin renovación automática</li>}
              </ul>

              {paying === plan.id ? (
                verifying ? (
                  <p style={{ color: "var(--muted)", textAlign: "center" }}>
                    Verificando el pago...
                  </p>
                ) : (
                  <>
                    <PayPalCheckout
                      amount={Number(plan.price)}
                      description={`Plan ${plan.name} RobLoren (${periodName(plan.id)})`}
                      customId={`plan:${plan.id}:${user?.id}`}
                      onPaid={(details) => handlePaid(plan, details)}
                    />
                    <button
                      className="button outline"
                      style={{ width: "100%", marginTop: 10 }}
                      onClick={() => setPaying(null)}
                    >
                      Cancelar
                    </button>
                  </>
                )
              ) : (
                <button
                  className={isCurrent && !canRenew ? "button outline" : "button primary"}
                  disabled={!user?.id || isFree || verifying}
                  onClick={() => setPaying(plan.id)}
                  style={{ width: "100%" }}
                >
                  {isFree
                    ? isCurrent
                      ? "Plan actual"
                      : "Incluido al vencer tu plan"
                    : canRenew
                    ? `Renovar · $${plan.price}`
                    : `Elegir plan · $${plan.price}`}
                </button>
              )}
            </article>
          );
        })}
      </div>

      <p style={{ textAlign: "center", marginTop: 32, color: "var(--muted)", fontSize: 13 }}>
        El plan se activa en cuanto PayPal confirma el pago. Si renuevas el mismo
        plan, el tiempo se suma al que te queda; si cambias de plan, el nuevo
        empieza hoy.
      </p>
    </main>
  );
}
