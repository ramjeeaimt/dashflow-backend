import { Controller, Post, Body, HttpCode, HttpStatus, UseGuards } from '@nestjs/common';
import { RateLimit, RateLimitGuard } from '../rate-limit.guard';
import { ForgotPasswordService } from './forgot-password.service';
import { SendOtpDto, ResetPasswordDto } from './dto/forgot-password.dto';

@Controller('auth/forgot-password')
export class ForgotPasswordController {
  constructor(private readonly forgotPasswordService: ForgotPasswordService) {}

  @Post('send-otp')
  @UseGuards(RateLimitGuard)
  @RateLimit(5)
  @HttpCode(HttpStatus.OK)
  async sendOtp(@Body() sendOtpDto: SendOtpDto) {
    return this.forgotPasswordService.sendOtp(sendOtpDto);
  }

  @Post('reset')
  @UseGuards(RateLimitGuard)
  @RateLimit(10)
  @HttpCode(HttpStatus.OK)
  async resetPassword(@Body() resetPasswordDto: ResetPasswordDto) {
    return this.forgotPasswordService.resetPassword(resetPasswordDto);
  }
}
