import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuditLog } from './audit-log.entity';

@Injectable()
export class AuditLogService {
  constructor(
    @InjectRepository(AuditLog)
    private readonly auditLogRepository: Repository<AuditLog>,
  ) {}

  /**
   * Writes one audit row. `companyId` is the company acted on; when not given
   * it is taken from details.companyId / details.targetCompanyId.
   */
  async log(
    userId: string,
    action: string,
    resource: string,
    details?: any,
    ipAddress?: string,
    companyId?: string | null,
  ) {
    const auditLog = this.auditLogRepository.create({
      userId,
      action,
      resource,
      details,
      ipAddress,
      companyId: companyId ?? details?.companyId ?? details?.targetCompanyId ?? null,
    });
    return this.auditLogRepository.save(auditLog);
  }

  // Company-scoped recent logs, filtered and limited in SQL — for the dashboard
  // feed. Rows carry the company acted on; older rows without it fall back to
  // the actor's main company.
  async findRecentForCompany(companyId: string, limit = 50) {
    return this.auditLogRepository
      .createQueryBuilder('log')
      .leftJoinAndSelect('log.user', 'user')
      .leftJoin('user.company', 'company')
      .where(
        '(log.companyId = :companyId OR (log.companyId IS NULL AND company.id = :companyId))',
        { companyId },
      )
      .orderBy('log.createdAt', 'DESC')
      .take(Math.min(Math.max(limit, 1), 200))
      .getMany();
  }
}
