import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Company } from '../../companies/company.entity';
import { User } from '../../users/user.entity';
import { NotificationsService } from '../../notifications/notifications.service';
import { MailService } from '../../mail/mail.service';

@Injectable()
export class EmployeeListener {
  private readonly logger = new Logger(EmployeeListener.name);

  constructor(
    private readonly notificationsService: NotificationsService,
    private readonly mailService: MailService,
    @InjectRepository(Company)
    private readonly companyRepository: Repository<Company>,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
  ) {}

  /** This company's admins and HR, minus the person who acted. */
  private async adminIds(companyId: string, exceptUserId?: string): Promise<string[]> {
    if (!companyId) return [];
    const rows = await this.userRepository.createQueryBuilder('user')
      .leftJoin('user.company', 'main')
      .leftJoin('user.companies', 'extra')
      .innerJoin('user.roles', 'role')
      .leftJoin('role.company', 'roleCompany')
      .where('(main.id = :companyId OR extra.id = :companyId)', { companyId })
      .andWhere('(roleCompany.id = :companyId OR roleCompany.id IS NULL)', { companyId })
      .andWhere('user.isActive = true')
      .andWhere('LOWER(TRIM(role.name)) IN (:...names)', { names: ['admin', 'administrator', 'owner', 'hr', 'hr manager', 'hr admin', 'ceo', 'founder', 'ceo & founder'] })
      .select(['user.id'])
      .distinct(true)
      .getMany();
    return rows.map((u) => u.id).filter((id) => id && id !== exceptUserId);
  }

  private async push(companyId: string, userIds: string[], title: string, message: string, metadata: any) {
    const ids = [...new Set(userIds.filter(Boolean))];
    if (!ids.length) return;
    await this.notificationsService.send({
      title, message, type: 'push',
      recipientFilter: 'custom',
      recipientIds: ids,
      companyId,
      metadata,
    } as any);
  }

  private async nameOf(userId?: string | null): Promise<string> {
    if (!userId) return 'An employee';
    const u = await this.userRepository.findOne({ where: { id: userId }, select: ['id', 'firstName', 'lastName', 'email'] });
    return [u?.firstName, u?.lastName].filter(Boolean).join(' ').trim() || u?.email || 'An employee';
  }

  /** Status changes are told to the other admins (a record of who ended whose access) and, while they still work here, to the person. */
  @OnEvent('employee.status.changed', { async: true })
  async handleStatusChanged(payload: {
    employeeId: string; userId?: string | null; companyId: string; from?: string | null; to: string;
    exited: boolean; actorUserId?: string; actorName?: string;
  }) {
    try {
      const name = await this.nameOf(payload.userId);
      const by = payload.actorName ? ` by ${payload.actorName}` : '';
      await this.push(payload.companyId, await this.adminIds(payload.companyId, payload.actorUserId),
        'Employee status changed', `${name}: ${payload.from || 'none'} to ${payload.to}${by}.${payload.exited ? ' Their login is turned off.' : ''}`,
        { type: 'employee_status', employeeId: payload.employeeId, severity: payload.exited ? 'warning' : 'info' });
      if (!payload.exited && payload.userId && payload.userId !== payload.actorUserId) {
        await this.push(payload.companyId, [payload.userId], 'Your status changed',
          `Your employee status is now ${payload.to}.`, { type: 'employee_status' });
      }
    } catch (err) {
      this.logger.error(`[EmployeeListener] Status change notice failed: ${err.message}`);
    }
  }

  @OnEvent('employee.removed', { async: true })
  async handleRemoved(payload: { employeeId: string; userId?: string | null; companyId: string; actorUserId?: string; actorName?: string }) {
    try {
      const name = await this.nameOf(payload.userId);
      await this.push(payload.companyId, await this.adminIds(payload.companyId, payload.actorUserId),
        'Employee removed', `${name} was removed${payload.actorName ? ` by ${payload.actorName}` : ''}.`,
        { type: 'employee_removed', employeeId: payload.employeeId, severity: 'warning' });
    } catch (err) {
      this.logger.error(`[EmployeeListener] Removal notice failed: ${err.message}`);
    }
  }

  private async getAdminEmails(companyId: string): Promise<string[]> {
    const adminEmails: string[] = [];
    try {
      const company = await this.companyRepository.findOne({ where: { id: companyId } });
      if (!company) return [];

      if (company.email) {
        adminEmails.push(company.email.trim());
      }

      if (company.attendanceAlertEmails) {
        const configuredEmails = company.attendanceAlertEmails
          .split(',')
          .map(email => email.trim())
          .filter(Boolean);
        adminEmails.push(...configuredEmails);
      }
    } catch (err) {
      this.logger.error(`[EmployeeListener] Failed to resolve admin emails: ${err.message}`);
    }
    return [...new Set(adminEmails)].filter(email => !!email);
  }

  @OnEvent('employee.created', { async: true })
  async handleEmployeeCreatedEvent(payload: {
    employeeId: string;
    userId: string;
    email: string;
    firstName: string;
    lastName: string;
    companyId: string;
    companyName: string;
    password?: string;
  }) {
    this.logger.log(`[EmployeeListener] Handling employee.created event for ${payload.email}`);
    try {
      // 1. Notify Employee
      await this.notificationsService.send({
        title: 'Welcome to the Team!',
        message: `Hello ${payload.firstName}, congratulations! You have been successfully added as an employee to ${payload.companyName}. We are excited to have you on board.`,
        type: 'both',
        recipientFilter: 'employees',
        recipientIds: [payload.userId],
        recipientEmails: [payload.email], // Explicity provide email to guarantee delivery
        companyId: payload.companyId,
        metadata: {
          type: 'WELCOME',
          employeeId: payload.employeeId,
          email: payload.email,
          companyName: payload.companyName,
          // Email only (NotificationsService keeps it out of history and push).
          // No made-up default: if none was set, the email shows no password.
          ...(payload.password ? { password: payload.password } : {}),
        },
      });

      // 2. Notify Admins
      const adminEmails = await this.getAdminEmails(payload.companyId);
      for (const email of adminEmails) {
        await this.mailService.sendAdminEmployeeCreatedEmail(email, {
          employeeName: `${payload.firstName} ${payload.lastName}`.trim(),
          employeeEmail: payload.email,
          companyName: payload.companyName,
        });
      }

      await this.notificationsService.send({
        title: 'New Employee Added',
        message: `${payload.firstName} ${payload.lastName} has been added to the system.`,
        type: 'push',
        recipientFilter: 'admin',
        companyId: payload.companyId,
        metadata: { type: 'employee_created', severity: 'success' },
      });

    } catch (err) {
      this.logger.error(`[EmployeeListener] Failed to send welcome notification for ${payload.email}: ${err.message}`);
    }
  }

  @OnEvent('employee.roles.updated', { async: true })
  async handleEmployeeRolesUpdatedEvent(payload: {
    userId: string;
    email: string;
    firstName: string;
    lastName: string;
    companyId: string;
    roles: string[];
  }) {
    this.logger.log(`[EmployeeListener] Handling employee.roles.updated event for ${payload.email}`);
    try {
      const employeeName = `${payload.firstName || ''} ${payload.lastName || ''}`.trim();

      // 1. Notify Employee
      await this.mailService.sendRoleAssignmentNotification(payload.email, {
        employeeName,
        roles: payload.roles,
      });

      await this.notificationsService.send({
        title: 'Role Updated',
        message: `Your account roles have been updated to: ${payload.roles.join(', ')}.`,
        type: 'push',
        recipientFilter: 'custom',
        recipientIds: [payload.userId],
        companyId: payload.companyId,
        metadata: { type: 'role_update', severity: 'info' },
      });

      // 2. Notify Admins
      const adminEmails = await this.getAdminEmails(payload.companyId);
      for (const email of adminEmails) {
        await this.mailService.sendAdminEmployeeUpdatedEmail(email, {
          employeeName,
          employeeEmail: payload.email,
          roles: payload.roles.join(', '),
        });
      }

      await this.notificationsService.send({
        title: 'Employee Roles Updated',
        message: `${employeeName}'s roles have been updated to: ${payload.roles.join(', ')}.`,
        type: 'push',
        recipientFilter: 'admin',
        companyId: payload.companyId,
        metadata: { type: 'role_update', severity: 'info' },
      });

    } catch (err) {
      this.logger.error(`[EmployeeListener] Failed to send role update notification for ${payload.email}: ${err.message}`);
    }
  }
}
