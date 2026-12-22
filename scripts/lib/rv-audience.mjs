export const AUDIENCES = Object.freeze(['customer', 'community', 'demo', 'beta', 'dev']);
export function normalizeAudience(value) { return AUDIENCES.includes(value) ? value : 'customer'; }
export function resolveAudience({ env = {}, command, fixed, isCanonicalCheckout = false } = {}) {
  if (fixed !== undefined) return normalizeAudience(fixed);
  if (env.RV_AUDIENCE !== undefined) return normalizeAudience(env.RV_AUDIENCE);
  return command === 'serve' && isCanonicalCheckout ? 'dev' : 'customer';
}
