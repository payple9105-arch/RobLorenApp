// Avisos discretos en pantalla, en lugar de las ventanas de alert().
const SUCCESS_WORDS = /correctamente|publicad|actualizad|enviad|añadid|gracias|listo|creada|creado|verificado|⭐/i;
const ERROR_WORDS = /no se pudo|error|no puedes|inválid|debes|escribe|elige|usa una|usa uno|muy grande|selecciona|no coinciden|falta|no tienes|al menos/i;

function getHost() {
  let host = document.getElementById("toast-host");
  if (!host) {
    host = document.createElement("div");
    host.id = "toast-host";
    host.className = "toast-host";
    host.setAttribute("role", "status");
    host.setAttribute("aria-live", "polite");
    document.body.appendChild(host);
  }
  return host;
}

export function showToast(message, type) {
  const text = String(message ?? "");
  const kind =
    type ||
    (ERROR_WORDS.test(text) ? "error" : SUCCESS_WORDS.test(text) ? "success" : "info");

  const toast = document.createElement("div");
  toast.className = `toast toast-${kind}`;

  const icon = document.createElement("span");
  icon.className = "toast-icon";
  icon.textContent = kind === "success" ? "✓" : kind === "error" ? "!" : "i";

  const body = document.createElement("div");
  body.className = "toast-text";
  body.textContent = text;

  const close = document.createElement("button");
  close.type = "button";
  close.className = "toast-close";
  close.setAttribute("aria-label", "Cerrar aviso");
  close.textContent = "×";

  toast.append(icon, body, close);
  getHost().appendChild(toast);

  const remove = () => {
    toast.classList.add("toast-out");
    window.setTimeout(() => toast.remove(), 220);
  };

  close.addEventListener("click", remove);
  window.setTimeout(remove, kind === "error" ? 7000 : 4500);
}
