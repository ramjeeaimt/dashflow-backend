import { isPlatformEmail, isReservedRoleName } from '../../common/platform';
import { evictAuthUser } from '../auth/auth-cache';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In, Raw } from 'typeorm';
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
    const typed = String(email || '').trim();
    // An empty filter would make the database return the first user it has.
    if (!typed) return null;
    const relations = ['company', 'companies', 'roles', 'roles.permissions', 'permissions'];
    const exact = await this.userRepository.findOne({ where: { email: typed }, relations });
    if (exact) return exact;
    // Phones capitalise the first letter; the address is still the same person.
    const close = await this.userRepository.find({
      where: { email: Raw((column) => `LOWER(${column}) = :email`, { email: typed.toLowerCase() }) },
      relations,
      take: 2,
    });
    return close.length === 1 ? close[0] : null;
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

    this.checkEmailChange(user, data.email);
    Object.assign(user, data);
    const saved = await this.saveUser(user);
    if (data.password) await revokeBiometricsForUser(this.biometricRepo, id);
    return saved;
  }

  // SAVE USER (for employee.service calls)
  async saveUser(user: User): Promise<User> {
    const saved = await this.userRepository.save(user);
    evictAuthUser(saved.id); // new roles, permissions or password apply at once
    return saved;
  }

  private checkEmailChange(user: User, next?: string) {
    if (!next || next.trim().toLowerCase() === user.email.toLowerCase()) return;
    if (isPlatformEmail(next)) {
      throw new BadRequestException('This email cannot be used. Please choose another one.');
    }
  }

  // SAFE PROFILE UPDATE
  /**
   * What people may change about themselves. Anything else in the body (roles,
   * permissions, companies, isActive…) is ignored.
   */
  async updateProfile(userId: string, data: Partial<User>): Promise<User> {
    const user = await this.findById(userId);
    if (!user) throw new NotFoundException('User not found');

    const text = (value: any) => (typeof value === 'string' ? value.trim() : '');
    if (text(data?.firstName)) user.firstName = text(data.firstName);
    if (typeof data?.lastName === 'string') user.lastName = text(data.lastName);
    if (typeof data?.phone === 'string') user.phone = text(data.phone);

    const email = text(data?.email).toLowerCase();
    if (email && email !== user.email.toLowerCase()) {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new BadRequestException('Enter a valid email address.');
      }
      this.checkEmailChange(user, email);
      if (await this.findByEmail(email)) throw new ConflictException('Email already exists');
      user.email = email;
    }

    return this.saveUser(user);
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
      await this.saveUser(user);
    }

    return user;
  }
}
