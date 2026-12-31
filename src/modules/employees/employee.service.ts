import { randomBytes } from 'crypto';
import { planOf } from '../../common/plans';
import { companyIdOf, isAdminRole, isCeoOrFounder, isCompanyAdmin, isPlatformEmail } from '../../common/platform';
import { BadRequestException, Injectable, ConflictException, ForbiddenException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Employee } from './employee.entity';
import { CreateEmployeeDto, UpdateEmployeeDto } from './dto/employee.dto';

import { UserService } from '../users/user.service';

import { Company } from '../companies/company.entity';
import { EmployeePrivateDetails, HrSettings } from '../hr/hr.entities';
import { Department } from '../departments/department.entity';
import { Designation } from '../designations/designation.entity';
import { EventEmitter2 } from '@nestjs/event-emitter';

/**
 * Roles only a company admin may hand out: they approve pay, run HR or carry
 * company-wide "manage" rights.
 */
const ADMIN_ONLY_ROLE_NAMES = [
  'admin', 'super admin', 'ceo', 'founder', 'ceo & founder', 'co-founder', 'cofounder',
  'hr', 'hr manager', 'hr admin', 'finance', 'finance manager', 'cfo', 'owner',
];

/** Employee statuses the app knows (compared without case, spaces, - or _). */
const KNOWN_STATUSES = [
  'active', 'pending', 'probation', 'onleave', 'noticeperiod', 'suspended',
  'inactive', 'terminated', 'resigned', 'left',
];
/** Statuses that mean the person no longer works here: their login ends. */
const EXITED_STATUSES = ['inactive', 'terminated', 'resigned', 'left'];
const statusKey = (s?: string | null) => String(s || '').toLowerCase().replace(/[-_\s]/g, '');

export function isAdminOnlyRole(role: { name?: string; isAdmin?: boolean; permissions?: { action?: string; resource?: string }[] }) {
  const name = String(role?.name || '').trim().toLowerCase();
  if (ADMIN_ONLY_ROLE_NAMES.includes(name)) return true;
  // A role with the "Admin role" tick makes its holder a company admin.
  if (role?.isAdmin === true) return true;
  return (role?.permissions || []).some(
    (p) => String(p?.action || '').toLowerCase() === 'manage' || String(p?.resource || '').toLowerCase() === 'all',
  );
}

@Injectable()
export class EmployeeService {
  constructor(
    @InjectRepository(Employee)
    private employeeRepository: Repository<Employee>,
    @InjectRepository(Company)
    private companyRepository: Repository<Company>,
    @InjectRepository(HrSettings)
    private hrSettingsRepository: Repository<HrSettings>,
    private userService: UserService,
    private eventEmitter: EventEmitter2,
  ) { }

  async create(
    createEmployeeDto: CreateEmployeeDto & { roleIds?: string[]; permissionIds?: string[] },
  ): Promise<Employee> {
    let userId = createEmployeeDto.userId;
    const { roleIds, permissionIds, ...dto } = createEmployeeDto;

    const employeeCodeUpper = dto.employeeCode ? dto.employeeCode.toUpperCase() : null;
    if (!employeeCodeUpper) {
      throw new ConflictException('Employee Code is required.');
    }

    const roleLabel = (dto.role || '').trim().toUpperCase();
    if (['ADMIN', 'ADMINISTRATION', 'SUPER ADMIN', 'SUPERADMIN'].includes(roleLabel)) {
      throw new ConflictException(
        'Admin or Administration accounts cannot be added as employees.',
      );
    }
    if (employeeCodeUpper.startsWith('ADM-')) {
      throw new ConflictException(
        'Admin accounts cannot be added as employees.',
      );
    }

    // 🔥 Parallelize independent initial queries
    const [existingCode, company, employeeRole] = await Promise.all([
      this.employeeRepository.findOne({
        where: { companyId: createEmployeeDto.companyId, employeeCode: employeeCodeUpper }
      }),
      this.companyRepository.findOne({
        where: { id: createEmployeeDto.companyId }
      }),
      (roleIds && roleIds.length > 0) ? this.userService.findRoleByName('Employee', createEmployeeDto.companyId) : Promise.resolve(null)
    ]);

    if (existingCode) {
      throw new ConflictException(`Employee ID "${employeeCodeUpper}" is already in use.`);
    }

    // Package limit on how many active people a company can have.
    if (company) {
      const plan = planOf((company as any).plan);
      if (plan.maxEmployees != null) {
        const active = await this.countActiveByCompany(company.id);
        if (active >= plan.maxEmployees) {
          throw new ForbiddenException(
            `The ${plan.name} package allows up to ${plan.maxEmployees} active employees. Upgrade the package on the Subscription page to add more.`,
          );
        }
      }
    }

    let userObj: any = null;
    // Password to put in the welcome email: only for a login made here.
    let welcomePassword: string | undefined;

    if (!userId && createEmployeeDto.email) {
      userObj = await this.userService.findByEmail(createEmployeeDto.email);
      if (userObj) {
        // Check if this user is already an employee in the same company
        const existingEmployee = await this.employeeRepository.findOne({
          where: { userId: userObj.id, companyId: createEmployeeDto.companyId },
        });
        if (existingEmployee) {
          throw new ConflictException(
            `An employee with the email "${createEmployeeDto.email}" already exists in this company.`,
          );
        }
        userId = userObj.id;
        // Hired again after leaving another company: their login works again.
        if (userObj.isActive === false) {
          userObj.isActive = true;
          await this.userService.saveUser(userObj);
        }
      } else {
        if (isPlatformEmail(createEmployeeDto.email)) {
          throw new BadRequestException('This email cannot be used. Please choose another one.');
        }
        userObj = await this.userService.create({
          email: createEmployeeDto.email,
          password: (welcomePassword = createEmployeeDto.password || randomBytes(9).toString('base64url')),
          firstName: createEmployeeDto.firstName,
          lastName: createEmployeeDto.lastName,
          phone: createEmployeeDto.phone,
          companyId: createEmployeeDto.companyId,
          avatar: createEmployeeDto.avatar,
          isActive: true,
        });
        userId = userObj.id;
      }
    }

    if (!userId) {
      throw new Error('User ID is required or sufficient details to create a user');
    }

    if (!userObj) {
      userObj = await this.userService.findById(userId);
    }

    // Assign Roles and Permissions in parallel
    const hasRoles = roleIds && roleIds.length > 0;
    const hasPerms = permissionIds && permissionIds.length > 0;
    if (userObj && (hasRoles || hasPerms)) {
      const fetchRoles = async () => {
        if (!hasRoles) return null;
        const finalRoleIds = [...roleIds];
        if (employeeRole && !finalRoleIds.includes(employeeRole.id)) {
          finalRoleIds.push(employeeRole.id);
        }
        return this.userService.findRolesByIds(finalRoleIds, (dto as any).companyId || null);
      };

      const fetchPerms = async () => {
        if (!hasPerms) return null;
        return this.userService.findPermissionsByIds(permissionIds);
      };

      const [roles, perms] = await Promise.all([fetchRoles(), fetchPerms()]);

      // Added to what they have: the same login may already work for another company.
      const merge = (have: any[] = [], add: any[]) => [
        ...have,
        ...add.filter((item) => !have.some((h) => h.id === item.id)),
      ];
      if (roles) userObj.roles = merge(userObj.roles, roles);
      if (perms) userObj.permissions = merge(userObj.permissions, perms);

      await this.userService.saveUser(userObj);
    } else if (!hasRoles && !hasPerms) {
      // Default to Employee role if no roles/permissions provided
      await this.userService.assignRole(userId, 'Employee', dto.companyId || null);
    }

    if (dto.departmentId === '') (dto as any).departmentId = null;
    if (dto.designationId === '') (dto as any).designationId = null;
    if (dto.status !== undefined) (dto as any).status = this.checkedStatus(dto.status);
    await this.assertOwnTeamAndTitle(dto.companyId, dto.departmentId, dto.designationId);

    const employee = this.employeeRepository.create({
      ...dto,
      userId,
      employeeCode: employeeCodeUpper,
    });

    const savedEmployee = await this.employeeRepository.save(employee);

    // 🔥 Dispatch real-time notification & unified welcome email in background
    try {
      this.eventEmitter.emit('employee.created', {
        employeeId: savedEmployee.id,
        userId: userId,
        email: createEmployeeDto.email,
        firstName: createEmployeeDto.firstName,
        lastName: createEmployeeDto.lastName,
        companyId: savedEmployee.companyId,
        companyName: company?.name || 'Difmo',
        password: welcomePassword,
      });
    } catch (err) {
      console.error('[EmployeeService] Failed to emit employee.created event:', err.message);
    }

    return savedEmployee;
  }

  // Cheap COUNT for dashboards — avoids hydrating every employee row
  async countByCompany(companyId: string): Promise<number> {
    return this.employeeRepository.count({ where: { companyId } });
  }

  // Count active employees (not soft-deleted, status = active)
  async countActiveByCompany(companyId: string): Promise<number> {
    return this.employeeRepository
      .createQueryBuilder('employee')
      .where('employee.companyId = :companyId', { companyId })
      .andWhere('employee.isDeleted = :isDeleted', { isDeleted: false })
      .andWhere('LOWER(employee.status) = :status', { status: 'active' })
      .getCount();
  }

  /**
   * Package limit on active people, checked when someone is made active again
   * (create checks it the same way for new people).
   */
  private async assertSeatFree(companyId: string | null | undefined): Promise<void> {
    if (!companyId) return;
    const company = await this.companyRepository.findOne({ where: { id: companyId } });
    if (!company) return;
    const plan = planOf((company as any).plan);
    if (plan.maxEmployees == null) return;
    const active = await this.countActiveByCompany(company.id);
    if (active >= plan.maxEmployees) {
      throw new ForbiddenException(
        `The ${plan.name} package allows up to ${plan.maxEmployees} active employees. Upgrade the package on the Subscription page to make this person active again.`,
      );
    }
  }

  // Count former/inactive employees
  async countFormerByCompany(companyId: string): Promise<number> {
    const total = await this.countByCompany(companyId);
    const active = await this.countActiveByCompany(companyId);
    return Math.max(0, total - active);
  }

  /**
   * Only an admin may end or change the status of an admin's record, and
   * nobody changes their own (that would lock them out, or back in).
   */
  async assertMayChangeStatus(actor: any, target: Employee): Promise<void> {
    if (isCompanyAdmin(actor)) {
      if (target.userId && target.userId === actor?.id) {
        throw new ForbiddenException('You cannot change the status of your own record.');
      }
      return;
    }
    if (target.userId && target.userId === actor?.id) {
      throw new ForbiddenException('You cannot change the status of your own record.');
    }
    const targetUser = target.userId ? await this.userService.findById(target.userId) : null;
    if (targetUser && isCompanyAdmin(targetUser)) {
      throw new ForbiddenException("Only an admin can change an admin's status or remove them.");
    }
  }

  /** The next unused code with this prefix in the company, e.g. INV-1001. */
  async nextFreeCode(companyId: string, prefix: string): Promise<string> {
    const rows = await this.employeeRepository
      .createQueryBuilder('e')
      .select('e.employeeCode', 'code')
      .where('e.companyId = :companyId', { companyId })
      .andWhere('e.employeeCode LIKE :p', { p: `${prefix}%` })
      .getRawMany();
    const used = rows.map((r) => Number(String(r.code).slice(prefix.length))).filter((n) => Number.isFinite(n));
    return `${prefix}${Math.max(1000, ...used) + 1}`;
  }

  /** Personal email from the HR private details, if any. */
  async personalEmailOf(employeeId: string): Promise<string | null> {
    const row = await this.employeeRepository.manager.findOne(EmployeePrivateDetails, { where: { employeeId } });
    return (row as any)?.personalEmail || null;
  }

  /** A status the app knows, or a clear error. Keeps the spelling it was sent in. */
  checkedStatus(status: any): string {
    const value = String(status ?? '').trim();
    if (!KNOWN_STATUSES.includes(statusKey(value))) {
      throw new BadRequestException(`Unknown status "${value}". Use one of: active, probation, on leave, notice period, suspended, inactive, terminated, resigned, left.`);
    }
    return value;
  }

  /** The department and designation must be the same company's. */
  async assertOwnTeamAndTitle(companyId?: string | null, departmentId?: string | null, designationId?: string | null) {
    const manager = this.employeeRepository.manager;
    if (departmentId) {
      const dep = await manager.findOne(Department, { where: { id: departmentId } });
      if (!dep || (dep.companyId && dep.companyId !== companyId)) throw new BadRequestException('Department not found in this company');
    }
    if (designationId) {
      const des = await manager.findOne(Designation, { where: { id: designationId } });
      if (!des || (des.companyId && des.companyId !== companyId)) throw new BadRequestException('Designation not found in this company');
    }
  }

  async findAll(filters?: any): Promise<Employee[]> {
    const query = this.employeeRepository
      .createQueryBuilder('employee')
      .where('employee.isDeleted = :isDeleted', { isDeleted: false })
      .leftJoinAndSelect('employee.user', 'user')
      .leftJoinAndSelect('user.roles', 'roles')
      .leftJoinAndSelect('user.permissions', 'permissions')
      .leftJoinAndSelect('employee.company', 'company')
      .leftJoinAndSelect('employee.department', 'department')
      .leftJoinAndSelect('employee.designation', 'designation')
      .leftJoinAndSelect('employee.leaves', 'leaves', "leaves.status = 'APPROVED' AND leaves.startDate <= :today AND leaves.endDate >= :today", { today: new Date(new Date().getTime() + (5.5 * 60 * 60 * 1000)).toISOString().split('T')[0] });

    // Each role's full permission list multiplies the rows; only on request.
    if (['1', 'true', true].includes(filters?.withPermissions)) {
      query.leftJoinAndSelect('roles.permissions', 'rolePermissions');
    }

    const includeInactive =
      filters?.includeInactive === true ||
      filters?.includeInactive === 'true' ||
      filters?.includeInactive === '1';
    if (filters?.companyId) {
      query.andWhere('employee.companyId = :companyId', {
        companyId: filters.companyId,
      });
    }

    if (filters?.userId) {
      query.andWhere('employee.userId = :userId', { userId: filters.userId });
    }

    if (filters?.department) {
      query.andWhere('employee.departmentId = :departmentId', {
        departmentId: filters.department,
      });
    }

    const requestedStatus = filters?.status ? String(filters.status).toLowerCase() : '';
    // Lists omit inactive and terminated people unless a status is asked for.
    // A direct userId lookup still returns that person.
    const normalizedStatus = requestedStatus.replace(/[-_\s]/g, '');
    if (requestedStatus && requestedStatus !== 'all') {
      query.andWhere(
        "REPLACE(REPLACE(REPLACE(LOWER(employee.status), '-', ''), '_', ''), ' ', '') = :status",
        { status: normalizedStatus },
      );
    } else if (requestedStatus !== 'all' && !includeInactive && !filters?.userId) {
      query.andWhere(
        "REPLACE(REPLACE(REPLACE(LOWER(COALESCE(employee.status, 'active')), '-', ''), '_', ''), ' ', '') NOT IN (:...hiddenStatuses)",
        { hiddenStatuses: ['inactive', 'terminated', 'resigned', 'left'] },
      );
      query.andWhere('(user.id IS NULL OR user.isActive = :userActive)', { userActive: true });
    }

    if (filters?.excludeInterns === 'true' || filters?.excludeInterns === true) {
      query.andWhere(
        '(employee.employmentType IS NULL OR LOWER(employee.employmentType) != :internType) AND (designation.id IS NULL OR LOWER(designation.name) NOT LIKE :internLike)',
        { internType: 'intern', internLike: '%intern%' }
      );
    }

    if (filters?.employmentType) {
      query.andWhere('employee.employmentType = :employmentType', {
        employmentType: filters.employmentType,
      });
    }

    if (filters?.branch) {
      query.andWhere('employee.branch = :branch', { branch: filters.branch });
    }

    if (filters?.roleName) {
      query.andWhere('UPPER(roles.name) = :roleName', { roleName: filters.roleName.toUpperCase() });
    }

    if (filters?.search) {
      query.andWhere(
        '(user.firstName LIKE :search OR user.lastName LIKE :search OR user.email LIKE :search OR employee.role LIKE :search)',
        { search: `%${filters.search}%` },
      );
    }


    let results = await query.getMany();

    // Admins / Administration are workspace owners — never list them as employees
    // (still allow self-lookup via userId, or includeAdmins=true).
    const includeAdmins =
      filters?.includeAdmins === true ||
      filters?.includeAdmins === 'true' ||
      !!filters?.userId;
    if (!includeAdmins) {
      results = results.filter((employee) => !this.isAdminOrAdministration(employee));
    }


    return results;
  }

  async findOne(id: string): Promise<Employee | null> {
    return this.employeeRepository.findOne({
      where: { id },
      relations: [
        'user',
        'user.roles',
        'user.roles.permissions',
        'user.permissions',
        'company',
        'department',
        'designation',
      ],
    });
  }

  /**
   * Managers and HR may add and edit people, but only an admin can make someone
   * an admin, hand out extra permissions, or touch an admin's own login.
   * Otherwise editing people would be a way to promote yourself.
   */
  async assertMayGrant(
    actor: any,
    dto: { roleIds?: string[]; permissionIds?: string[]; email?: string; password?: string },
    target?: Employee | null,
  ): Promise<void> {
    if (isCompanyAdmin(actor)) return;
    const targetUser = target?.userId ? await this.userService.findById(target.userId) : null;
    const newOnes = (ids: string[] | undefined, have: { id: string }[] | undefined) =>
      (ids || []).filter((id) => !(have || []).some((h) => h.id === id));

    const addedRoleIds = newOnes(dto.roleIds, targetUser?.roles);
    const addedPermIds = newOnes(dto.permissionIds, targetUser?.permissions);
    // Nobody but an admin changes their own access.
    if (targetUser && targetUser.id === actor?.id && (addedRoleIds.length || addedPermIds.length)) {
      throw new ForbiddenException('You cannot give yourself roles or permissions. Ask an admin.');
    }
    const addedRoles = await this.userService.findRolesByIds(addedRoleIds);
    const blocked = addedRoles.find((r) => isAdminOnlyRole(r));
    if (blocked) {
      throw new ForbiddenException(`Only an admin can give someone the ${blocked.name} role.`);
    }
    if (addedPermIds.length) {
      throw new ForbiddenException('Only an admin can give extra permissions.');
    }

    if (!targetUser || !isCompanyAdmin(targetUser) || targetUser.id === actor.id) return;
    const emailChanged = dto.email && dto.email.trim().toLowerCase() !== targetUser.email.toLowerCase();
    const adminRemoved =
      dto.roleIds &&
      targetUser.roles.some((r) => isAdminRole(r, target?.companyId) && !dto.roleIds!.includes(r.id));
    if (dto.password || emailChanged || adminRemoved) {
      throw new ForbiddenException("Only an admin can change another admin's login or role.");
    }
  }

  /**
   * With "CEO/Founder must approve promotions" on (the default), a salary or
   * designation change goes through POST /hr/promotions, not a direct edit.
   * CEO/Founder (the approvers) may still change it directly, and so may a
   * company admin while "admin bypasses promotion approval" is on.
   */
  async assertPayChangeAllowed(
    actor: any,
    target: Employee,
    dto: { salary?: any; designationId?: any },
  ): Promise<void> {
    const salaryChanged =
      dto.salary !== undefined && String(dto.salary ?? '') !== String(target.salary ?? '');
    const designationChanged =
      dto.designationId !== undefined && (dto.designationId || null) !== (target.designationId || null);
    if (!salaryChanged && !designationChanged) return;
    if (isCeoOrFounder(actor)) return;
    const companyId = target.companyId || companyIdOf(actor);
    const row = companyId ? await this.hrSettingsRepository.findOne({ where: { companyId } }) : null;
    // Same default as DEFAULT_HR_SETTINGS.promotionRequiresApproval in hr.common.
    const needsApproval = row?.settings?.promotionRequiresApproval ?? true;
    // A company admin may change it directly too, unless the company turned that off
    // (DEFAULT_HR_SETTINGS.adminBypassesPromotionApproval, default on).
    const adminBypass = row?.settings?.adminBypassesPromotionApproval ?? true;
    if (needsApproval && adminBypass && isCompanyAdmin(actor)) return;
    if (needsApproval) {
      throw new ForbiddenException(
        'Salary and designation changes need CEO / Founder approval. Send a promotion request instead.',
      );
    }
  }

  async findByUserId(userId: string): Promise<Employee | null> {
    return this.employeeRepository.findOne({
      where: { userId },
      relations: ['user', 'company', 'department'],
    });
  }

  async update(
    id: string,
    updateEmployeeDto: UpdateEmployeeDto & {
      roleIds?: string[];
      permissionIds?: string[];
      email?: string;
      phone?: string;
    },
    actor?: any,
  ): Promise<Employee | null> {
    try {
      const employee = await this.findOne(id);
      if (!employee) {
        return null;
      }
      if (updateEmployeeDto.status !== undefined) {
        updateEmployeeDto.status = this.checkedStatus(updateEmployeeDto.status);
      }
      const nextDept = updateEmployeeDto.departmentId !== undefined ? updateEmployeeDto.departmentId || null : null;
      const nextDesig = updateEmployeeDto.designationId !== undefined ? updateEmployeeDto.designationId || null : null;
      await this.assertOwnTeamAndTitle(
        employee.companyId,
        nextDept !== employee.departmentId ? nextDept : null,
        nextDesig !== employee.designationId ? nextDesig : null,
      );

      const firstName = updateEmployeeDto.firstName;
      const lastName = updateEmployeeDto.lastName;
      const email = updateEmployeeDto.email?.trim().toLowerCase();
      const phone = updateEmployeeDto.phone;
      const roleIds = updateEmployeeDto.roleIds;
      const permissionIds = updateEmployeeDto.permissionIds;

      // EXPLICITLY pick only Employee entity fields
      const employeeUpdate: any = {};
      const validFields = [
        'employeeCode',
        'companyId',
        'departmentId',
        'designationId',
        'role',
        'hireDate',
        'dateOfBirth',
        'salary',
        'manager',
        'branch',
        'employmentType',
        'status',
        'address',
        'emergencyContact',
        'emergencyPhone',
        'skills',
        'avatar',
        'documents',
        'startTime',
        'endTime',
        'checkInTime',
        'workFromHome',
        'employeeType',
      ];

      validFields.forEach((field) => {
        if (updateEmployeeDto[field] !== undefined) {
          if ((field === 'departmentId' || field === 'designationId') && updateEmployeeDto[field] === '') {
            employeeUpdate[field] = null;
          } else {
            employeeUpdate[field] = updateEmployeeDto[field];
          }
        }
      });

      // Made active again: the package must have room.
      if (
        employeeUpdate.status !== undefined &&
        statusKey(employeeUpdate.status) === 'active' &&
        statusKey(employee.status) !== 'active'
      ) {
        await this.assertSeatFree(employeeUpdate.companyId || employee.companyId);
      }

      // A new login email: free, and not a login this person also uses at another company.
      if (email && employee.userId && email !== String(employee.user?.email || '').toLowerCase()) {
        const taken = await this.userService.findByEmail(email);
        if (taken && taken.id !== employee.userId) {
          throw new ConflictException(`The email "${email}" is already used by another account.`);
        }
        const elsewhere = await this.employeeRepository
          .createQueryBuilder('e')
          .where('e.userId = :uid', { uid: employee.userId })
          .andWhere('e.companyId != :cid', { cid: employee.companyId })
          .andWhere('e.isDeleted = false')
          .getCount();
        if (elsewhere) {
          throw new ForbiddenException('This login is also used at another company. The person must change their email themselves.');
        }
      }

      if (
        firstName ||
        lastName ||
        email ||
        phone ||
        updateEmployeeDto.avatar ||
        roleIds !== undefined ||
        permissionIds !== undefined
      ) {
        if (employee.userId) {
          const userUpdate: any = {};
          if (firstName) userUpdate.firstName = firstName;
          if (lastName) userUpdate.lastName = lastName;
          if (email) userUpdate.email = email;
          if (phone) userUpdate.phone = phone;
          if (updateEmployeeDto.avatar) {
            userUpdate.avatar = updateEmployeeDto.avatar;
          }

          const user = await this.userService.update(
            employee.userId,
            userUpdate,
          );

          let isRolesChanged = false;
          if (roleIds) {
            // ENSURE "Employee" role is always assigned (Real-World RBAC Logic)
            const employeeRole = await this.userService.findRoleByName('Employee', employee.companyId);
            const finalRoleIds = [...roleIds];
            if (employeeRole && !finalRoleIds.includes(employeeRole.id)) {
              finalRoleIds.push(employeeRole.id);
            }
            const oldRoleIds = employee.user?.roles?.map(r => r.id) || [];
            isRolesChanged = 
              finalRoleIds.length !== oldRoleIds.length ||
              !finalRoleIds.every(id => oldRoleIds.includes(id)) ||
              !oldRoleIds.every(id => finalRoleIds.includes(id));

            // The same login can work for other companies: keep the roles it
            // holds there. Only this company's roles are replaced here.
            const held = (user.roles?.length ? user.roles : employee.user?.roles) || [];
            const otherCompanies = held.filter(
              (r: any) => r?.companyId && employee.companyId && r.companyId !== employee.companyId,
            );
            const chosen = await this.userService.findRolesByIds(finalRoleIds, employee.companyId || null);
            user.roles = [...chosen, ...otherCompanies.filter((r: any) => !chosen.some((c) => c.id === r.id))];
          }
          if (permissionIds) {
            user.permissions = await this.userService.findPermissionsByIds(
              permissionIds,
            );
          }
          if (roleIds || permissionIds) {
            await this.userService.saveUser(user);

            // Trigger role-assignment notification if roles were changed
            if (roleIds && user.email && isRolesChanged) {
              const roleNames = user.roles.map(r => r.name);
              console.log(`[EmployeeService] Roles updated for ${user.email}. Emitting event...`);
              
              this.eventEmitter.emit('employee.roles.updated', {
                userId: user.id,
                email: user.email,
                firstName: user.firstName,
                lastName: user.lastName,
                companyId: employee.companyId || '',
                roles: roleNames,
              });
            }
          }
        }
      }

      if (updateEmployeeDto.employeeCode && employee.companyId) {
        const uppercaseCode = updateEmployeeDto.employeeCode.toUpperCase();
        if (uppercaseCode !== employee.employeeCode) {
          const existingCode = await this.employeeRepository.findOne({
            where: { companyId: employee.companyId, employeeCode: uppercaseCode }
          });
          if (existingCode) {
            throw new ConflictException(`Employee ID "${uppercaseCode}" is already in use by another employee in this company.`);
          }
          employeeUpdate.employeeCode = uppercaseCode;
        }
      }

      if (Object.keys(employeeUpdate).length) {
        await this.employeeRepository.update(id, employeeUpdate);
      }
      const saved = await this.findOne(id);

      // Salary or designation edited here: HR keeps the career history and the
      // salary structure in step (PeopleService listens).
      const before: any = {};
      const after: any = {};
      const money = (v: any) => Number(String(v ?? '0').replace(/[^\d.]/g, '')) || 0;
      if (employeeUpdate.salary !== undefined && money(employeeUpdate.salary) !== money(employee.salary)) {
        before.salary = money(employee.salary);
        after.salary = money(employeeUpdate.salary);
      }
      if (employeeUpdate.designationId !== undefined && (employeeUpdate.designationId || null) !== (employee.designationId || null)) {
        before.designation = employee.designation?.name || null;
        after.designation = saved?.designation?.name || null;
      }
      if (Object.keys(after).length) {
        this.eventEmitter.emit('employee.pay.changed', {
          employeeId: id,
          before,
          after,
          byName: actor ? [actor.firstName, actor.lastName].filter(Boolean).join(' ') || actor.email : undefined,
          actorUserId: actor?.id,
        });
      }
      if (employeeUpdate.status !== undefined && statusKey(employeeUpdate.status) !== statusKey(employee.status)) {
        await this.afterStatusChange(employee, employeeUpdate.status, actor);
      }
      return saved;
    } catch (error) {
      console.error('[EmployeeService] Update failed:', error);
      throw error;
    }
  }

  // async remove(id: string): Promise<void> {
  //   await this.employeeRepository.delete(id);
  // }

  // async remove(id: string): Promise<void> {
  //   try {
  //     const employee = await this.findOne(id);
  //     if (!employee) throw new Error('Employee not found');
  //      await this.employeeRepository.update(id, { isDeleted: true });

  //     console.log(`[EmployeeService] Employee ${id} soft-deleted`);
  //   } catch (error) {
  //     console.error('[EmployeeService] Failed to delete employee:', error);
  //     throw new Error('Failed to delete employee. Check related user/constraints.');
  //   }
  // }

  // async remove(id: string): Promise<void> {
  // try {
  //   const employee = await this.employeeRepository.findOne({
  //     where: { id, isDeleted: false },
  //   });

  //   if (!employee) throw new Error('Employee not found');

  //   await this.employeeRepository.update(id, { isDeleted: true });
  //   console.log(`[EmployeeService] Employee ${id} soft-deleted`);
  // } catch (error) {
  //   console.error('[EmployeeService] Failed to delete employee:', error);
  //   throw new Error('Failed to delete employee. Check backend logs.');
  // }
  // }

  async remove(id: string, actor?: any): Promise<void> {
    try {
      // Employee ko fetch karo without relations (safe)
      const employee = await this.employeeRepository.findOne({
        where: { id, isDeleted: false },
      });

      if (!employee) {
        throw new Error('Employee not found');
      }

      // Soft delete
      await this.employeeRepository.update(id, { isDeleted: true });
      await this.endLoginIfGone(employee.userId);
      this.eventEmitter.emit('employee.removed', {
        employeeId: id,
        userId: employee.userId,
        companyId: employee.companyId,
        actorUserId: actor?.id,
        actorName: actor ? [actor.firstName, actor.lastName].filter(Boolean).join(' ') || actor.email : undefined,
      });
    } catch (error) {
      console.error('[EmployeeService] Failed to delete employee:', error);
      throw error; // <-- ye line add karni hai
    }
  }

  /**
   * A removed employee must not keep signing in. Same rule as offboarding: the
   * login stays when they still work for another company here. Admins keep it
   * too, since an admin does not need an employee record.
   */
  private async endLoginIfGone(userId: string | null): Promise<void> {
    if (!userId) return;
    const stillEmployed = await this.employeeRepository
      .createQueryBuilder('e')
      .where('e.userId = :userId', { userId })
      .andWhere('e.isDeleted = false')
      .andWhere("LOWER(COALESCE(e.status, 'active')) NOT IN (:...gone)", { gone: ['inactive', 'terminated', 'resigned', 'left'] })
      .getCount();
    if (stillEmployed) return;
    const user = await this.userService.findById(userId);
    if (!user || isCompanyAdmin(user)) return;
    user.isActive = false;
    await this.userService.saveUser(user);
  }

  /** People on record (removed records not counted). */
  async count(companyId?: string): Promise<number> {
    const query = this.employeeRepository
      .createQueryBuilder('employee')
      .where('employee.isDeleted = :isDeleted', { isDeleted: false });

    if (companyId) {
      query.andWhere('employee.companyId = :companyId', { companyId });
    }

    return query.getCount();
  }

  // Set employee status (active/terminated)
  async setStatus(id: string, status: string, actor?: any) {
    const value = this.checkedStatus(status);
    const employee = await this.employeeRepository.findOne({ where: { id }, relations: ['user'] });
    if (!employee) throw new BadRequestException('Employee not found');
    if (statusKey(value) === 'active' && statusKey(employee.status) !== 'active') {
      await this.assertSeatFree(employee.companyId);
    }
    const result = await this.employeeRepository.update(id, { status: value });
    if (statusKey(value) !== statusKey(employee.status)) await this.afterStatusChange(employee, value, actor);
    return result;
  }

  /**
   * Leaving (inactive, terminated, resigned, left) ends the login the same way
   * removal does; coming back to active turns it on again. Admins are told.
   */
  private async afterStatusChange(employee: Employee, status: string, actor?: any) {
    const exited = EXITED_STATUSES.includes(statusKey(status));
    if (exited) {
      await this.endLoginIfGone(employee.userId);
    } else if (statusKey(status) === 'active' && employee.userId) {
      const user = await this.userService.findById(employee.userId);
      if (user && user.isActive === false) {
        user.isActive = true;
        await this.userService.saveUser(user);
      }
    }
    this.eventEmitter.emit('employee.status.changed', {
      employeeId: employee.id,
      userId: employee.userId,
      companyId: employee.companyId,
      from: employee.status || null,
      to: status,
      exited,
      actorUserId: actor?.id,
      actorName: actor ? [actor.firstName, actor.lastName].filter(Boolean).join(' ') || actor.email : undefined,
    });
  }

  /** Gives every employee of ONE company that company's Employee role. */
  async fixEmployeeRoles(companyId: string) {
    if (!companyId) throw new BadRequestException('Choose the company to fix.');
    console.log('[EmployeeService] Fixing employee roles...');
    const employees = await this.findAll({ companyId });
    let count = 0;
    let skipped = 0;

    for (const employee of employees) {
      if (employee.userId) {
        try {
          // EVERYONE should have the "Employee" role in a Real-World company
          await this.userService.assignRole(employee.userId, 'Employee', companyId);
          count++;
        } catch (e) {
          console.error(
            `[EmployeeService] Failed to assign role to user ${employee.userId}:`,
            e,
          );
        }
      }
    }
    return {
      message: `Fixed roles for ${count} employees. Skipped ${skipped} admins.`,
    };
  }
  /** The Manager role of this company (or the shared one), never another company's. */
  private async managerRoleFor(companyId: string | null | undefined) {
    const role = await this.userService.findRoleByName('Manager', companyId || null);
    if (!role || (role.companyId && role.companyId !== companyId)) return null;
    return role;
  }

  async bulkAssignManagers(employeeIds: string[]): Promise<any> {
    const results = { success: 0, failed: 0 };

    for (const id of employeeIds) {
      try {
        const employee = await this.findOne(id);
        const managerRole = employee ? await this.managerRoleFor(employee.companyId) : null;
        if (!managerRole) {
          results.failed++;
          continue;
        }
        if (employee && employee.userId) {
          // 1. Assign "Manager" role (Service already handles adding "Employee" via my recent fix)
          const user = await this.userService.findById(employee.userId);
          if (user) {
            const currentRoleIds = user.roles?.map(r => r.id) || [];
            if (!currentRoleIds.includes(managerRole.id)) {
              // Combine roles and update User entity
              const finalRoleIds = [...new Set([...currentRoleIds, managerRole.id])];

              // Use standard update method to handle both Employee string and User relation
              await this.update(id, {
                roleIds: finalRoleIds,
                role: 'Manager'
              });

              console.log(`[EmployeeService] Promoted employee ${id} to Manager role (User synced)`);
              results.success++;
            } else {
              // Even if role exists in User roles, sync the Employee string field just in case
              await this.update(id, { role: 'Manager' });
              results.success++;
            }

          }
        } else {
          console.warn(`[EmployeeService] Skipped employee ${id}: No valid userId found`);
          results.failed++;
        }
      } catch (e) {
        console.error(`[EmployeeService] Failed to assign manager role to ${id}:`, e);
        results.failed++;
      }
    }

    console.log(`[EmployeeService] Bulk Assign Results -> Success: ${results.success}, Failed: ${results.failed}`);
    return results;
  }

  async revokeManagerRole(employeeId: string): Promise<any> {
    const employee = await this.findOne(employeeId);
    if (!employee || !employee.userId) throw new Error('Employee not found');

    const user = await this.userService.findById(employee.userId);
    if (!user) throw new Error('User not found');

    const managerRole = await this.managerRoleFor(employee.companyId);
    if (!managerRole) throw new BadRequestException('This company has no Manager role');

    // 1. Remove manager role from User entity
    user.roles = user.roles.filter(r => r.id !== managerRole.id);
    await this.userService.saveUser(user);

    // 2. Sync Employee string field back to "Employee"
    employee.role = 'Employee';
    return this.employeeRepository.save(employee);
  }

  async getLastEmployeeCode(companyId: string): Promise<{ lastCode: string | null }> {
    if (!companyId) {
      return { lastCode: null };
    }
    const lastEmployee = await this.employeeRepository.findOne({
      where: { companyId },
      order: { createdAt: 'DESC' }
    });
    return { lastCode: lastEmployee?.employeeCode || null };
  }

  /** True when this row is an Admin / Administration account, not a staff employee. */
  isAdminOrAdministration(employee: Employee): boolean {
    const ADMIN_NAMES = new Set([
      'ADMIN',
      'ADMINISTRATION',
      'SUPER ADMIN',
      'SUPERADMIN',
    ]);

    const roleField = (employee.role || '').trim().toUpperCase();
    if (ADMIN_NAMES.has(roleField)) return true;

    const code = (employee.employeeCode || '').trim().toUpperCase();
    if (code.startsWith('ADM-')) return true;

    const userRoles = employee.user?.roles || [];
    return userRoles.some(
      (r) => ADMIN_NAMES.has((r.name || '').trim().toUpperCase()) || isAdminRole(r, employee.companyId),
    );
  }
}
