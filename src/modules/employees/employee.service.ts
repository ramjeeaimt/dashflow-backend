import { planOf } from '../../common/plans';
import { isCompanyAdmin, isPlatformEmail } from '../../common/platform';
import { BadRequestException, Injectable, ConflictException, ForbiddenException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Employee } from './employee.entity';
import { CreateEmployeeDto, UpdateEmployeeDto } from './dto/employee.dto';

import { UserService } from '../users/user.service';

import { Company } from '../companies/company.entity';
import { EventEmitter2 } from '@nestjs/event-emitter';

@Injectable()
export class EmployeeService {
  constructor(
    @InjectRepository(Employee)
    private employeeRepository: Repository<Employee>,
    @InjectRepository(Company)
    private companyRepository: Repository<Company>,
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
          password: createEmployeeDto.password || 'welcome123',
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
      await this.userService.assignRole(userId, 'Employee');
    }

    if (dto.departmentId === '') (dto as any).departmentId = null;
    if (dto.designationId === '') (dto as any).designationId = null;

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
        password: createEmployeeDto.password,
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

  // Count former/inactive employees
  async countFormerByCompany(companyId: string): Promise<number> {
    const total = await this.countByCompany(companyId);
    const active = await this.countActiveByCompany(companyId);
    return Math.max(0, total - active);
  }

  async findAll(filters?: any): Promise<Employee[]> {
    console.log(
      '[EmployeeService] findAll called with filters:',
      JSON.stringify(filters),
    );

    // const query = this.employeeRepository
    //   .createQueryBuilder('employee')
    //   .leftJoinAndSelect('employee.user', 'user')
    //   .leftJoinAndSelect('user.roles', 'roles')
    //   .leftJoinAndSelect('employee.company', 'company')
    //   .leftJoinAndSelect('employee.department', 'department')
    //   .leftJoinAndSelect('employee.designation', 'designation');

    // ... rest of filters

    const query = this.employeeRepository
      .createQueryBuilder('employee')
      .where('employee.isDeleted = :isDeleted', { isDeleted: false })
      .leftJoinAndSelect('employee.user', 'user')
      .leftJoinAndSelect('user.roles', 'roles')
      .leftJoinAndSelect('user.permissions', 'permissions')
      .leftJoinAndSelect('roles.permissions', 'rolePermissions')
      .leftJoinAndSelect('employee.company', 'company')
      .leftJoinAndSelect('employee.department', 'department')
      .leftJoinAndSelect('employee.designation', 'designation')
      .leftJoinAndSelect('employee.leaves', 'leaves', "leaves.status = 'APPROVED' AND leaves.startDate <= :today AND leaves.endDate >= :today", { today: new Date(new Date().getTime() + (5.5 * 60 * 60 * 1000)).toISOString().split('T')[0] });

    const includeInactive =
      filters?.includeInactive === true ||
      filters?.includeInactive === 'true' ||
      filters?.includeInactive === '1';
    if (filters?.companyId) {
      console.log(
        '[EmployeeService] Filtering by companyId:',
        filters.companyId,
      );
      query.andWhere('employee.companyId = :companyId', {
        companyId: filters.companyId,
      });
    }

    if (filters?.userId) {
      console.log('[EmployeeService] Filtering by userId:', filters.userId);
      query.andWhere('employee.userId = :userId', { userId: filters.userId });
    }

    if (filters?.department) {
      console.log(
        '[EmployeeService] Filtering by department:',
        filters.department,
      );
      query.andWhere('employee.departmentId = :departmentId', {
        departmentId: filters.department,
      });
    }

    const requestedStatus = filters?.status ? String(filters.status).toLowerCase() : '';
    // Lists omit inactive and terminated people unless a status is asked for.
    // A direct userId lookup still returns that person.
    const normalizedStatus = requestedStatus.replace(/[-_\s]/g, '');
    if (requestedStatus && requestedStatus !== 'all') {
      console.log('[EmployeeService] Filtering by status (Case-Insensitive):', filters.status);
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
      console.log('[EmployeeService] Excluding interns');
      query.andWhere(
        '(employee.employmentType IS NULL OR LOWER(employee.employmentType) != :internType) AND (designation.id IS NULL OR LOWER(designation.name) NOT LIKE :internLike)',
        { internType: 'intern', internLike: '%intern%' }
      );
    }

    if (filters?.employmentType) {
      console.log(
        '[EmployeeService] Filtering by employmentType:',
        filters.employmentType,
      );
      query.andWhere('employee.employmentType = :employmentType', {
        employmentType: filters.employmentType,
      });
    }

    if (filters?.branch) {
      console.log('[EmployeeService] Filtering by branch:', filters.branch);
      query.andWhere('employee.branch = :branch', { branch: filters.branch });
    }

    if (filters?.roleName) {
      console.log('[EmployeeService] Filtering by roleName (Case-Insensitive):', filters.roleName);
      query.andWhere('UPPER(roles.name) = :roleName', { roleName: filters.roleName.toUpperCase() });
    }

    if (filters?.search) {
      console.log('[EmployeeService] Filtering by search:', filters.search);
      query.andWhere(
        '(user.firstName LIKE :search OR user.lastName LIKE :search OR user.email LIKE :search OR employee.role LIKE :search)',
        { search: `%${filters.search}%` },
      );
    }

    const sql = query.getSql();
    const parameters = query.getParameters();
    console.log('[EmployeeService] DIAGNOSTIC - SQL:', sql);
    console.log('[EmployeeService] DIAGNOSTIC - Params:', JSON.stringify(parameters));

    let results = await query.getMany();

    // Admins / Administration are workspace owners — never list them as employees
    // (still allow self-lookup via userId, or includeAdmins=true).
    const includeAdmins =
      filters?.includeAdmins === true ||
      filters?.includeAdmins === 'true' ||
      !!filters?.userId;
    if (!includeAdmins) {
      const before = results.length;
      results = results.filter((employee) => !this.isAdminOrAdministration(employee));
      console.log(
        `[EmployeeService] Excluded ${before - results.length} admin/administration from employee list`,
      );
    }

    console.log(
      '[EmployeeService] DIAGNOSTIC - Query returned',
      results.length,
      'employees',
    );

    if (results.length === 0 && filters?.userId) {
      console.log(`[EmployeeService] DIAGNOSTIC - ALERT: No employee found for userId: ${filters.userId}`);
      // Check if record exists regardless of filters
      const rawCheck = await this.employeeRepository.findOne({ where: { userId: filters.userId } });
      console.log('[EmployeeService] DIAGNOSTIC - Raw record check (ignoring filters):', rawCheck ? 'FOUND' : 'NOT FOUND');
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

    const addedRoles = await this.userService.findRolesByIds(newOnes(dto.roleIds, targetUser?.roles));
    if (addedRoles.some((r) => r.name.trim().toLowerCase() === 'admin')) {
      throw new ForbiddenException('Only an admin can give someone the Admin role.');
    }
    if (newOnes(dto.permissionIds, targetUser?.permissions).length) {
      throw new ForbiddenException('Only an admin can give extra permissions.');
    }

    if (!targetUser || !isCompanyAdmin(targetUser) || targetUser.id === actor.id) return;
    const emailChanged = dto.email && dto.email.trim().toLowerCase() !== targetUser.email.toLowerCase();
    const adminRemoved =
      dto.roleIds &&
      targetUser.roles.some((r) => r.name.trim().toLowerCase() === 'admin' && !dto.roleIds!.includes(r.id));
    if (dto.password || emailChanged || adminRemoved) {
      throw new ForbiddenException("Only an admin can change another admin's login or role.");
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
      password?: string;
    },
  ): Promise<Employee | null> {
    console.log('[EmployeeService] Updating employee:', id);
    try {
      const employee = await this.findOne(id);
      if (!employee) {
        console.log('[EmployeeService] Employee not found:', id);
        return null;
      }

      const firstName = updateEmployeeDto.firstName;
      const lastName = updateEmployeeDto.lastName;
      const email = updateEmployeeDto.email;
      const phone = updateEmployeeDto.phone;
      const password = updateEmployeeDto.password;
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

      if (
        firstName ||
        lastName ||
        email ||
        phone ||
        password ||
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
          if (password) userUpdate.password = password;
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

            user.roles = await this.userService.findRolesByIds(finalRoleIds, employee.companyId || null);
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

      console.log(
        '[EmployeeService] Updating employee record:',
        employeeUpdate,
      );
      await this.employeeRepository.update(id, employeeUpdate);
      return this.findOne(id);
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

  async remove(id: string): Promise<void> {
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
      console.log(`[EmployeeService] Employee ${id} soft-deleted`);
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
    const stillEmployed = await this.employeeRepository.count({
      where: { userId, isDeleted: false, status: 'active' },
    });
    if (stillEmployed) return;
    const user = await this.userService.findById(userId);
    if (!user || isCompanyAdmin(user)) return;
    user.isActive = false;
    await this.userService.saveUser(user);
  }

  async count(companyId?: string): Promise<number> {
    const query = this.employeeRepository.createQueryBuilder('employee');

    if (companyId) {
      query.where('employee.companyId = :companyId', { companyId });
    }

    return query.getCount();
  }

  // Set employee status (active/terminated)
  async setStatus(id: string, status: string) {
    return this.employeeRepository.update(id, { status });
  }

  async fixEmployeeRoles(companyId?: string) {
    console.log('[EmployeeService] Fixing employee roles...');
    const employees = await this.findAll({}); // Get all
    let count = 0;
    let skipped = 0;

    for (const employee of employees) {
      if (employee.userId) {
        try {
          // EVERYONE should have the "Employee" role in a Real-World company
          await this.userService.assignRole(employee.userId, 'Employee');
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
  async bulkAssignManagers(employeeIds: string[]): Promise<any> {
    const results = { success: 0, failed: 0 };
    const managerRole = await this.userService.findRoleByName('Manager');
    if (!managerRole) throw new Error('Manager role not found in system');

    for (const id of employeeIds) {
      try {
        const employee = await this.findOne(id);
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

    const managerRole = await this.userService.findRoleByName('Manager');
    if (!managerRole) throw new Error('Manager role not found');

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
    return userRoles.some((r) => ADMIN_NAMES.has((r.name || '').trim().toUpperCase()));
  }
}
