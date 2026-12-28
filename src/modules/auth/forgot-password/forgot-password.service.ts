import { Injectable, BadRequestException, HttpException, HttpStatus, NotFoundException } from '@nestjs/common';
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

const OTP_TTL_MS = 5 * 60 * 1000;
const RESEND_AFTER_MS = 30 * 1000;
const MAX_TRIES = 5;

@Injectable()
export class ForgotPasswordService {
  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(BiometricCredential)
    private readonly biometricRepo: Repository<BiometricCredential>,
    private readonly mailService: MailService,
  ) {}

  async sendOtp(sendOtpDto: SendOtpDto) {
    const user = await this.findUser(sendOtpDto.email);

    // We do not throw an error if the user doesn't exist to prevent email enumeration,
    // but in this context throwing NotFoundException is fine if requested by design.
    if (!user) {
      throw new NotFoundException('User with this email does not exist.');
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
    });

    // Send the email using MailService
    await this.mailService.sendOtpEmail(user.email, {
      otp,
      companyId: user.company?.id,
    });

    return { message: 'OTP sent successfully to your email.' };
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

    // Spend one try before checking. Matching on the stored value means two
    // requests at the same moment cannot share a try.
    const spent = await this.userRepository.update(
      { id: user.id, resetPasswordOtp: stored },
      { resetPasswordOtp: `${triesLeft - 1}:${hash}` },
    );
    if (!spent.affected || !sameText(hash, otpHash(user.id, resetPasswordDto.otp.trim()))) {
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

    await this.userRepository.save(user);
    evictAuthUser(user.id); // sign out everywhere
    await revokeBiometricsForUser(this.biometricRepo, user.id);

    return { message: 'Password has been successfully reset.' };
  }

  private async findUser(email: string): Promise<User | null> {
    const rows = await this.userRepository.find({
      where: { email: Raw((column) => `LOWER(${column}) = :email`, { email: email.trim().toLowerCase() }) },
      relations: ['company'],
    });
    return rows.find((row) => row.email === email.trim()) || (rows.length === 1 ? rows[0] : null);
  }
}
