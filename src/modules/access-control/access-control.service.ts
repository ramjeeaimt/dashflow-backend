import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In } from 'typeorm';
import { Role } from './role.entity';
import { Permission } from './permission.entity';
import { clearAuthCache } from '../auth/auth-cache';

@Injectable()
export class AccessControlService {
  constructor(
    @InjectRepository(Role)
    private roleRepository: Repository<Role>,
    @InjectRepository(Permission)
    private permissionRepository: Repository<Permission>,
  ) { }

  async findAllRoles(companyId?: string) {
    return this.roleRepository.find({
      where: companyId ? { company: { id: companyId } } : {},
      relations: ['permissions', 'company'],
    });
  }

  async findOneRole(id: string) {
    const role = await this.roleRepository.findOne({
      where: { id },
      relations: ['permissions', 'company'],
    });
    if (!role) throw new NotFoundException('Role not found');
    return role;
  }

  /** The only role fields a request may set (never id, company or users). */
  private roleFields(data: any): Partial<Role> {
    const out: Partial<Role> = {};
    if (typeof data?.name === 'string') out.name = data.name.trim();
    if (data?.description === null || typeof data?.description === 'string') out.description = data.description;
    if (typeof data?.isAdmin === 'boolean') out.isAdmin = data.isAdmin;
    return out;
  }

  async createRole(data: any) {
    // Never take an id from the request: save() would then overwrite that
    // role, which may belong to another company or be shared.
    const { permissionIds, companyId } = data || {};
    const role = new Role();
    Object.assign(role, this.roleFields(data));

    if (companyId) {
      role.company = { id: companyId } as any;
    }

    if (permissionIds && permissionIds.length > 0) {
      role.permissions = await this.permissionRepository.find({
        where: { id: In(permissionIds) },
      });
    }

    return this.roleRepository.save(role);
  }

  async updateRole(id: string, data: any) {
    const { permissionIds } = data || {};
    const role = await this.findOneRole(id);

    Object.assign(role, this.roleFields(data));

    if (permissionIds) {
      role.permissions = await this.permissionRepository.find({
        where: { id: In(permissionIds) },
      });
    }

    const saved = await this.roleRepository.save(role);
    clearAuthCache(); // everyone holding this role gets the new rights at once
    return saved;
  }

  async findAllPermissions() {
    return this.permissionRepository.find();
  }

  async createPermission(data: any) {
    const permission = this.permissionRepository.create(data);
    return this.permissionRepository.save(permission);
  }

  async seedDefaultPermissions() {
    const resources = [
      'user',
      'employee',
      'attendance',
      'leave',
      'role',
      'permission',
      'task',
      'client',
      'project',
      'payroll',
      'time-tracking',
      'monitoring',
      'job',
      'expense',
    ];
    const actions = ['create', 'read', 'update', 'delete', 'manage'];

    for (const resource of resources) {
      for (const action of actions) {
        const existing = await this.permissionRepository.findOne({
          where: { action, resource },
        });
        if (!existing) {
          await this.permissionRepository.save({
            action,
            resource,
            description: `Can ${action} ${resource}`,
          });
        }
      }
    }
    return { message: 'Permissions seeded successfully' };
  }

  async seedDefaultRolesForCompany(companyId: string) {
    const defaultRoles = [
      { name: 'Admin', description: 'Full system access', permissions: 'manage:all' },
      { name: 'Manager', description: 'Department management', permissions: 'manage:employee,manage:attendance,read:payroll,read:client,create:client,update:client' },
      { name: 'Employee', description: 'Standard user access', permissions: 'read:employee,read:attendance' },
    ];

    const allPermissions = await this.permissionRepository.find();

    for (const roleInfo of defaultRoles) {
      const existing = await this.roleRepository.findOne({
        where: { name: roleInfo.name, company: { id: companyId } },
      });

      if (!existing) {
        const role = new Role();
        role.name = roleInfo.name;
        role.description = roleInfo.description;
        role.company = { id: companyId } as any;
        role.isAdmin = roleInfo.name === 'Admin';

        // Assign permissions based on roleInfo (simplification: assign all for Admin, some for others)
        if (roleInfo.name === 'Admin') {
          role.permissions = allPermissions;
        } else if (roleInfo.name === 'Manager') {
          // Managers also work with clients and invoices (no delete); the
          // Employee role gets no client access. Admins can change it per role.
          role.permissions = allPermissions.filter(p => 
            ['read', 'update', 'create'].includes(p.action) && 
            ['employee', 'attendance', 'leave', 'task', 'client'].includes(p.resource)
          );
        } else {
          role.permissions = allPermissions.filter(p => 
            p.action === 'read' && 
            ['employee', 'attendance', 'leave', 'task'].includes(p.resource)
          );
        }

        await this.roleRepository.save(role);
      }
    }
  }

  async deleteRole(id: string) {
    const role = await this.findOneRole(id);

    // Safeguard: Do not allow deleting the primary Admin role.
    // Case-insensitive — role names exist in the DB as 'Admin' AND 'ADMIN'.
    const protectedRoles = ['admin', 'super admin'];
    if (protectedRoles.includes((role.name || '').trim().toLowerCase())) {
      throw new BadRequestException('The Admin role cannot be deleted.');
    }

    const removed = await this.roleRepository.remove(role);
    clearAuthCache();
    return removed;
  }
}
