import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { Payroll } from '../finance/entities/payroll.entity';
import { EmployeeExit } from '../offboarding/employee-exit.entity';
import { EmployeePrivateDetails } from './hr.entities';
import { HrContext, dateOnly, employeeName, round2, todayIst } from './hr.common';
import { LeavePolicyService } from './leave-policy.service';

const ACTIVE = ['active', 'Active'];

@Injectable()
export class ReportsService {
  constructor(
    private readonly ctx: HrContext,
    private readonly leavePolicy: LeavePolicyService,
    @InjectRepository(Payroll) private readonly payrolls: Repository<Payroll>,
    @InjectRepository(EmployeeExit) private readonly exits: Repository<EmployeeExit>,
    @InjectRepository(EmployeePrivateDetails) private readonly details: Repository<EmployeePrivateDetails>,
  ) {}

  /**
   * Workforce report for a period: headcount, joiners and leavers, attrition,
   * department mix, tenure, payroll cost, leave liability and upcoming
   * confirmations. Default period: the last 12 months.
   */
  async summary(user: any, from?: string, to?: string) {
    this.ctx.assertHr(user);
    const companyId = this.ctx.companyId(user);
    const today = todayIst();
    const end = to || today;
    const start = from || `${Number(end.slice(0, 4)) - 1}${end.slice(4, 10)}`;

    // Removed (soft-deleted) people still count in past headcount and joiners.
    const everyone = await this.ctx.employees.find({
      where: { companyId },
      relations: ['user', 'department', 'designation', 'company'],
    });
    const all = everyone.filter((e) => !e.isDeleted);
    const active = all.filter((e) => ACTIVE.includes(e.status));
    const exits = await this.exits.find({ where: { companyId, status: 'completed' } as any });
    const leftInPeriod = exits.filter((x) => x.lastWorkingDay && x.lastWorkingDay >= start && x.lastWorkingDay <= end);
    const joinedInPeriod = everyone.filter((e) => {
      const h = dateOnly(e.hireDate);
      return h && h >= start && h <= end;
    });

    // Average headcount = mean of the counts at the start and the end of the period
    // Leaving date: the exit's last working day, or (removed without an exit) the day the record was removed.
    const exitDay = new Map<string, string>();
    for (const e of everyone) if (e.isDeleted) exitDay.set(e.id, dateOnly(e.updatedAt) || today);
    for (const x of exits) if (x.lastWorkingDay) exitDay.set(x.employeeId, dateOnly(x.lastWorkingDay)!);
    const headcountOn = (date: string) =>
      everyone.filter((e) => {
        const h = dateOnly(e.hireDate);
        const gone = exitDay.get(e.id);
        return h && h <= date && !(gone && gone < date);
      }).length;
    const startCount = headcountOn(start);
    const endCount = headcountOn(end);
    const avg = (startCount + endCount) / 2 || 1;

    // Monthly trend: joiners, leavers and headcount at month end
    const trend: any[] = [];
    const cursor = new Date(`${start.slice(0, 7)}-01T00:00:00Z`);
    const stop = new Date(`${end.slice(0, 7)}-01T00:00:00Z`);
    while (cursor <= stop && trend.length < 36) {
      const ym = cursor.toISOString().slice(0, 7);
      const last = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
      trend.push({
        month: ym,
        joiners: everyone.filter((e) => dateOnly(e.hireDate)?.startsWith(ym)).length,
        leavers: exits.filter((x) => x.lastWorkingDay?.startsWith(ym)).length,
        headcount: headcountOn(last > today ? today : last),
      });
      cursor.setUTCMonth(cursor.getUTCMonth() + 1);
    }

    const byKey = (rows: any[], key: (e: any) => string) => {
      const m = new Map<string, number>();
      for (const r of rows) m.set(key(r), (m.get(key(r)) || 0) + 1);
      return [...m.entries()].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count);
    };

    const tenureBand = (e: any) => {
      const h = dateOnly(e.hireDate);
      if (!h) return 'Unknown';
      const years = (Date.parse(today) - Date.parse(h)) / (365.25 * 86400000);
      if (years < 1) return '< 1 year';
      if (years < 3) return '1–3 years';
      if (years < 5) return '3–5 years';
      return '5+ years';
    };

    const genders = active.length
      ? await this.details.find({ where: { employeeId: In(active.map((e) => e.id)) }, select: ['employeeId', 'gender'] })
      : [];
    const genderOf = new Map(genders.map((g) => [g.employeeId, g.gender]));

    // Payroll cost: latest month with payslips
    const latest = await this.payrolls.createQueryBuilder('p')
      .select('p.year', 'year').addSelect('p.month', 'month')
      .where('p.companyId = :companyId', { companyId })
      .orderBy('p.year', 'DESC').addOrderBy('p.month', 'DESC')
      .limit(1).getRawOne();
    let payrollCost: any = null;
    if (latest) {
      const rows = await this.payrolls.find({ where: { companyId, month: latest.month, year: latest.year }, relations: ['employee', 'employee.department'] });
      const dept = new Map<string, { gross: number; net: number; employer: number; count: number }>();
      for (const p of rows) {
        const k = p.employee?.department?.name || 'No department';
        const cur = dept.get(k) || { gross: 0, net: 0, employer: 0, count: 0 };
        cur.gross += p.basicSalary - p.leaveDeduction - p.halfDeduction + p.allowances + p.overtime;
        cur.net += p.netSalary;
        cur.employer += (p.pfEmployer || 0) + (p.esiEmployer || 0);
        cur.count++;
        dept.set(k, cur);
      }
      payrollCost = {
        month: latest.month, year: latest.year,
        byDepartment: [...dept.entries()].map(([label, v]) => ({ label, gross: Math.round(v.gross), net: Math.round(v.net), employerContribution: Math.round(v.employer), count: v.count })).sort((a, b) => b.gross - a.gross),
        total: rows.reduce((s, p) => s + p.netSalary, 0),
      };
    }

    // Leave liability: encashable days still available, valued at a day's pay
    const year = Number(today.slice(0, 4));
    let liabilityDays = 0;
    let liabilityAmount = 0;
    const allBalances = await this.leavePolicy.balancesForMany(active, year);
    for (const e of active) {
      const balances = allBalances.get(e.id) || [];
      const days = balances.filter((b) => b.encashable).reduce((s, b) => s + Math.max(0, b.available), 0);
      const perDay = (Number(String(e.salary || '0').replace(/[^\d.]/g, '')) || 0) / 30;
      liabilityDays += days;
      liabilityAmount += days * perDay;
    }

    const in30 = new Date(Date.parse(today) + 30 * 86400000).toISOString().slice(0, 10);
    const confirmationsDue = active
      .filter((e) => e.probationEndDate && ['probation', 'extended', null, undefined].includes(e.confirmationStatus as any) && e.confirmationStatus !== 'confirmed')
      .filter((e) => dateOnly(e.probationEndDate)! <= in30)
      .map((e) => ({ id: e.id, name: employeeName(e), probationEndDate: dateOnly(e.probationEndDate), overdue: dateOnly(e.probationEndDate)! < today }))
      .sort((a, b) => a.probationEndDate!.localeCompare(b.probationEndDate!));

    const anniversaries = active
      .filter((e) => {
        const h = dateOnly(e.hireDate);
        if (!h || h.slice(0, 4) === today.slice(0, 4)) return false;
        const thisYear = `${today.slice(0, 4)}${h.slice(4)}`;
        return thisYear >= today && thisYear <= in30;
      })
      .map((e) => ({ id: e.id, name: employeeName(e), date: `${today.slice(0, 4)}${dateOnly(e.hireDate)!.slice(4)}`, years: Number(today.slice(0, 4)) - Number(dateOnly(e.hireDate)!.slice(0, 4)) }))
      .sort((a, b) => a.date.localeCompare(b.date));

    const exitReasons = byKey(leftInPeriod, (x) => String(x.type || 'other').replace(/_/g, ' '));

    return {
      period: { from: start, to: end },
      headcount: { active: active.length, start: startCount, end: endCount },
      joiners: joinedInPeriod.length,
      leavers: leftInPeriod.length,
      attritionRate: round2((leftInPeriod.length / avg) * 100),
      trend,
      byDepartment: byKey(active, (e) => e.department?.name || 'No department'),
      byEmploymentType: byKey(active, (e) => e.employmentType || 'full-time'),
      byWorkMode: byKey(active, (e) => e.employeeType || 'office'),
      byGender: byKey(active, (e) => genderOf.get(e.id) || 'Not recorded'),
      byTenure: byKey(active, tenureBand),
      exitReasons,
      payrollCost,
      leaveLiability: { days: round2(liabilityDays), amount: Math.round(liabilityAmount) },
      confirmationsDue,
      anniversaries,
    };
  }
}
