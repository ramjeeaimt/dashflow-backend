import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  UseGuards,
  Request,
  ForbiddenException,
} from '@nestjs/common';
import { EmailTemplatesService } from './email-templates.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { EmailTemplate } from './email-template.entity';
import { AbilityFactory, Action } from '../access-control/ability.factory';
import { companyIdOf, isPlatformAdmin } from '../../common/platform';

/**
 * Email templates belong to one company. People who send notifications or
 * payslip emails may read them; people who send notifications or run
 * payroll may change them. Plain employees may do neither.
 */
@Controller('email-templates')
@UseGuards(JwtAuthGuard)
export class EmailTemplatesController {
  constructor(
    private readonly emailTemplatesService: EmailTemplatesService,
    private readonly abilityFactory: AbilityFactory,
  ) {}

  private companyOf(req: any): string {
    const companyId = companyIdOf(req.user);
    if (!companyId) {
      throw new ForbiddenException('Company ID is required for email templates');
    }
    return companyId;
  }

  private assertAllowed(req: any, write: boolean) {
    if (isPlatformAdmin(req.user)) return;
    const ability = this.abilityFactory.createForUser(req.user);
    const rules: Array<[Action, string]> = write
      ? [
          [Action.Create, 'notification'],
          [Action.Update, 'payroll'],
        ]
      : [
          [Action.Read, 'notification'],
          [Action.Create, 'notification'],
          [Action.Update, 'payroll'],
          [Action.Update, 'employee'],
          [Action.Read, 'client'],
        ];
    if (!rules.some(([action, subject]) => ability.can(action, subject))) {
      throw new ForbiddenException('You do not have permission to manage email templates.');
    }
  }

  @Post()
  create(@Request() req: any, @Body() createDto: Partial<EmailTemplate>) {
    this.assertAllowed(req, true);
    return this.emailTemplatesService.create(this.companyOf(req), createDto);
  }

  @Get()
  findAll(@Request() req: any) {
    this.assertAllowed(req, false);
    return this.emailTemplatesService.findAll(this.companyOf(req));
  }

  @Get(':id')
  findOne(@Request() req: any, @Param('id') id: string) {
    this.assertAllowed(req, false);
    return this.emailTemplatesService.findOne(id, this.companyOf(req));
  }

  @Patch(':id')
  update(@Request() req: any, @Param('id') id: string, @Body() updateDto: Partial<EmailTemplate>) {
    this.assertAllowed(req, true);
    return this.emailTemplatesService.update(id, this.companyOf(req), updateDto);
  }

  @Delete(':id')
  remove(@Request() req: any, @Param('id') id: string) {
    this.assertAllowed(req, true);
    return this.emailTemplatesService.remove(id, this.companyOf(req));
  }
}
