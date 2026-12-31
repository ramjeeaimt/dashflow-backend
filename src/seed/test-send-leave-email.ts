import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app.module';
import { MailService } from '../modules/mail/mail.service';

/**
 * Sends one test "leave approved" email through the same path real leave
 * emails use (MailService.sendLeaveStatusEmail, called by the leave listener).
 * Usage: TEST_LEAVE_EMAIL=someone@example.com npx ts-node src/seed/test-send-leave-email.ts
 */
async function run() {
  const to = process.env.TEST_LEAVE_EMAIL;
  if (!to) {
    console.log('Set TEST_LEAVE_EMAIL to the address that should get the test email. Nothing was sent.');
    return;
  }
  const app = await NestFactory.createApplicationContext(AppModule);
  try {
    const mailService = app.get(MailService);
    const today = new Date().toISOString().slice(0, 10);
    console.log(`Sending a test leave email to ${to}...`);
    await mailService.sendLeaveStatusEmail(to, {
      employeeName: 'Test Employee',
      status: 'APPROVED',
      startDate: today,
      endDate: today,
      userReason: 'Test',
      adminComment: 'Approved by automated test',
      companyId: process.env.TEST_LEAVE_COMPANY_ID || undefined,
    });
    console.log('Test leave email sent.');
  } catch (err) {
    console.error('Error sending leave email:', err);
    process.exitCode = 1;
  } finally {
    await app.close();
  }
}

run();
