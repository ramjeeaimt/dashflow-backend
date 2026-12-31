/**
 * Who runs the platform (all companies) versus who runs one company.
 *
 * A platform admin is one of the operator emails, or holds a role named
 * "Super Admin" that belongs to no company (a global role). A company can never
 * create, rename to, or hand out a role with that name (see AccessControl and
 * UserService.findRolesByIds), so a company admin cannot promote themselves.
 */
const DEFAULT_PLATFORM_ADMIN_EMAILS = ['admin@difmo.com', 'info@difmo.com', 'hello@system.com'];

/**
 * The one list of operator emails. Set PLATFORM_ADMIN_EMAILS (comma-separated)
 * to replace the built-in list; use isPlatformAdmin() instead of copying it.
 */
export function platformAdminEmails(): string[] {
  // Read each time: .env is loaded after this file is first imported.
  const fromEnv = String(process.env.PLATFORM_ADMIN_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return fromEnv.length ? fromEnv : DEFAULT_PLATFORM_ADMIN_EMAILS;
}

export const RESERVED_ROLE_NAMES = ['super admin'];

export const isReservedRoleName = (name: any) =>
  RESERVED_ROLE_NAMES.includes(String(name || '').trim().toLowerCase());

/** These addresses run the platform, so nobody may sign up with or change to one. */
export const isPlatformEmail = (email: any) =>
  platformAdminEmails().includes(String(email || '').trim().toLowerCase());

export function isPlatformAdmin(user: any): boolean {
  if (!user) return false;
  const email = String(user.email || '').trim().toLowerCase();
  if (platformAdminEmails().includes(email)) return true;
  return (user.roles || []).some(
    (r: any) => isReservedRoleName(r?.name) && !r?.companyId && !r?.company?.id,
  );
}

/**
 * A role that makes its holder admin of the role's company: the role's
 * "Admin role" flag is ticked, or (older data) it is named Admin. Never the
 * reserved global Super Admin role, which isPlatformAdmin covers.
 *
 * The flag only counts for a role owned by `companyId` (when given): older
 * installs share Employee/Manager roles across companies, and one company's
 * tick must never make people in another company admins.
 */
export function isAdminRole(role: any, companyId?: string | null): boolean {
  if (!role || isReservedRoleName(role.name)) return false;
  if (String(role.name || '').trim().toLowerCase() === 'admin') return true;
  if (role.isAdmin !== true) return false;
  const owner = role.companyId ?? role.company?.id ?? null;
  if (!owner) return false; // the flag is never honoured on a global role
  return !companyId || owner === companyId;
}

/** May this role carry the admin flag? Not global, reserved or shared roles. */
export function canFlagAdmin(role: { name?: any; companyId?: any; company?: any }): boolean {
  const owner = role?.companyId ?? role?.company?.id ?? null;
  const name = String(role?.name || '').trim().toLowerCase();
  return !!owner && !isReservedRoleName(name) && !SHARED_ROLE_NAMES.includes(name);
}

/** Company admin of the user's active company (an admin role there), or a platform admin. */
export function isCompanyAdmin(user: any): boolean {
  if (isPlatformAdmin(user)) return true;
  const companyId = companyIdOf(user);
  return rolesInCompany(user, companyId).some((r: any) => isAdminRole(r, companyId));
}

/** Company id the user is currently working in. */
export const companyIdOf = (user: any): string | null => user?.company?.id || user?.companyId || null;

/** Roles handed out across companies by name (see UserService.findRolesByIds). */
export const SHARED_ROLE_NAMES = ['employee', 'manager'];

/**
 * The user's roles that count in `companyId` (default: the active company):
 * that company's own roles, global roles, and the shared Employee/Manager
 * roles. JwtStrategy already filters req.user this way; use this wherever a
 * user is loaded fresh from the database (all their companies' roles).
 */
export function rolesInCompany(user: any, companyId: string | null = companyIdOf(user)): any[] {
  const roles = Array.isArray(user?.roles) ? user.roles : [];
  if (!companyId) return roles;
  return roles.filter((role: any) => {
    const owner = role?.companyId ?? role?.company?.id ?? null;
    if (!owner || owner === companyId) return true;
    return SHARED_ROLE_NAMES.includes(String(role?.name || '').trim().toLowerCase());
  });
}

/** CEO / Founder of the active company (or a platform admin): approves promotions and pay changes. */
export const CEO_ROLE_NAMES = ['ceo', 'founder', 'ceo & founder'];
export function isCeoOrFounder(user: any): boolean {
  if (isPlatformAdmin(user)) return true;
  return rolesInCompany(user).some((r: any) =>
    CEO_ROLE_NAMES.includes(String(r?.name || '').trim().toLowerCase()),
  );
}
