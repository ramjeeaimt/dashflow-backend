import { Module, Global } from '@nestjs/common';
import { MailerModule } from '@nestjs-modules/mailer';
import { HandlebarsAdapter } from '@nestjs-modules/mailer/adapters/handlebars.adapter';
import { ConfigService } from '@nestjs/config';
import { join } from 'path';
import { existsSync } from 'fs';
import { MailService } from './mail.service';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Company } from '../companies/company.entity';
import { EmailTemplate } from '../email-templates/email-template.entity';
import * as handlebars from 'handlebars';

// Register the eq helper globally so it works for all Handlebars templates
handlebars.registerHelper('eq', function (v1, v2) {
  return v1 === v2;
});

// Templates sit next to this file in dist (nest-cli copies them) and under
// src when run from source or bundled by Vercel. Use whichever exists.
const templateDir = [
  join(__dirname, 'templates'),
  join(process.cwd(), 'dist', 'modules', 'mail', 'templates'),
  join(process.cwd(), 'src', 'modules', 'mail', 'templates'),
].find((dir) => existsSync(dir)) || join(process.cwd(), 'src', 'modules', 'mail', 'templates');

@Global()
@Module({
  imports: [
    TypeOrmModule.forFeature([Company, EmailTemplate]),
    MailerModule.forRootAsync({
      useFactory: (config: ConfigService) => ({
        transport: {
          host: config.get('MAIL_HOST') || 'smtp.gmail.com',
          port: config.get('MAIL_PORT') || 465,
          secure: true, // Switched to 465 SSL connection
          // Certificates are checked. Only for a mail server with a
          // self-signed certificate set MAIL_TLS_INSECURE=true.
          tls: {
            rejectUnauthorized: config.get('MAIL_TLS_INSECURE') !== 'true',
          },
          auth: {
            user: config.get('MAIL_USER'),
            pass: config.get('MAIL_PASS'),
          },
        },
        defaults: {
          from: config.get('MAIL_FROM') || '"Difmo Pvt Ltd" <info@difmo.com>',
        },
        template: {
          dir: templateDir,
          adapter: new HandlebarsAdapter(),
          options: {
            strict: true,
          },
        },
      }),
      inject: [ConfigService],
    }),
  ],
  providers: [MailService],
  exports: [MailerModule, MailService],
})
export class MailModule { }

// NOTE: If emails are not being delivered, ensure the following env vars are set for the backend:
// MAIL_HOST, MAIL_PORT, MAIL_USER, MAIL_PASS
// Example (.env):
// MAIL_HOST=smtp.gmail.com
// MAIL_PORT=465
// MAIL_USER=your-email@gmail.com
// MAIL_PASS=your-app-password-or-smtp-password
