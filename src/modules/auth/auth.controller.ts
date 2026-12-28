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
import { AuthService } from './auth.service';
import { JwtAuthGuard } from './jwt-auth.guard';
import { UserService } from '../users/user.service';
import { AuditLogService } from '../audit-logs/audit-log.service';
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
  async login(@Body() req) {
    const startTime = Date.now();
    console.log(`[AuthFlow] Login attempt for: ${req.email}`);

    const user = await this.authService.validateUser(req.email, req.password);
    if (!user) {
      console.warn(`[AuthFlow] Invalid credentials for: ${req.email} (Time: ${Date.now() - startTime}ms)`);
      throw new UnauthorizedException('Invalid email or password');
    }
    if (user.isActive === false) {
      console.warn(`[AuthFlow] Login blocked for deactivated account: ${req.email}`);
      throw new UnauthorizedException('Your account has been deactivated. Please contact your HR team.');
    }
    if (!isPlatformAdmin(user) && (user.company?.status === 'blocked' || user.company?.isDeleted)) {
      throw new UnauthorizedException('This workspace has been suspended. Please contact support.');
    }

    const response = await this.authService.login(user);
    console.log(`[AuthFlow] Login SUCCESS for: ${req.email} (Time: ${Date.now() - startTime}ms)`);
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

    await this.auditLogService
      .log(requester.id, 'impersonate', 'user', {
        targetUserId: target.id,
        targetEmail: target.email,
        targetCompanyId: target.company?.id || null,
        byPlatformAdmin: platform,
      })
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
  async register(@Body() body: any) {
    return this.authService.register(body);
  }

  /** Public: used during registration to block Continue when email is taken. */
  @Post('check-email')
  async checkEmail(@Body('email') email: string) {
    return this.authService.checkEmailAvailable(email);
  }

  /** Step 1 — create admin account (returns token). */
  @Post('register/account')
  async registerAccount(@Body() body: any) {
    return this.authService.registerAccount(body);
  }

  /** Step 2 — create company for the logged-in account. */
  @UseGuards(JwtAuthGuard)
  @Post('register/company')
  async registerCompany(@Request() req, @Body() body: any) {
    return this.authService.registerCompany(req.user.id, body);
  }

  /** Later wizard steps — save company fields as the user continues. */
  @UseGuards(JwtAuthGuard)
  @Patch('register/company')
  async updateRegistrationCompany(@Request() req, @Body() body: any) {
    return this.authService.updateRegistrationCompany(req.user.id, body);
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
      company: user.company,
      companies: user.companies || [],
      department: user.department,
      role: user.roles?.[0]?.name || 'Employee',
      roles: user.roles,
      permissions: this.authService.flattenPermissions(user),
    };
  }

  // Update logged-in user profile
  @UseGuards(JwtAuthGuard)
  @Patch('profile')
  async updateProfile(@Request() req, @Body() body: any) {
    // req.user is the full User entity from JwtStrategy
    return this.userService.updateProfile(req.user.id, body);
  }

  // Change own password (admin or any logged-in user)
  @UseGuards(JwtAuthGuard)
  @Patch('change-password')
  async changePassword(@Request() req, @Body() dto: ChangePasswordDto) {
    this.assertOwnSession(req, 'changing the password');
    return this.authService.changeOwnPassword(req.user.id, dto.newPassword, req.user.company);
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
    return this.authService.revokeBiometric(req.user.id, dto?.deviceId);
  }

  /** Sign in with the secret this phone saved after Face ID or a fingerprint. */
  @Post('biometric/login')
  async loginWithBiometric(@Body() dto: BiometricLoginDto) {
    return this.authService.loginWithBiometric(dto);
  }
}
