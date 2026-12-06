export async function apiRequest(url, { method = 'GET', body } = {}) {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error(`HTTP ${res.status}`);
  }
  if (res.status === 401) {
    window.dispatchEvent(new CustomEvent('qora-auth-expired'));
  }
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

export const apiGet = (url) => apiRequest(url);
export const apiPost = (url, body = {}) => apiRequest(url, { method: 'POST', body });
export const apiPatch = (url, body = {}) => apiRequest(url, { method: 'PATCH', body });
export const apiDelete = (url) => apiRequest(url, { method: 'DELETE' });

export function fmtAgoShort(ts) {
  if (!ts) return '—';
  const diff = Math.max(0, Math.floor((Date.now() - Number(ts)) / 1000));
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)}分前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}小时前`;
  return `${Math.floor(diff / 86400)}天前`;
}
