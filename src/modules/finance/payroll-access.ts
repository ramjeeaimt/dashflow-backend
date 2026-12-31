import { isCompanyAdmin, isPlatformAdmin, rolesInCompany } from '../../common/platform';

/**
 * A payroll-privileged user may read the WHOLE company's payroll (all
 * employees, drafts included): a platform admin, the company's Admin, or anyone
 * whose roles in the active company (or direct permissions) give payroll
 * manage/create/update/delete (or the same on `all`). A role name alone
 * ("Manager", "HR Manager") is not enough. A plain employee who only has
 * `read payroll` sees only their own sent or paid payslips.
 */
export function isPayrollPrivileged(user: any): boolean {
  if (!user) return false;
  if (isPlatformAdmin(user) || isCompanyAdmin(user)) return true;
  const rolePerms = rolesInCompany(user).flatMap((r: any) => r?.permissions || []);
  const perms = [...(user.permissions || []), ...rolePerms];
  return perms.some(
    (p: any) =>
      (p?.resource === 'payroll' || p?.resource === 'all') &&
      ['manage', 'create', 'update', 'delete'].includes(String(p?.action || '').toLowerCase()),
  );
}
