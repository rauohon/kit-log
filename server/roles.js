// Page role: which results a page is read for. 'both' = assembly steps and decal numbers on one page.
export const ROLES = ['decal', 'assembly', 'both', 'other'];
export const hasRole = (role, kind) => role === kind || (role === 'both' && kind !== 'other');
export const roleOf = (kinds) => {
  const [a, d] = [kinds.includes('assembly'), kinds.includes('decal')];
  return a && d ? 'both' : a ? 'assembly' : d ? 'decal' : 'other';
};
