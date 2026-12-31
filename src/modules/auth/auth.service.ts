import {
  Injectable,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { randomBytes, randomInt } from 'crypto';
import * as bcrypt from 'bcryptjs';
import { JwtService } from '@nestjs/jwt';
import { BiometricCredential } from './biometric-credential.entity';
import { BiometricLoginDto, RegisterBiometricDto } from './dto/biometric.dto';
import { revokeBiometricsForUser } from './revoke-biometrics';
import { CompanyService } from '../companies/company.service';
import { UserService } from '../users/user.service';
import { AccessControlService } from '../access-control/access-control.service';
import { DesignationService } from '../designations/designation.service';
import { EmployeeService } from '../employees/employee.service';
import {
  companyIdOf,
  isAdminRole,
  isPlatformAdmin,
  isPlatformEmail,
  rolesInCompany,
} from '../../common/platform';
import { IMPERSONATION_TTL, otpHash, passwordStamp, sameText } from './token.util';
import { MailService, escapeHtml } from '../mail/mail.service';
import { NotificationsService } from '../notifications/notifications.service';
import { evictAuthUser } from './auth-cache';

/** Email change: the code sent to the old address lasts this long, with this many tries. */
const EMAIL_CODE_TTL_MS = 10 * 60 * 1000;
const EMAIL_CODE_TRIES = 5;

/** Company columns a login or profile reply never carries (payment history, big templates). */
const LOGIN_HIDDEN_COMPANY_FIELDS = [
  'planHistory', 'planRequest', 'payslipEmailTemplate', 'salaryEmailBodyTemplate', 'users',
];

/** The company as every member's session sees it. Admin screens load the full record. */
export function sessionCompany(company: any) {
  if (!company || typeof company !== 'object') return company ?? null;
  const out: any = { ...company };
  for (const key of LOGIN_HIDDEN_COMPANY_FIELDS) delete out[key];
  return out;
}

/** a***@example.com: enough to recognise, not enough to copy. */
export function maskEmail(email: string): string {
  const [name, domain] = String(email || '').split('@');
  if (!domain) return '***';
  return `${name.slice(0, 1)}***@${domain}`;
}

/** Kept inside "sign in as" tokens: who is behind it, and how far they may go. */
export interface Impersonation {
  by: string;
  scope: 'platform' | 'company';
}

@Injectable()
export class AuthService {
  constructor(
    private companyService: CompanyService,
    private userService: UserService,
    private jwtService: JwtService,
    private accessControlService: AccessControlService,
    private designationService: DesignationService,
    private employeeService: EmployeeService,
    @InjectRepository(BiometricCredential)
    private biometricRepo: Repository<BiometricCredential>,
    private mailService: MailService,
    private notificationsService: NotificationsService,
  ) { }

  async validateUser(email: string, pass: string): Promise<any> {
    if (typeof email !== 'string' || typeof pass !== 'string' || !email.trim() || !pass) return null;
    const user = await this.userService.findByEmail(email);
    if (!user?.password) return null;
    if (!(await bcrypt.compare(pass, user.password))) return null;
    return { ...user, loginRole: this.loginRoleOf(user) };
  }

  /** Which home screen the client opens, from roles only. Never used to grant access. */
  private loginRoleOf(user: any): 'superadmin' | 'admin' | 'employee' {
    if (isPlatformAdmin(user)) return 'superadmin';
    const companyId = companyIdOf(user);
    if (rolesInCompany(user, companyId).some((r: any) => isAdminRole(r, companyId))) return 'admin';
    return 'employee';
  }

  /**
   * The one place a login token is made. `user` must carry its password hash,
   * so the token stops working when the password changes.
   */
  async login(user: any, impersonation?: Impersonation) {
    const payload = {
      username: user.email,
      sub: user.id,
      companyId: user.company?.id,
      roles: user.roles?.map(r => ({ id: r.id, name: r.name })),
      loginRole: user.loginRole,
      pv: passwordStamp(user.password),
      ...(impersonation ? { imp: impersonation } : {}),
    };

    return {
      access_token: this.jwtService.sign(payload, impersonation ? { expiresIn: IMPERSONATION_TTL } : {}),
      loginRole: user.loginRole,
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        name: `${user.firstName || ''} ${user.lastName || ''}`.trim(),
        phone: user.phone,
        company: sessionCompany(user.company),
        companies: (user.companies || []).map(sessionCompany),
        role: user.roles?.[0]?.name || 'Employee',
        roles: user.roles,
        permissions: this.flattenPermissions(user),
      },
    };
  }

  /** `company` pins the session to that workspace instead of the person's main one. */
  async impersonate(userId: string, impersonation: Impersonation, company?: any) {
    const user = await this.userService.findById(userId);
    if (!user) {
      throw new NotFoundException('User not found');
    }
    return this.login(
      { ...user, company: company || user.company, loginRole: this.loginRoleOf(user) },
      impersonation,
    );
  }

  /** Who is behind a "sign in as" session, or null for a normal login. */
  impersonationOf(authorization?: string): Impersonation | null {
    const token = String(authorization || '').replace(/^Bearer\s+/i, '');
    const payload: any = token ? this.jwtService.decode(token) : null;
    return payload?.imp || null;
  }

  // Change own password (admin or any logged-in user)
  async changeOwnPassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
    activeCompany?: any,
  ) {
    const user = await this.userService.findById(userId);
    if (!user) {
      throw new NotFoundException('User not found');
    }
    // A stolen token or an open laptop must not be enough to lock the owner out.
    if (
      typeof currentPassword !== 'string' ||
      !currentPassword ||
      !user.password ||
      !(await bcrypt.compare(currentPassword, user.password))
    ) {
      throw new BadRequestException('Your current password is not correct.');
    }
    const hashed = await bcrypt.hash(newPassword, 10);
    user.password = hashed;
    await this.userService.saveUser(user);
    // A new password signs every phone out of biometric login.
    await revokeBiometricsForUser(this.biometricRepo, userId);
    this.notifyPasswordChanged(user, activeCompany?.id || user.company?.id);
    // Every other login ends here; this one carries on with the new token.
    const session = await this.login({
      ...user,
      company: activeCompany || user.company,
      loginRole: this.loginRoleOf(user),
    });
    return { message: 'Password updated successfully', access_token: session.access_token };
  }

  /**
   * Security notice to the account owner (the main warning of a takeover). The
   * owner is the only recipient on purpose. Never blocks the change itself.
   */
  private notifySelf(user: any, companyId: string | null | undefined, title: string, message: string, type: string) {
    if (!user?.id || !companyId) {
      // No company yet (fresh sign-up): plain email only.
      if (user?.email) {
        this.mailService
          .sendCustomEmail({ to: user.email, subject: title, html: `<p>${escapeHtml(message)}</p>` })
          .catch(() => undefined);
      }
      return;
    }
    this.notificationsService
      .send({
        title,
        message,
        type: 'both',
        recipientFilter: 'custom',
        recipientIds: [user.id],
        companyId,
        metadata: { type },
      })
      .catch(() => undefined);
  }

  notifyPasswordChanged(user: any, companyId?: string | null) {
    this.notifySelf(
      user,
      companyId,
      'Your password was changed',
      'The password of your account was just changed. If this was not you, reset your password now and tell your company admin.',
      'PASSWORD_CHANGED',
    );
  }

  /** Record this phone's Face ID or fingerprint. The biometric itself stays on the phone. */
  async registerBiometric(userId: string, dto: RegisterBiometricDto) {
    const user = await this.userService.findById(userId);
    if (!user || user.isActive === false) {
      throw new UnauthorizedException('User not found');
    }

    const secret = randomBytes(32).toString('hex');
    const secretHash = await bcrypt.hash(secret, 10);
    let row = await this.biometricRepo.findOne({
      where: { userId, deviceId: dto.deviceId },
    });
    if (!row) {
      row = this.biometricRepo.create({ userId, deviceId: dto.deviceId });
    }
    row.biometricType = dto.biometricType;
    row.platform = dto.platform;
    row.secretHash = secretHash;
    row.revokedAt = null;
    row.lastUsedAt = null;
    const isNewPhone = !row.id;
    const saved = await this.biometricRepo.save(row);
    if (isNewPhone) {
      this.notifySelf(
        user,
        user.company?.id,
        'Biometric login turned on for a new phone',
        `Face ID or fingerprint login was turned on for a new ${dto.platform === 'other' ? '' : `${dto.platform} `}phone on your account. If this was not you, change your password now.`,
        'NEW_BIOMETRIC_DEVICE',
      );
    }
    return {
      credentialId: saved.id,
      secret,
      biometricType: saved.biometricType,
      platform: saved.platform,
    };
  }

  async listBiometrics(userId: string) {
    const rows = await this.biometricRepo.find({
      where: { userId },
      order: { updatedAt: 'DESC' },
    });
    return rows
      .filter((row) => !row.revokedAt)
      .map((row) => ({
        credentialId: row.id,
        deviceId: row.deviceId,
        biometricType: row.biometricType,
        platform: row.platform,
        lastUsedAt: row.lastUsedAt,
        enrolledAt: row.createdAt,
      }));
  }

  async revokeBiometric(userId: string, deviceId?: string) {
    const query = this.biometricRepo
      .createQueryBuilder()
      .update(BiometricCredential)
      .set({ revokedAt: new Date() })
      .where('"userId" = :userId', { userId })
      .andWhere('"revokedAt" IS NULL');
    if (deviceId) query.andWhere('"deviceId" = :deviceId', { deviceId });
    await query.execute();
    return { message: 'Biometric login turned off' };
  }

  async loginWithBiometric(dto: BiometricLoginDto) {
    const row = await this.biometricRepo.findOne({ where: { id: dto.credentialId } });
    if (!row || row.revokedAt) {
      throw new UnauthorizedException('Biometric login is not set up on this phone.');
    }
    const matches = await bcrypt.compare(dto.secret, row.secretHash);
    if (!matches) {
      throw new UnauthorizedException('Biometric login failed. Use your password.');
    }

    const user = await this.userService.findById(row.userId);
    if (!user) throw new UnauthorizedException('User not found');
    if (user.isActive === false) {
      throw new UnauthorizedException('Your account has been deactivated. Please contact your HR team.');
    }
    if (
      !isPlatformAdmin(user) &&
      (user.company?.status === 'blocked' || user.company?.isDeleted)
    ) {
      throw new UnauthorizedException(
        'This workspace has been suspended. Please contact support.',
      );
    }

    row.lastUsedAt = new Date();
    await this.biometricRepo.save(row);
    return this.login({ ...user, loginRole: this.loginRoleOf(user) });
  }

  /** Everything the user may do, from their roles and their own extra permissions. */
  flattenPermissions(user: any) {
    const permissions = new Set<string>();
    const result: any[] = [];

    // 1. Collect from roles
    if (user.roles) {
      user.roles.forEach((role: any) => {
        if (role.permissions) {
          role.permissions.forEach((perm: any) => {
            const key = `${perm.action}:${perm.resource}`;
            if (!permissions.has(key)) {
              permissions.add(key);
              result.push({
                action: perm.action,
                resource: perm.resource,
                conditions: perm.conditions,
              });
            }
          });
        }
      });
    }

    // 2. Collect from direct permissions
    if (user.permissions) {
      user.permissions.forEach((perm: any) => {
        const key = `${perm.action}:${perm.resource}`;
        if (!permissions.has(key)) {
          permissions.add(key);
          result.push({
            action: perm.action,
            resource: perm.resource,
            conditions: perm.conditions,
          });
        }
      });
    }

    return result;
  }

  async switchCompany(userId: string, companyId: string, impersonation?: Impersonation | null) {
    const user = await this.userService.findById(userId);
    if (!user) throw new UnauthorizedException('User not found');
    if (impersonation?.scope === 'company') {
      throw new ForbiddenException('Return to your own account before switching workspace.');
    }

    // Their main company, or any extra one they were added to.
    const target: any =
      companyId && [user.company, ...(user.companies || [])].find((c) => c?.id === companyId);
    if (!target) throw new ForbiddenException('You do not have access to this workspace.');
    // Entering a suspended workspace would lock them out of switching back.
    if (!isPlatformAdmin(user) && (target.status === 'blocked' || target.isDeleted)) {
      throw new ForbiddenException('This workspace has been suspended. Please contact support.');
    }

    return this.login(
      { ...user, company: target, loginRole: this.loginRoleOf(user) },
      impersonation || undefined,
    );
  }

  async getMyWorkspaces(userId: string) {
    const user = await this.userService.findById(userId);
    if (!user) throw new NotFoundException('User not found');

    const companyIds: string[] = [];
    if (user.company?.id) companyIds.push(user.company.id);
    for (const c of user.companies || []) {
      if (!companyIds.includes(c.id)) companyIds.push(c.id);
    }
    if (companyIds.length === 0) return [];

    const companies = await this.companyService.findManyWithCounts(companyIds);
    // Same order as before: main company first.
    return companyIds
      .map((id) => companies.find((c: any) => c.id === id))
      .filter(Boolean)
      .map((c: any) => sessionCompany(c));
  }

  async checkEmailAvailable(email: string) {
    const normalized = (email || '').trim().toLowerCase();
    if (!normalized) {
      return { available: false, exists: true, message: 'Email is required' };
    }

    const [existingUser, existingCompany] = await Promise.all([
      this.userService.findByEmail(normalized),
      this.companyService.findByEmail(normalized),
    ]);

    if (existingUser || existingCompany) {
      return {
        available: false,
        exists: true,
        message: 'This email is already registered. Use a different email or log in.',
      };
    }

    return { available: true, exists: false };
  }

  /** Step 1 — create admin account first (no company yet). */
  async registerAccount(data: {
    email: string;
    password: string;
    firstName: string;
    lastName: string;
    phone?: string;
  }) {
    const email = (data.email || '').trim().toLowerCase();
    if (!email || !data.password || !data.firstName?.trim() || !data.lastName?.trim()) {
      throw new BadRequestException('Name, email, and password are required.');
    }
    if (typeof data.password !== 'string' || data.password.length < 6) {
      throw new BadRequestException('Password must be at least 6 characters long');
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new BadRequestException('Enter a valid email address.');
    }

    if (isPlatformEmail(email)) {
      throw new BadRequestException('This email cannot be used. Please choose another one.');
    }

    const emailCheck = await this.checkEmailAvailable(email);
    if (!emailCheck.available) {
      throw new BadRequestException(emailCheck.message);
    }

    const user = await this.userService.create({
      email,
      password: data.password,
      firstName: data.firstName.trim(),
      lastName: data.lastName.trim(),
      phone: data.phone || undefined,
      isActive: true,
    });

    const fresh = await this.userService.findById(user.id);
    return this.login({ ...fresh, loginRole: 'admin' });
  }

  /** Step 2 — create company and attach the logged-in admin. */
  async registerCompany(userId: string, data: any) {
    const user = await this.userService.findById(userId);
    if (!user) throw new BadRequestException('Account not found. Create your account first.');

    if (user.company?.id) {
      // Already has a company: settings changes go through the controller's
      // admin check (AuthController.registerCompany), never from here.
      throw new BadRequestException('Your account already has a company.');
    }

    if (!data.companyName?.trim()) {
      throw new BadRequestException('Company name is required.');
    }

    const companyEmail = (data.companyEmail || user.email || '').trim().toLowerCase();
    const existingCompany = await this.companyService.findByEmail(companyEmail);
    if (existingCompany) {
      throw new BadRequestException(`Company with email ${companyEmail} is already registered.`);
    }

    const company = await this.companyService.create({
      name: data.companyName,
      website: data.companyWebsite,
      industry: data.industry,
      size: data.companySize,
      logo: data.logo,
      email: companyEmail,
      address: data.companyAddress,
      city: data.city,
      postalCode: data.postalCode,
      country: data.country,
      timezone: data.timezone,
      currency: data.currency,
      workingDays: data.workingDays,
      workingHoursStart: data.workingHoursStart,
      workingHoursEnd: data.workingHoursEnd,
      enableTimeTracking: data.enableTimeTracking,
      enableScreenMonitoring: data.enableScreenMonitoring,
      enablePayroll: data.enablePayroll,
    });

    await this.accessControlService.seedDefaultRolesForCompany(company.id);
    await this.designationService.seedDefaultDesignations(company.id);

    user.company = company;
    if (!user.companies) user.companies = [];
    if (!user.companies.some((c) => c.id === company.id)) {
      user.companies.push(company);
    }

    try {
      const allRoles = await this.accessControlService.findAllRoles(company.id);
      const adminRole = allRoles.find((r) => r.name.toUpperCase() === 'ADMIN');
      if (adminRole) {
        if (!user.roles) user.roles = [];
        if (!user.roles.some((r) => r.id === adminRole.id)) {
          user.roles.push(adminRole);
        }
      }
    } catch (roleError) {
      console.error('[AuthService] Failed to assign ADMIN role:', roleError);
    }

    await this.userService.saveUser(user);
    const fresh = await this.userService.findById(user.id);
    return {
      company,
      ...(await this.login({ ...fresh, loginRole: 'admin' })),
    };
  }

  /**
   * Later steps — patch company fields as the wizard continues. `companyId` is
   * the caller's active company (the controller checks they are its admin).
   */
  async updateRegistrationCompany(userId: string, data: any, companyId?: string | null) {
    const user = await this.userService.findById(userId);
    if (!user?.company?.id) {
      throw new BadRequestException('Create your company first.');
    }
    const targetId = companyId || user.company.id;
    const belongs =
      user.company.id === targetId || (user.companies || []).some((c) => c.id === targetId);
    if (!belongs) throw new ForbiddenException('You are not part of this company.');

    const patch: Record<string, any> = {};
    const map: Record<string, string> = {
      companyName: 'name',
      companyWebsite: 'website',
      industry: 'industry',
      companySize: 'size',
      logo: 'logo',
      companyAddress: 'address',
      city: 'city',
      postalCode: 'postalCode',
      country: 'country',
      timezone: 'timezone',
      currency: 'currency',
      workingDays: 'workingDays',
      workingHoursStart: 'workingHoursStart',
      workingHoursEnd: 'workingHoursEnd',
      enableTimeTracking: 'enableTimeTracking',
      enableScreenMonitoring: 'enableScreenMonitoring',
      enablePayroll: 'enablePayroll',
    };

    Object.entries(map).forEach(([from, to]) => {
      if (data[from] !== undefined && data[from] !== null && data[from] !== '') {
        patch[to] = data[from];
      }
    });

    if (Object.keys(patch).length === 0) {
      return { company: user.company, message: 'Nothing to update' };
    }

    const company = await this.companyService.update(targetId, patch);
    return { company: sessionCompany(company), message: 'Saved' };
  }

  /** Full one-shot register (kept for compatibility). Prefer step APIs. */
  async register(data: any) {
    try {
      // Check the company step first, so a failure cannot leave a login with
      // no company behind (a retry would then say "email already registered").
      if (!data?.companyName?.trim()) {
        throw new BadRequestException('Company name is required.');
      }
      const companyEmail = String(data.companyEmail || data.email || '').trim().toLowerCase();
      if (companyEmail && (await this.companyService.findByEmail(companyEmail))) {
        throw new BadRequestException(`Company with email ${companyEmail} is already registered.`);
      }
      const account = await this.registerAccount({
        email: data.email,
        password: data.password,
        firstName: data.firstName,
        lastName: data.lastName,
        phone: data.phone,
      });

      const userId = account.user?.id;
      if (!userId) throw new BadRequestException('Account creation failed.');

      try {
        return await this.registerCompany(userId, data);
      } catch (companyError) {
        // Undo the half-made sign-up so the person can simply try again.
        await this.userService.removeIfUnattached(userId).catch(() => undefined);
        throw companyError;
      }
    } catch (error) {
      console.error('Registration Error:', error?.message || error);
      throw error;
    }
  }

  // ── Email change (code to the OLD address) ─────────────────────────

  /**
   * Starts an email change: stores the new address and sends a 6-digit code to
   * the CURRENT address. Nothing changes until confirmEmailChange gets the code,
   * so a borrowed session or stolen token cannot move the account away.
   */
  async startEmailChange(userId: string, newEmail: string) {
    const user = await this.userService.findById(userId);
    if (!user) throw new NotFoundException('User not found');
    await this.userService.checkNewEmail(user, newEmail);
    if (user.pendingEmail === newEmail && user.emailChangeOtpExpires) {
      const sentAt = new Date(user.emailChangeOtpExpires).getTime() - EMAIL_CODE_TTL_MS;
      if (Date.now() - sentAt < 30_000) {
        // Asked twice in a row: keep the code already on its way.
        return this.emailChangeState(user);
      }
    }
    const code = randomInt(100000, 1000000).toString();
    user.pendingEmail = newEmail;
    user.emailChangeOtp = `${EMAIL_CODE_TRIES}:${otpHash(user.id, `email:${newEmail}:${code}`)}`;
    user.emailChangeOtpExpires = new Date(Date.now() + EMAIL_CODE_TTL_MS);
    await this.userService.saveUser(user);

    await this.mailService.sendCustomEmail({
      to: user.email,
      subject: 'Confirm your new email address',
      html: `
        <div style="background:#f8fafc;padding:24px;border-left:4px solid #3b82f6;">
          <h2 style="color:#0f172a;font-size:20px;font-weight:500;margin:0 0 12px;">Email change code</h2>
          <p style="margin:0;color:#0f172a;">Someone asked to change the email of your account to <b>${escapeHtml(newEmail)}</b>.
          Enter this code to confirm. It expires in 10 minutes.</p>
          <p style="font-size:24px;letter-spacing:4px;margin-top:12px;color:#0f172a;">${code}</p>
          <p style="margin-top:12px;color:#0f172a;">If this was not you, do not share the code and change your password.</p>
        </div>`,
    });
    return this.emailChangeState(user);
  }

  /** Sends a fresh code for the change already waiting. */
  async resendEmailChange(userId: string) {
    const user = await this.userService.findById(userId);
    if (!user?.pendingEmail) throw new BadRequestException('There is no email change waiting.');
    const sentAt = user.emailChangeOtpExpires
      ? new Date(user.emailChangeOtpExpires).getTime() - EMAIL_CODE_TTL_MS
      : 0;
    if (Date.now() - sentAt < 30_000) {
      throw new BadRequestException('A code was just sent. Please wait a few seconds before asking for another.');
    }
    const pending = user.pendingEmail;
    user.emailChangeOtpExpires = null;
    await this.userService.saveUser(user);
    return this.startEmailChange(userId, pending);
  }

  async cancelEmailChange(userId: string) {
    const user = await this.userService.findById(userId);
    if (!user) throw new NotFoundException('User not found');
    user.pendingEmail = null;
    user.emailChangeOtp = null;
    user.emailChangeOtpExpires = null;
    await this.userService.saveUser(user);
    return { message: 'Email change cancelled.', pendingEmail: null };
  }

  /** Applies the waiting email change once the code from the old address matches. */
  async confirmEmailChange(userId: string, code: string) {
    const user = await this.userService.findById(userId);
    if (!user) throw new NotFoundException('User not found');
    const stored = user.emailChangeOtp || '';
    const [triesLeft, hash] = [Number(stored.split(':')[0]), stored.split(':')[1] || ''];
    const live =
      user.pendingEmail &&
      hash &&
      triesLeft > 0 &&
      user.emailChangeOtpExpires &&
      new Date(user.emailChangeOtpExpires) > new Date();
    if (!live) throw new BadRequestException('The code has expired. Ask for a new one.');

    const typed = String(code || '').trim();
    if (!typed || !sameText(hash, otpHash(user.id, `email:${user.pendingEmail}:${typed}`))) {
      user.emailChangeOtp = triesLeft - 1 > 0 ? `${triesLeft - 1}:${hash}` : null;
      if (!user.emailChangeOtp) user.emailChangeOtpExpires = null;
      await this.userService.saveUser(user);
      throw new BadRequestException(
        triesLeft - 1 > 0 ? 'That code is not correct.' : 'Too many wrong codes. Ask for a new one.',
      );
    }

    const oldEmail = user.email;
    const newEmail = user.pendingEmail as string;
    // Taken in the meantime?
    await this.userService.checkNewEmail(user, newEmail);
    user.email = newEmail;
    user.pendingEmail = null;
    user.emailChangeOtp = null;
    user.emailChangeOtpExpires = null;
    await this.userService.saveUser(user);
    evictAuthUser(user.id);

    // Tell the old address, which may belong to the real owner.
    this.mailService
      .sendCustomEmail({
        to: oldEmail,
        subject: 'Your account email was changed',
        html: `<p>The email of your account was changed to <b>${escapeHtml(newEmail)}</b>. If this was not you, contact your company admin now.</p>`,
      })
      .catch(() => undefined);
    return { message: 'Email updated.', email: newEmail, pendingEmail: null };
  }

  private emailChangeState(user: any) {
    return {
      pending: true,
      newEmail: user.pendingEmail,
      sentTo: maskEmail(user.email),
      expiresInMinutes: Math.round(EMAIL_CODE_TTL_MS / 60000),
    };
  }
}
