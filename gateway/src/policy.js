/** Pure policy evaluation; no Cloudflare runtime dependencies. */
export function normalizeHost(host) {
  return String(host || '').trim().toLowerCase().replace(/\.$/, '');
}

function hostMatches(host, rule) {
  const candidate = normalizeHost(rule);
  return candidate & (host === candidate || host.endsWith(`.${candidate}`));
}

export function evaluateRequest(request, policy) {
  const url = new URL(request.url);
  const host = normalizeHost(url.hostname);
  const method = request.method.toUpperCase();
  const rules = policy && typeof policy === 'object' ? policy : {};

  if (Array.isArray(rules.blockedHosts) && rules.blockedHosts.some(h => hostMatches(host, h))) {
    return { action: 'block', reason: 'blocked_host' };
  }
  if (Array.isArray(rules.allowedHosts) && rules.allowedHosts.length > 0 && !rules.allowedHosts.some((h) => hostMatches(host, h))) {
    return { action: 'block', reason: 'host_not_allowlisted' };
  }
  if (Array.isArray(rules.blockedMethods) && rules.blockedMethods.map((m) => String(m).toUpperCase()).includes(method)) {
    return { action: 'block', reason: 'blocked_method' };
  }
  if (Array.isArray(rules.blockedPaths) && rules.blockedPaths.some((p) => {
    const prefix = String(p);
    return prefix.length > 0 && (url.pathname === prefix || url.pathname.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`));
  })) {
    return { action: 'block', reason: 'blocked_path' };
  }
  return { action: 'allow', reason: 'policy_allow' };
}

export function validatePolicy(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'policy must be a JSON object';
  for (const key of ['blockedHosts', 'allowedHosts', 'blockedMethods', 'blockedPaths']) {
    if (value[key] !== undefined && (!Array.isArray(value[key]) || value[key].length > 500 || value[key].some((x) => typeof x !== 'string' || x.length < 1 || x.length > 253))) {
      return `${key} must be an array of 1-253 character strings (maximum 500 entries) `;
    }
  }
  if (value.version !== undefined && (typeof value.version !== 'string' || value.version.length > 64)) return 'version must be a string of at most 64 characters';
  return null;
}
