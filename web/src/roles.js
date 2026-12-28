// Page role (server/roles.js): a page can hold assembly steps, decal numbers, both or neither.
export const hasRole = (role, kind) => role === kind || (role === 'both' && kind !== 'other');
// the role after switching one kind on or off; kind 'other' clears both
export function withRole(role, kind, on) {
  if (kind === 'other') return on ? 'other' : role;
  const a = kind === 'assembly' ? on : hasRole(role, 'assembly');
  const d = kind === 'decal' ? on : hasRole(role, 'decal');
  return a && d ? 'both' : a ? 'assembly' : d ? 'decal' : 'other';
}
export const ROLE_LABEL = { assembly: '조립', decal: '데칼', both: '조립 · 데칼', other: '' };
