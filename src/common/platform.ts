/**
 * Who runs the platform (all companies) versus who runs one company.
 *
 * A platform admin is one of the operator emails, or holds a role named
 * "Super Admin" that belongs to no company (a global role). A company can never
 * create, rename to, or hand out a role with that name (see AccessControl and
 * UserService.findRolesByIds), so a company admin cannot promote themselves.
 */
export const PLATFORM_ADMIN_EMAILS = ['admin@difmo.com', 'info@difmo.com', 'hello@system.com'];

export const RESERVED_ROLE_NAMES = ['super admin'];

export const isReservedRoleName = (name: any) =>
  RESERVED_ROLE_NAMES.includes(String(name || '').trim().toLowerCase());

/** These addresses run the platform, so nobody may sign up with or change to one. */
export const isPlatformEmail = (email: any) =>
  PLATFORM_ADMIN_EMAILS.includes(String(email || '').trim().toLowerCase());

export function isPlatformAdmin(user: any): boolean {
  if (!user) return false;
  const email = String(user.email || '').trim().toLowerCase();
  if (PLATFORM_ADMIN_EMAILS.includes(email)) return true;
  return (user.roles || []).some(
    (r: any) => isReservedRoleName(r?.name) && !r?.companyId && !r?.company?.id,
  );
}

/** Company admin of the user's active company (role named Admin), or a platform admin. */
export function isCompanyAdmin(user: any): boolean {
  if (isPlatformAdmin(user)) return true;
  return (user?.roles || []).some((r: any) => String(r?.name || '').trim().toLowerCase() === 'admin');
}

/** Company id the user is currently working in. */
export const companyIdOf = (user: any): string | null => user?.company?.id || user?.companyId || null;
