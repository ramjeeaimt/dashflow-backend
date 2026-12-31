import { Injectable, BadRequestException, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Raw, Repository } from 'typeorm';
import { User } from '../../users/user.entity';
import { MailService } from '../../mail/mail.service';
import { SendOtpDto, ResetPasswordDto } from './dto/forgot-password.dto';
import { BiometricCredential } from '../biometric-credential.entity';
import { revokeBiometricsForUser } from '../revoke-biometrics';
import { evictAuthUser } from '../auth-cache';
import { otpHash, sameText } from '../token.util';
import * as crypto from 'crypto';
import * as bcrypt from 'bcryptjs';
import { NotificationsService } from '../../notifications/notifications.service';
import { AuditLogService } from '../../audit-logs/audit-log.service';

const OTP_TTL_MS = 5 * 60 * 1000;
const RESEND_AFTER_MS = 30 * 1000;
const MAX_TRIES = 5;
/** Per email, per hour: codes that may be sent, and wrong tries over all codes. */
const WINDOW_MS = 60 * 60 * 1000;
const MAX_SENDS_PER_WINDOW = 5;
const MAX_FAILS_PER_WINDOW = 10;

/** Same answer whether or not the email has an account (no account lookups). */
const SENT_MESSAGE = 'If an account uses this email, a code has been sent to it.';

@Injectable()
export class ForgotPasswordService {
  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(BiometricCredential)
    private readonly biometricRepo: Repository<BiometricCredential>,
    private readonly mailService: MailService,
    private readonly notificationsService: NotificationsService,
    private readonly auditLogs: AuditLogService,
  ) {}

  private readonly logger = new Logger(ForgotPasswordService.name);

  /** The hour's counters, started again once the hour is over. */
  private windowOf(user: User) {
    const start = user.resetOtpWindowStart ? new Date(user.resetOtpWindowStart).getTime() : 0;
    if (!start || Date.now() - start >= WINDOW_MS) {
      return { start: new Date(), sends: 0, fails: 0, endsAt: Date.now() + WINDOW_MS };
    }
    return { start: new Date(start), sends: user.resetOtpSends || 0, fails: user.resetOtpFails || 0, endsAt: start + WINDOW_MS };
  }

  private tooMany(endsAt: number): never {
    const minutes = Math.max(1, Math.ceil((endsAt - Date.now()) / 60000));
    throw new HttpException(
      `Too many attempts. Please try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  async sendOtp(sendOtpDto: SendOtpDto) {
    const user = await this.findUser(sendOtpDto.email);

    // The same answer for unknown emails, so this cannot be used to find accounts.
    if (!user) {
      return { message: SENT_MESSAGE };
    }

    const window = this.windowOf(user);
    if (window.sends >= MAX_SENDS_PER_WINDOW || window.fails >= MAX_FAILS_PER_WINDOW) {
      this.tooMany(window.endsAt);
    }

    // Asking again straight away would hand out a fresh set of guesses.
    const sentAt = user.resetPasswordOtpExpires
      ? new Date(user.resetPasswordOtpExpires).getTime() - OTP_TTL_MS
      : 0;
    if (user.resetPasswordOtp && Date.now() - sentAt < RESEND_AFTER_MS) {
      throw new HttpException(
        'A code was just sent. Please wait a few seconds before asking for another.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const otp = crypto.randomInt(100000, 1000000).toString();
    await this.userRepository.update(user.id, {
      resetPasswordOtp: `${MAX_TRIES}:${otpHash(user.id, otp)}`,
      resetPasswordOtpExpires: new Date(Date.now() + OTP_TTL_MS),
      resetOtpWindowStart: window.start,
      resetOtpSends: window.sends + 1,
      resetOtpFails: window.fails,
    });

    // Send the email using MailService
    await this.mailService.sendOtpEmail(user.email, {
      otp,
      companyId: user.company?.id,
    });

    return { message: SENT_MESSAGE };
  }

  async resetPassword(resetPasswordDto: ResetPasswordDto) {
    const user = await this.findUser(resetPasswordDto.email);

    if (!user) {
      throw new BadRequestException('Invalid email or OTP.');
    }

    const stored = user.resetPasswordOtp || '';
    const [triesLeft, hash] = [Number(stored.split(':')[0]), stored.split(':')[1] || ''];
    const live =
      hash && triesLeft > 0 && user.resetPasswordOtpExpires && user.resetPasswordOtpExpires > new Date();
    if (!live) throw new BadRequestException('Invalid or expired OTP.');

    // Wrong tries count across every code in the hour, not just this one.
    const window = this.windowOf(user);
    if (window.fails >= MAX_FAILS_PER_WINDOW) this.tooMany(window.endsAt);

    // Spend one try before checking. Matching on the stored value means two
    // requests at the same moment cannot share a try.
    const spent = await this.userRepository.update(
      { id: user.id, resetPasswordOtp: stored },
      { resetPasswordOtp: `${triesLeft - 1}:${hash}` },
    );
    if (!spent.affected || !sameText(hash, otpHash(user.id, resetPasswordDto.otp.trim()))) {
      await this.userRepository
        .update(user.id, { resetOtpWindowStart: window.start, resetOtpFails: window.fails + 1 })
        .catch(() => undefined);
      throw new BadRequestException('Invalid or expired OTP.');
    }

    // Hash the new password
    // Note: If user.entity.ts has @BeforeUpdate() hook for hashPassword, we just set the plain text
    // Let's set it in plain text, TypeORM subscriber will hash it.
    // However, to be safe, we manually hash it if hook relies on specific conditions.
    const hashedPassword = await bcrypt.hash(resetPasswordDto.newPassword, 10);
    user.password = hashedPassword;

    // Clear the OTP fields
    user.resetPasswordOtp = null as any;
    user.resetPasswordOtpExpires = null as any;

    user.resetOtpFails = 0;
    user.resetOtpSends = 0;
    user.resetOtpWindowStart = null;

    await this.userRepository.save(user);
    evictAuthUser(user.id); // sign out everywhere
    await revokeBiometricsForUser(this.biometricRepo, user.id);
    this.notifyReset(user);
    this.auditLogs
      .log(user.id, 'PASSWORD_RESET', 'user', { userId: user.id, by: 'email code' }, undefined, user.company?.id || null)
      .catch(() => undefined);

    return { message: 'Password has been successfully reset.' };
  }

  /** "Your password was reset" to the owner: the main warning of a takeover. */
  private notifyReset(user: User) {
    const title = 'Your password was reset';
    const message =
      'The password of your account was just reset with a code sent to this email. If this was not you, reset it again now and tell your company admin.';
    const companyId = user.company?.id;
    const done = companyId
      ? this.notificationsService.send({
          title,
          message,
          type: 'both',
          recipientFilter: 'custom',
          recipientIds: [user.id],
          companyId,
          metadata: { type: 'PASSWORD_RESET' },
        })
      : this.mailService.sendCustomEmail({ to: user.email, subject: title, html: `<p>${message}</p>` });
    Promise.resolve(done).catch((err) => this.logger.warn(`Reset notice failed: ${err?.message || err}`));
  }

  private async findUser(email: string): Promise<User | null> {
    const rows = await this.userRepository.find({
      where: { email: Raw((column) => `LOWER(${column}) = :email`, { email: email.trim().toLowerCase() }) },
      relations: ['company'],
    });
    return rows.find((row) => row.email === email.trim()) || (rows.length === 1 ? rows[0] : null);
  }
}
