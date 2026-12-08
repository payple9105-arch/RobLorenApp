const BASE = import.meta.env.BASE_URL || "/";

// Devuelve una dirección de imagen que funciona en GitHub Pages (/RobLorenApp/).
// Las fotos subidas a Supabase (https://...) se dejan igual; las rutas locales
// guardadas como "/media/archivo.jpg" se corrigen para incluir la carpeta base.
export function mediaUrl(url, fallback = "design.jpg") {
  const value = String(url || "").trim();

  if (!value) return `${BASE}media/${fallback}`;
  if (/^(https?:|data:|blob:)/i.test(value)) return value;
  if (value.startsWith(BASE)) return value;

  return `${BASE}${value.replace(/^\/+/, "")}`;
}
