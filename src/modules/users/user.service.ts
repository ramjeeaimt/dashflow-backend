import { isReservedRoleName } from '../../common/platform';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In } from 'typeorm';
import { User } from './user.entity';
import { Role } from '../access-control/role.entity';
import { Permission } from '../access-control/permission.entity';
import { CreateUserDto } from './dto/create-user.dto';
import * as bcrypt from 'bcryptjs';
import { BiometricCredential } from '../auth/biometric-credential.entity';
import { revokeBiometricsForUser } from '../auth/revoke-biometrics';

@Injectable()
export class UserService {
  constructor(
    @InjectRepository(User)
    private userRepository: Repository<User>,
    @InjectRepository(Role)
    private roleRepository: Repository<Role>,
    @InjectRepository(Permission)
    private permissionRepository: Repository<Permission>,
    @InjectRepository(BiometricCredential)
    private biometricRepo: Repository<BiometricCredential>,
  ) { }

  // CREATE USER
  async create(
    createUserDto: Partial<CreateUserDto> & { phone?: string; companyId?: string },
  ): Promise<User> {
    if (!createUserDto.password) {
      throw new Error('Password is required');
    }
    const hashedPassword = await bcrypt.hash(createUserDto.password, 10);

    const { companyId, ...userData } = createUserDto;

    const user = this.userRepository.create({
      ...userData,
      password: hashedPassword,
      company: companyId ? { id: companyId } : undefined,
      companies: companyId ? [{ id: companyId }] : [],
      isActive: true,
    } as any) as unknown as User;

    await this.userRepository.save(user);

    return user;
  }

  // FIND BY EMAIL
  async findByEmail(email: string): Promise<User | null> {
    return this.userRepository.findOne({
      where: { email },
      relations: ['company', 'companies', 'roles', 'roles.permissions', 'permissions'],
    });
  }

  // FIND BY ID
  async findById(id: string): Promise<User | null> {
    return this.userRepository.findOne({
      where: { id },
      relations: ['company', 'companies', 'roles', 'roles.permissions', 'permissions', 'department'],
    });
  }

  // GENERAL UPDATE
  async update(id: string, data: Partial<User>): Promise<User> {
    const user = await this.findById(id);
    if (!user) throw new Error('User not found');

    Object.assign(user, data);
    const saved = await this.userRepository.save(user);
    if (data.password) await revokeBiometricsForUser(this.biometricRepo, id);
    return saved;
  }

  // SAVE USER (for employee.service calls)
  async saveUser(user: User): Promise<User> {
    return this.userRepository.save(user);
  }

  // SAFE PROFILE UPDATE
  async updateProfile(userId: string, data: Partial<User>): Promise<User> {
    console.log("aerxtcyvubinim", data);
    const user = await this.findById(userId);
    if (!user) throw new Error('User not found');

    delete data.password;
    delete data.roles;
    delete data.company;

    // Check for email conflicts
    if (data.email && data.email !== user.email) {
      const existing = await this.findByEmail(data.email);
      if (existing) throw new Error('Email already exists');
    }

    Object.assign(user, data);

    return this.userRepository.save(user);
  }

  // FIND ROLES BY IDS
  /**
   * Roles that may be handed to a user of `companyId`: that company's own roles
   * or shared global ones — never another company's, never a reserved
   * platform role such as "Super Admin".
   */
  async findRolesByIds(ids: string[], companyId?: string | null): Promise<Role[]> {
    if (!ids?.length) return [];
    const roles = await this.roleRepository.find({ where: { id: In(ids) } });
    // Older installs share the default Employee / Manager roles across
    // companies, so those names stay assignable wherever they live.
    const shared = ['employee', 'manager'];
    return roles.filter(
      (r) =>
        !isReservedRoleName(r.name) &&
        (!r.companyId || !companyId || r.companyId === companyId ||
          shared.includes(String(r.name || '').trim().toLowerCase())),
    );
  }

  // FIND PERMISSIONS BY IDS
  async findPermissionsByIds(ids: string[]): Promise<Permission[]> {
    return this.permissionRepository.find({ where: { id: In(ids) } });
  }

  // FIND ROLE BY NAME
  /** Prefers the company's own role of that name, then a global one, then any. */
  async findRoleByName(name: string, companyId?: string | null): Promise<Role | null> {
    const roles = await this.roleRepository.find({ where: { name } });
    return (
      (companyId && roles.find((r) => r.companyId === companyId)) ||
      roles.find((r) => !r.companyId) ||
      roles[0] ||
      null
    );
  }

  // ASSIGN ROLE TO USER
  async assignRole(userId: string, roleName: string): Promise<User> {
    const user = await this.userRepository.findOne({
      where: { id: userId },
      relations: ['roles'],
    });
    if (!user) throw new Error('User not found');

    let role = await this.roleRepository.findOne({ where: { name: roleName } });

    if (!role) {
      role = this.roleRepository.create({
        name: roleName,
        description: `Default ${roleName} role`,
      });
      await this.roleRepository.save(role);
    }

    const hasRole = user.roles?.some((r) => r.id === role.id);
    if (!hasRole) {
      if (!user.roles) user.roles = [];
      user.roles.push(role);
      await this.userRepository.save(user);
    }

    return user;
  }
}
