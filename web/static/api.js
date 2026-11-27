/* Calls to the Honey Watch API from the site's pages. Errors carry the server's message. */
export async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch (err) { /* no JSON body */ }
  if (!res.ok) {
    const error = new Error((data && typeof data.detail === 'string' && data.detail) || `Erreur ${res.status}`);
    error.status = res.status;
    throw error;
  }
  return data;
}

export const $ = (id) => document.getElementById(id);

export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
