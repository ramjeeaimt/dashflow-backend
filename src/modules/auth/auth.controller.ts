import {
  Controller,
  Post,
  Patch,
  Body,
  UseGuards,
  Get,
  Request,
  UnauthorizedException,
  ForbiddenException,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { ChangePasswordDto } from './dto/change-password.dto';
import {
  BiometricLoginDto,
  RegisterBiometricDto,
  RevokeBiometricDto,
} from './dto/biometric.dto';
import { AuthService, maskEmail, sessionCompany } from './auth.service';
import { JwtAuthGuard } from './jwt-auth.guard';
import { UserService } from '../users/user.service';
import { AuditLogService } from '../audit-logs/audit-log.service';
import { RateLimit, RateLimitGuard } from './rate-limit.guard';
import { isPlatformAdmin, isCompanyAdmin, companyIdOf } from '../../common/platform';

@Controller('auth')
export class AuthController {
  constructor(
    private authService: AuthService,
    private userService: UserService,
    private auditLogService: AuditLogService,
  ) { }
  //login endpoint that validates the user's credentials and returns a JWT token if valid. It uses the AuthService to perform the validation and token generation. If the credentials are invalid, it throws an UnauthorizedException.
  @Post('login')
  @UseGuards(RateLimitGuard)
  @RateLimit(10)
  async login(@Body() req) {
    const startTime = Date.now();
    // Emails are masked in the logs; passwords are never logged.
    const who = maskEmail(String(req?.email || ''));

    const user = await this.authService.validateUser(req.email, req.password);
    if (!user) {
      console.warn(`[AuthFlow] Invalid credentials for: ${who} (Time: ${Date.now() - startTime}ms)`);
      throw new UnauthorizedException('Invalid email or password');
    }
    if (user.isActive === false) {
      console.warn(`[AuthFlow] Login blocked for deactivated account: ${who}`);
      throw new UnauthorizedException('Your account has been deactivated. Please contact your HR team.');
    }
    if (!isPlatformAdmin(user) && (user.company?.status === 'blocked' || user.company?.isDeleted)) {
      throw new UnauthorizedException('This workspace has been suspended. Please contact support.');
    }

    const response = await this.authService.login(user);
    console.log(`[AuthFlow] Login SUCCESS for: ${who} (Time: ${Date.now() - startTime}ms)`);
    return response;
  }

  /**
   * Platform admins may sign in as any company user (support). A company admin
   * may sign in only as a non-admin person in their own company. Platform
   * admins can never be impersonated. Every use is written to the audit log.
   */
  @UseGuards(JwtAuthGuard)
  @Post('impersonate')
  async impersonate(@Request() req, @Body('userId') userId: string) {
    this.assertOwnSession(req, 'signing in as someone else');
    const requester = await this.userService.findById(req.user.id);
    if (!requester) throw new UnauthorizedException('User not found');
    const target = userId ? await this.userService.findById(userId) : null;
    if (!target) throw new NotFoundException('User not found');

    const platform = isPlatformAdmin(requester);
    if (isPlatformAdmin(target) || target.id === requester.id) {
      throw new ForbiddenException('You cannot sign in as this account.');
    }
    if (!platform) {
      if (!isCompanyAdmin(requester)) {
        throw new ForbiddenException('Only admins can sign in as another user.');
      }
      const sameCompany =
        companyIdOf(req.user) &&
        (target.company?.id === companyIdOf(req.user) ||
          (target.companies || []).some((c) => c.id === companyIdOf(req.user)));
      if (!sameCompany) throw new NotFoundException('User not found');
      if (isCompanyAdmin(target)) {
        throw new ForbiddenException('You cannot sign in as another admin.');
      }
    }
    if (target.isActive === false) {
      throw new BadRequestException('That account is deactivated.');
    }

    // Filed under the company that was looked into, not the actor's own.
    const actedOn = platform ? target.company?.id || null : companyIdOf(req.user);
    await this.auditLogService
      .log(
        requester.id,
        'impersonate',
        'user',
        {
          targetUserId: target.id,
          targetEmail: target.email,
          targetCompanyId: actedOn,
          byPlatformAdmin: platform,
        },
        req.ip,
        actedOn,
      )
      .catch(() => undefined);

    return this.authService.impersonate(
      target.id,
      { by: requester.id, scope: platform ? 'platform' : 'company' },
      // A company admin sees the person's work in this company only.
      platform ? undefined : req.user.company,
    );
  }

  /** "Sign in as" is for looking and helping, not for taking the account over. */
  private assertOwnSession(req: any, doing: string) {
    if (this.authService.impersonationOf(req.headers?.authorization)) {
      throw new ForbiddenException(`Return to your own account before ${doing}.`);
    }
  }

  @Post('register')
  @UseGuards(RateLimitGuard)
  @RateLimit(5)
  async register(@Body() body: any) {
    return this.authService.register(body);
  }

  /** Public: used during registration to block Continue when email is taken. */
  @Post('check-email')
  @UseGuards(RateLimitGuard)
  @RateLimit(20)
  async checkEmail(@Body('email') email: string) {
    return this.authService.checkEmailAvailable(email);
  }

  /** Step 1 — create admin account (returns token). */
  @Post('register/account')
  @UseGuards(RateLimitGuard)
  @RateLimit(5)
  async registerAccount(@Body() body: any) {
    return this.authService.registerAccount(body);
  }

  /** Step 2 — create company for the logged-in account. */
  @UseGuards(JwtAuthGuard)
  @Post('register/company')
  async registerCompany(@Request() req, @Body() body: any) {
    // With a company already there this edits its settings: admins only.
    if (companyIdOf(req.user)) {
      this.assertCompanyAdmin(req, 'changing company settings');
      return this.authService.updateRegistrationCompany(req.user.id, body, companyIdOf(req.user));
    }
    return this.authService.registerCompany(req.user.id, body);
  }

  /** Later wizard steps — save company fields as the user continues. */
  @UseGuards(JwtAuthGuard)
  @Patch('register/company')
  async updateRegistrationCompany(@Request() req, @Body() body: any) {
    this.assertCompanyAdmin(req, 'changing company settings');
    return this.authService.updateRegistrationCompany(req.user.id, body, companyIdOf(req.user));
  }

  /** Company settings belong to the active company's admin, in their own session. */
  private assertCompanyAdmin(req: any, doing: string) {
    this.assertOwnSession(req, doing);
    // req.user.roles holds only the active company's roles (see JwtStrategy).
    if (!isCompanyAdmin(req.user)) {
      throw new ForbiddenException('Only a company admin can change company settings.');
    }
  }

  @UseGuards(JwtAuthGuard)
  @Post('switch-company')
  async switchCompany(@Request() req, @Body('companyId') companyId: string) {
    return this.authService.switchCompany(
      req.user.id,
      companyId,
      this.authService.impersonationOf(req.headers?.authorization),
    );
  }

  @UseGuards(JwtAuthGuard)
  @Get('my-workspaces')
  async getMyWorkspaces(@Request() req) {
    return this.authService.getMyWorkspaces(req.user.id);
  }

  @UseGuards(JwtAuthGuard)
  @Get('profile')
  async getProfile(@Request() req) {
    const user = req.user;
    if (!user) {
      throw new UnauthorizedException('User not found');
    }
    return {
      id: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      name: `${user.firstName || ''} ${user.lastName || ''}`.trim(),
      phone: user.phone,
      company: sessionCompany(user.company),
      companies: (user.companies || []).map(sessionCompany),
      department: user.department,
      role: user.roles?.[0]?.name || 'Employee',
      roles: user.roles,
      permissions: this.authService.flattenPermissions(user),
      // A new email waiting for the code sent to the current address.
      pendingEmail: user.pendingEmail || null,
    };
  }

  // Update logged-in user profile
  @UseGuards(JwtAuthGuard)
  @Patch('profile')
  async updateProfile(@Request() req, @Body() body: any) {
    // req.user is the full User entity from JwtStrategy
    this.assertOwnSession(req, 'changing the profile');
    const { user, requestedEmail } = await this.userService.updateProfile(req.user.id, body);
    // A new email only applies after the code sent to the old address is confirmed.
    const emailChange = requestedEmail
      ? await this.authService.startEmailChange(req.user.id, requestedEmail)
      : null;
    return {
      ...(user as any).toJSON(),
      company: sessionCompany(user.company),
      companies: (user.companies || []).map(sessionCompany),
      ...(emailChange
        ? {
            emailChange,
            message: `We sent a code to ${emailChange.sentTo}. Enter it to finish changing your email.`,
          }
        : {}),
    };
  }

  /** Finish an email change with the code sent to the old address. */
  @UseGuards(JwtAuthGuard, RateLimitGuard)
  @RateLimit(10)
  @Post('profile/email/confirm')
  async confirmEmailChange(@Request() req, @Body('code') code: string) {
    this.assertOwnSession(req, 'changing the email');
    const result = await this.authService.confirmEmailChange(req.user.id, code);
    this.auditLogService
      .log(req.user.id, 'EMAIL_CHANGED', 'user', { userId: req.user.id, from: req.user.email, to: result.email }, req.ip, companyIdOf(req.user))
      .catch(() => undefined);
    return result;
  }

  @UseGuards(JwtAuthGuard, RateLimitGuard)
  @RateLimit(5)
  @Post('profile/email/resend')
  async resendEmailChange(@Request() req) {
    this.assertOwnSession(req, 'changing the email');
    return this.authService.resendEmailChange(req.user.id);
  }

  @UseGuards(JwtAuthGuard)
  @Post('profile/email/cancel')
  async cancelEmailChange(@Request() req) {
    this.assertOwnSession(req, 'changing the email');
    return this.authService.cancelEmailChange(req.user.id);
  }

  // Change own password (admin or any logged-in user)
  @UseGuards(JwtAuthGuard)
  @Patch('change-password')
  async changePassword(@Request() req, @Body() dto: ChangePasswordDto) {
    this.assertOwnSession(req, 'changing the password');
    const result = await this.authService.changeOwnPassword(
      req.user.id,
      dto.currentPassword,
      dto.newPassword,
      req.user.company,
    );
    this.auditLogService
      .log(req.user.id, 'PASSWORD_CHANGED', 'user', { userId: req.user.id }, req.ip, companyIdOf(req.user))
      .catch(() => undefined);
    return result;
  }

  /** Record Face ID or a fingerprint for this phone. The biometric stays on the device. */
  @UseGuards(JwtAuthGuard)
  @Post('biometric/register')
  async registerBiometric(@Request() req, @Body() dto: RegisterBiometricDto) {
    this.assertOwnSession(req, 'turning on biometric login');
    return this.authService.registerBiometric(req.user.id, dto);
  }

  @UseGuards(JwtAuthGuard)
  @Get('biometric')
  async listBiometrics(@Request() req) {
    return this.authService.listBiometrics(req.user.id);
  }

  @UseGuards(JwtAuthGuard)
  @Post('biometric/revoke')
  async revokeBiometric(@Request() req, @Body() dto: RevokeBiometricDto) {
    this.assertOwnSession(req, 'turning off biometric login');
    return this.authService.revokeBiometric(req.user.id, dto?.deviceId);
  }

  /** Sign in with the secret this phone saved after Face ID or a fingerprint. */
  @Post('biometric/login')
  @UseGuards(RateLimitGuard)
  @RateLimit(10)
  async loginWithBiometric(@Body() dto: BiometricLoginDto) {
    return this.authService.loginWithBiometric(dto);
  }
}
