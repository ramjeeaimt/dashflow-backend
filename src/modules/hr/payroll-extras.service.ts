import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Between, In, IsNull, Repository } from 'typeorm';
import { Employee } from '../employees/employee.entity';
import { Payroll } from '../finance/entities/payroll.entity';
import { Expense } from '../finance/entities/expense.entity';
import { OvertimeRequest } from '../overtime/overtime-request.entity';
import {
  EmployeeHistory,
  EmployeeLoan,
  EmployeePrivateDetails,
  InvestmentDeclaration,
  LoanRecovery,
  SalaryStructure,
} from './hr.entities';
import { HrContext, HrSettingsShape, employeeName, round2, todayIst } from './hr.common';
import {
  DeclarationDto,
  DecisionDto,
  ExpenseClaimDto,
  LoanCreateDto,
  LoanDecisionDto,
  LoanRequestDto,
  SalaryStructureDto,
  VerifyDeclarationDto,
} from './hr.dto';
import {
  PT_STATES,
  annualTax,
  declarationTotals,
  fyMonths,
  fyOf,
  professionalTax,
  splitEarnings,
} from './statutory';

const r0 = (n: number) => Math.round(Number(n) || 0);
const ym = (month: number, year: number) => `${year}-${String(month).padStart(2, '0')}`;
const csvCell = (v: any) => {
  const s = v == null ? '' : String(v);
  // Neutralise spreadsheet formulas and quote everything
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
};
const toCsv = (rows: any[][]) => rows.map((r) => r.map(csvCell).join(',')).join('\n');

/** Data the payroll run needs for a whole month, loaded once. */
export interface PayrollMonthContext {
  month: number;
  year: number;
  settings: HrSettingsShape;
  structures: Map<string, SalaryStructure>;
  declarations: Map<string, InvestmentDeclaration>;
  overtimeHours: Map<string, number>;
  loans: Map<string, EmployeeLoan[]>;
  claims: Map<string, Expense[]>;
  /** This financial year before this month: TDS deducted, payslips, gross earned and employee PF. */
  tdsSoFar: Map<string, { tds: number; months: number; gross?: number; pf?: number }>;
}

export interface PayrollExtras {
  pfEmployee: number;
  pfEmployer: number;
  esiEmployee: number;
  esiEmployer: number;
  professionalTax: number;
  tds: number;
  loanRecovery: number;
  reimbursement: number;
  totalDeductions: number;
  loanItems: Array<{ loanId: string; amount: number }>;
  claimIds: string[];
  statutory: Record<string, any> | null;
}

@Injectable()
export class PayrollExtrasService {
  constructor(
    private readonly ctx: HrContext,
    @InjectRepository(SalaryStructure) private readonly structures: Repository<SalaryStructure>,
    @InjectRepository(InvestmentDeclaration) private readonly declarations: Repository<InvestmentDeclaration>,
    @InjectRepository(EmployeeLoan) private readonly loans: Repository<EmployeeLoan>,
    @InjectRepository(LoanRecovery) private readonly recoveries: Repository<LoanRecovery>,
    @InjectRepository(Expense) private readonly expenses: Repository<Expense>,
    @InjectRepository(Payroll) private readonly payrolls: Repository<Payroll>,
    @InjectRepository(OvertimeRequest) private readonly overtime: Repository<OvertimeRequest>,
    @InjectRepository(EmployeePrivateDetails) private readonly details: Repository<EmployeePrivateDetails>,
    @InjectRepository(EmployeeHistory) private readonly history: Repository<EmployeeHistory>,
  ) {}

  // ── Hooks used by the payroll generator (FinanceService) ────────────────

  async monthContext(companyId: string, month: number, year: number, employeeIds: string[]): Promise<PayrollMonthContext> {
    const settings = await this.ctx.settings(companyId);
    const empty: PayrollMonthContext = {
      month, year, settings,
      structures: new Map(), declarations: new Map(), overtimeHours: new Map(),
      loans: new Map(), claims: new Map(), tdsSoFar: new Map(),
    };
    if (!employeeIds.length) return empty;
    const last = new Date(year, month, 0).getDate();
    const fy = fyOf(month, year);
    const fyStart = fyMonths(fy)[0];
    const [structures, declarations, ot, loans, claims, fyPayrolls] = await Promise.all([
      this.structures.find({ where: { employeeId: In(employeeIds) } }),
      this.declarations.find({ where: { employeeId: In(employeeIds), financialYear: fy } }),
      settings.overtimeRequiresApproval
        ? this.overtime.find({ where: { employeeId: In(employeeIds), status: 'approved', date: Between(`${ym(month, year)}-01`, `${ym(month, year)}-${last}`) } })
        : Promise.resolve([]),
      settings.recoverLoansInPayroll
        ? this.loans.find({ where: { employeeId: In(employeeIds), status: 'active' } })
        : Promise.resolve([]),
      settings.reimburseClaimsInPayroll
        ? this.expenses.find({ where: { employeeId: In(employeeIds), isClaim: true, status: 'approved', reimbursedPayrollId: IsNull() } })
        : Promise.resolve([]),
      this.payrolls.createQueryBuilder('p')
        .where('p.employeeId IN (:...ids)', { ids: employeeIds })
        .andWhere('(p.year * 100 + p.month) >= :from AND (p.year * 100 + p.month) < :to', {
          from: fyStart.year * 100 + fyStart.month, to: year * 100 + month,
        })
        .getMany(),
    ]);
    const group = <T extends { employeeId: string }>(rows: T[]) => {
      const m = new Map<string, T[]>();
      for (const r of rows) m.set(r.employeeId, [...(m.get(r.employeeId) || []), r]);
      return m;
    };
    const otHours = new Map<string, number>();
    for (const o of ot) otHours.set(o.employeeId, (otHours.get(o.employeeId) || 0) + Number(o.hours || 0));
    const tdsSoFar = new Map<string, { tds: number; months: number; gross: number; pf: number }>();
    for (const p of fyPayrolls) {
      const cur = tdsSoFar.get(p.employeeId) || { tds: 0, months: 0, gross: 0, pf: 0 };
      const gross = Math.max(0, (Number(p.basicSalary) || 0) - (Number(p.leaveDeduction) || 0) - (Number(p.halfDeduction) || 0)
        + (Number(p.allowances) || 0) + (Number(p.overtime) || 0));
      tdsSoFar.set(p.employeeId, {
        tds: cur.tds + (Number(p.tds) || 0),
        months: cur.months + 1,
        gross: cur.gross + gross,
        pf: cur.pf + (Number(p.pfEmployee) || 0),
      });
    }
    return {
      month, year, settings,
      structures: new Map(structures.map((s) => [s.employeeId, s])),
      declarations: new Map(declarations.map((d) => [d.employeeId, d])),
      overtimeHours: otHours,
      loans: group(loans),
      claims: group(claims as any) as any,
      tdsSoFar,
    };
  }

  /**
   * Statutory deductions, loan instalments and claim reimbursements for one
   * payslip. `earnedRatio` is the share of gross actually earned after
   * leave / half-day deductions (1 = full month). `allowance` and `overtime`
   * are paid on top of the salary: ESI, PT and TDS count them too (PF is on
   * basic only).
   */
  computeExtras(
    mc: PayrollMonthContext,
    emp: Employee,
    input: { gross: number; earnedRatio: number; allowance?: number; overtime?: number; fullYear?: boolean },
  ): PayrollExtras {
    const out: PayrollExtras = {
      pfEmployee: 0, pfEmployer: 0, esiEmployee: 0, esiEmployer: 0, professionalTax: 0, tds: 0,
      loanRecovery: 0, reimbursement: 0, totalDeductions: 0, loanItems: [], claimIds: [], statutory: null,
    };
    const s = mc.settings;
    const structure = mc.structures.get(emp.id);
    if (structure && s.statutoryEnabled && input.gross > 0) {
      const base = { monthlyGross: input.gross, basicPercent: structure.basicPercent, hraPercent: structure.hraPercent, conveyance: structure.conveyance };
      const full = splitEarnings(base, 1);
      const earned = splitEarnings(base, input.earnedRatio);
      const allowance = Math.max(0, Number(input.allowance) || 0);
      const overtime = Math.max(0, Number(input.overtime) || 0);
      // Everything paid this month (salary earned + allowance + overtime)
      const earnedAll = earned.gross + allowance + overtime;
      if (structure.pfEnabled) {
        const wage = structure.pfCapped ? Math.min(earned.basic, s.pfWageCeiling) : earned.basic;
        out.pfEmployee = r0((wage * s.pfEmployeeRate) / 100);
        out.pfEmployer = r0((wage * s.pfEmployerRate) / 100);
      }
      if (structure.esiEnabled && full.gross <= s.esiGrossCeiling && earnedAll > 0) {
        out.esiEmployee = Math.ceil((earnedAll * s.esiEmployeeRate) / 100);
        out.esiEmployer = Math.ceil((earnedAll * s.esiEmployerRate) / 100);
      }
      if (structure.ptEnabled) {
        out.professionalTax = professionalTax(structure.ptState || s.defaultPtState, earnedAll, mc.month);
      }
      let tax: any = null;
      if (structure.tdsEnabled) {
        const decl = mc.declarations.get(emp.id);
        const regime = (decl?.regime || structure.taxRegime || 'new') as 'new' | 'old';
        const totals = decl
          ? declarationTotals(decl.items, decl.rentPaidMonthly, decl.metroCity, decl.status === 'verified')
          : undefined;
        // Projected income for the year = what was already paid this
        // financial year + this month's pay + the usual monthly pay for the
        // months after it. Someone who joined mid-year (or got a raise) is
        // not taxed on months they were never paid at this rate.
        const sofar = mc.tdsSoFar.get(emp.id) || { tds: 0, months: 0, gross: 0, pf: 0 };
        const fyIndex = fyMonths(fyOf(mc.month, mc.year)).findIndex((m) => m.month === mc.month && m.year === mc.year);
        // A preview (fullYear) shows the usual month of a full year at this pay
        const monthsLeft = input.fullYear ? 12 : Math.max(1, 12 - fyIndex);
        const monthlyUsual = full.gross + allowance;
        const projected = input.fullYear
          ? monthlyUsual * 12
          : (sofar.gross || 0) + earnedAll + monthlyUsual * (monthsLeft - 1);
        const share = full.gross > 0 ? projected / (full.gross * 12) : 0; // basic and HRA scale with it
        tax = annualTax(regime, projected, {
          annualBasic: full.basic * 12 * share,
          annualHra: full.hra * 12 * share,
          annualPf: (input.fullYear ? 0 : sofar.pf || 0) + out.pfEmployee * monthsLeft,
          decl: totals,
        });
        // Spread what is still owed over the months left in the financial year
        out.tds = Math.max(0, r0((tax.annualTax - (input.fullYear ? 0 : sofar.tds)) / monthsLeft));
      }
      out.statutory = {
        structure: { basicPercent: structure.basicPercent, hraPercent: structure.hraPercent, ptState: structure.ptState || s.defaultPtState },
        fullMonth: full,
        earned,
        earnedRatio: round2(input.earnedRatio),
        pfWage: structure.pfEnabled ? (structure.pfCapped ? Math.min(earned.basic, s.pfWageCeiling) : earned.basic) : 0,
        tax,
      };
    }
    if (s.recoverLoansInPayroll) {
      const period = ym(mc.month, mc.year);
      for (const loan of mc.loans.get(emp.id) || []) {
        if (loan.startMonth && loan.startMonth > period) continue;
        const left = round2(loan.amount - loan.recovered);
        const amt = round2(Math.min(loan.monthlyInstallment, left));
        if (amt <= 0) continue;
        out.loanItems.push({ loanId: loan.id, amount: amt });
        out.loanRecovery = round2(out.loanRecovery + amt);
      }
    }
    if (s.reimburseClaimsInPayroll) {
      for (const c of mc.claims.get(emp.id) || []) {
        out.claimIds.push(c.id);
        out.reimbursement = round2(out.reimbursement + Number(c.amount || 0));
      }
    }
    out.totalDeductions = round2(out.pfEmployee + out.esiEmployee + out.professionalTax + out.tds + out.loanRecovery);
    return out;
  }

  /** After the payslip is saved: record loan recoveries and mark claims paid. */
  async commitExtras(payroll: Payroll, extras: PayrollExtras) {
    for (const item of extras.loanItems) {
      await this.recoveries.save(this.recoveries.create({
        companyId: payroll.companyId, loanId: item.loanId, payrollId: payroll.id,
        employeeId: payroll.employeeId, month: payroll.month, year: payroll.year, amount: item.amount,
      }));
      const loan = await this.loans.findOne({ where: { id: item.loanId } });
      if (loan) {
        loan.recovered = round2(loan.recovered + item.amount);
        if (loan.recovered >= loan.amount - 0.01) loan.status = 'closed';
        await this.loans.save(loan);
      }
    }
    if (extras.claimIds.length) {
      await this.expenses.update({ id: In(extras.claimIds) }, { reimbursedPayrollId: payroll.id });
    }
  }

  /** Undo commitExtras before a draft payslip is regenerated or deleted. */
  async rollbackExtras(payrollId: string) {
    const recs = await this.recoveries.find({ where: { payrollId } });
    for (const r of recs) {
      const loan = await this.loans.findOne({ where: { id: r.loanId } });
      if (loan) {
        loan.recovered = Math.max(0, round2(loan.recovered - r.amount));
        if (loan.status === 'closed' && loan.recovered < loan.amount) loan.status = 'active';
        await this.loans.save(loan);
      }
    }
    if (recs.length) await this.recoveries.delete({ payrollId });
    await this.expenses.update({ reimbursedPayrollId: payrollId }, { reimbursedPayrollId: null });
  }

  // ── Salary structures ───────────────────────────────────────────────────

  ptStates() {
    return Object.entries(PT_STATES).map(([value, v]) => ({ value, label: v.label }));
  }

  async getStructure(user: any, employeeId: string) {
    const emp = employeeId === 'me' ? await this.ctx.meOrFail(user) : await this.ctx.employee(user, employeeId);
    if (employeeId !== 'me') this.ctx.assertHr(user);
    const settings = await this.ctx.settings(emp.companyId);
    const s = await this.structures.findOne({ where: { employeeId: emp.id } });
    const gross = s?.monthlyGross ?? (Number(String(emp.salary || '0').replace(/[^\d.]/g, '')) || 0);
    return { structure: s || null, preview: this.preview(emp, { ...(s || {}), monthlyGross: gross } as any, settings) };
  }

  /** Monthly payslip preview and yearly CTC for a structure. */
  preview(emp: Employee, s: Partial<SalaryStructure>, settings: HrSettingsShape, month = Number(todayIst().slice(5, 7))) {
    // Validated DTOs carry absent optional fields as undefined: drop them so defaults apply
    s = Object.fromEntries(Object.entries(s || {}).filter(([, v]) => v !== undefined && v !== null)) as any;
    const structure = {
      pfEnabled: true, pfCapped: true, esiEnabled: true, ptEnabled: true, tdsEnabled: true,
      basicPercent: 50, hraPercent: 40, conveyance: 0, taxRegime: 'new', ptState: null,
      ...s,
    } as SalaryStructure;
    const mc: PayrollMonthContext = {
      month, year: Number(todayIst().slice(0, 4)), settings: { ...settings, statutoryEnabled: true, recoverLoansInPayroll: false, reimburseClaimsInPayroll: false },
      structures: new Map([[emp.id, structure]]), declarations: new Map(), overtimeHours: new Map(),
      loans: new Map(), claims: new Map(), tdsSoFar: new Map(),
    };
    const x = this.computeExtras(mc, emp, { gross: Number(structure.monthlyGross) || 0, earnedRatio: 1, fullYear: true });
    const earnings = splitEarnings(structure as any, 1);
    const net = earnings.gross - x.totalDeductions;
    return {
      earnings,
      deductions: { pf: x.pfEmployee, esi: x.esiEmployee, professionalTax: x.professionalTax, tds: x.tds, total: x.totalDeductions },
      employer: { pf: x.pfEmployer, esi: x.esiEmployer },
      netMonthly: r0(net),
      annualCtc: r0((earnings.gross + x.pfEmployer + x.esiEmployer) * 12),
      tax: x.statutory?.tax || null,
    };
  }

  async previewStructure(user: any, employeeId: string, dto: SalaryStructureDto) {
    this.ctx.assertHr(user);
    const emp = await this.ctx.employee(user, employeeId);
    return this.preview(emp, dto as any, await this.ctx.settings(emp.companyId));
  }

  async saveStructure(user: any, employeeId: string, dto: SalaryStructureDto) {
    this.ctx.assertHr(user);
    const emp = await this.ctx.employee(user, employeeId);
    const existing = await this.structures.findOne({ where: { employeeId: emp.id } });
    const { note, ...given } = dto;
    const data = Object.fromEntries(Object.entries(given).filter(([, v]) => v !== undefined));
    const row = await this.structures.save({
      ...(existing || {}),
      ...data,
      employeeId: emp.id,
      companyId: emp.companyId,
      effectiveFrom: dto.effectiveFrom?.slice(0, 10) || existing?.effectiveFrom || todayIst(),
    } as SalaryStructure);
    // Payroll reads employee.salary as the monthly gross: keep them in step
    const before = Number(String(emp.salary || '0').replace(/[^\d.]/g, '')) || 0;
    if (before !== dto.monthlyGross) {
      emp.salary = String(dto.monthlyGross);
      await this.ctx.employees.save(emp);
      await this.history.save({
        companyId: emp.companyId, employeeId: emp.id, type: 'salary_revision',
        effectiveDate: row.effectiveFrom || todayIst(),
        before: { salary: before }, after: { salary: dto.monthlyGross },
        note: note || 'Salary structure updated', createdByName: this.ctx.actorName(user),
      });
    }
    // Tell the employee (no amounts in the push; they see them on their profile)
    if (emp.userId && emp.userId !== user?.id) {
      await this.ctx.notifyEmployee(emp, before !== dto.monthlyGross ? 'Salary revised' : 'Salary structure updated',
        before !== dto.monthlyGross
          ? `HR revised your salary from ${row.effectiveFrom || todayIst()}. Open My HR to see the details.`
          : 'HR updated your salary structure. Open My HR to see the details.',
        { type: 'SALARY_STRUCTURE' }, 'push');
    }
    return row;
  }

  // ── Investment declarations ─────────────────────────────────────────────

  async myDeclaration(user: any, fy?: string) {
    const emp = await this.ctx.meOrFail(user);
    const now = todayIst();
    const financialYear = fy || fyOf(Number(now.slice(5, 7)), Number(now.slice(0, 4)));
    const row = await this.declarations.findOne({ where: { employeeId: emp.id, financialYear } });
    return row || { financialYear, regime: 'new', items: [], rentPaidMonthly: 0, metroCity: false, status: 'draft' };
  }

  async saveMyDeclaration(user: any, dto: DeclarationDto) {
    const emp = await this.ctx.meOrFail(user);
    const existing = await this.declarations.findOne({ where: { employeeId: emp.id, financialYear: dto.financialYear } });
    if (existing?.status === 'verified') throw new BadRequestException('HR has already verified this declaration');
    return this.declarations.save({
      ...(existing || {}),
      companyId: emp.companyId,
      employeeId: emp.id,
      financialYear: dto.financialYear,
      regime: dto.regime,
      items: dto.items.map((i) => ({ section: i.section, label: i.label, amount: i.amount, proofUrl: i.proofUrl || null })),
      rentPaidMonthly: dto.rentPaidMonthly || 0,
      metroCity: Boolean(dto.metroCity),
      status: dto.submit ? 'submitted' : 'draft',
    } as InvestmentDeclaration);
  }

  async listDeclarations(user: any, fy?: string) {
    this.ctx.assertHr(user);
    const companyId = this.ctx.companyId(user);
    const now = todayIst();
    const financialYear = fy || fyOf(Number(now.slice(5, 7)), Number(now.slice(0, 4)));
    const rows = await this.declarations.find({ where: { companyId, financialYear }, relations: ['employee', 'employee.user'], order: { updatedAt: 'DESC' } });
    return rows.map((r) => ({ ...r, employee: undefined, employeeName: employeeName(r.employee), employeeCode: r.employee?.employeeCode }));
  }

  async verifyDeclaration(user: any, id: string, dto: VerifyDeclarationDto) {
    this.ctx.assertHr(user);
    const row = await this.declarations.findOne({ where: { id }, relations: ['employee', 'employee.user'] });
    if (!row) throw new NotFoundException('Declaration not found');
    this.ctx.assertSameCompany(user, row.companyId);
    row.items = dto.items.map((i) => ({ ...i, verifiedAmount: i.verifiedAmount ?? i.amount }));
    row.status = 'verified';
    row.verifiedByName = this.ctx.actorName(user);
    row.verifiedAt = new Date();
    await this.declarations.save(row);
    await this.ctx.notifyEmployee(row.employee, 'Tax declaration verified', `HR verified your ${row.financialYear} investment declaration.`, { type: 'TAX_DECLARATION' }, 'push');
    return row;
  }

  // ── Tax statement (Form 16 style summary) ───────────────────────────────

  async taxStatement(user: any, employeeId: string, fy?: string) {
    const emp = employeeId === 'me' ? await this.ctx.meOrFail(user) : await this.ctx.employee(user, employeeId);
    if (employeeId !== 'me') this.ctx.assertHr(user);
    const now = todayIst();
    const financialYear = fy || fyOf(Number(now.slice(5, 7)), Number(now.slice(0, 4)));
    const months = fyMonths(financialYear);
    const rows = await this.payrolls.createQueryBuilder('p')
      .where('p.employeeId = :id', { id: emp.id })
      .andWhere('(p.year * 100 + p.month) BETWEEN :from AND :to', {
        from: months[0].year * 100 + months[0].month, to: months[11].year * 100 + months[11].month,
      })
      // The employee's own statement shows only final payslips (sent or paid)
      .andWhere(employeeId === 'me' ? "p.status IN ('sent', 'paid')" : '1=1')
      .orderBy('p.year').addOrderBy('p.month')
      .getMany();
    const lines = rows.map((p) => {
      const gross = r0(p.basicSalary - p.leaveDeduction - p.halfDeduction + p.allowances + p.overtime);
      return {
        month: p.month, year: p.year, status: p.status,
        gross, pf: p.pfEmployee || 0, esi: p.esiEmployee || 0, professionalTax: p.professionalTax || 0,
        tds: p.tds || 0, net: p.netSalary,
      };
    });
    const sum = (k: string) => lines.reduce((s, l) => s + (Number(l[k]) || 0), 0);
    const decl = await this.declarations.findOne({ where: { employeeId: emp.id, financialYear } });
    const structure = await this.structures.findOne({ where: { employeeId: emp.id } });
    const company = await this.ctx.company(emp.companyId);
    const details = await this.details.findOne({ where: { employeeId: emp.id } });
    return {
      financialYear,
      employer: { name: company?.name || '', address: (company as any)?.address || '', tan: (company as any)?.tan || null, pan: (company as any)?.pan || null },
      employee: { name: employeeName(emp), code: emp.employeeCode, pan: details?.pan || null, designation: emp.designation?.name || null },
      regime: decl?.regime || structure?.taxRegime || 'new',
      lines,
      totals: { gross: sum('gross'), pf: sum('pf'), esi: sum('esi'), professionalTax: sum('professionalTax'), tds: sum('tds'), net: sum('net') },
      declaration: decl ? { status: decl.status, items: decl.items, rentPaidMonthly: decl.rentPaidMonthly } : null,
      note: 'Summary of salary and tax deducted from Dashflow payslips. The official Form 16 is issued from the TRACES portal.',
    };
  }

  // ── Bank transfer file & statutory register ─────────────────────────────

  /** Bank file and statutory register carry account numbers, PAN and UAN: payroll rights only. */
  private async monthPayrolls(user: any, month: number, year: number) {
    if (!this.ctx.canForAll(user, 'update', 'payroll')) {
      throw new ForbiddenException('Only people who run payroll can download this');
    }
    if (!month || !year) throw new BadRequestException('Choose a month and year');
    const companyId = this.ctx.companyId(user);
    return this.payrolls.find({
      where: { companyId, month, year },
      relations: ['employee', 'employee.user'],
      order: { createdAt: 'ASC' },
    });
  }

  async bankFile(user: any, month: number, year: number) {
    const rows = await this.monthPayrolls(user, month, year);
    // Only reviewed payslips are paid: sent to the employee, and (when the
    // company turns bankFileIncludeApprovedDrafts on) drafts approved by
    // finance. Other drafts, holds and already-paid payslips stay out.
    const withDrafts = !!(await this.ctx.settings(this.ctx.companyId(user))).bankFileIncludeApprovedDrafts;
    const payable = rows.filter(
      (p) =>
        p.status === 'sent' ||
        (withDrafts && p.status === 'draft' && (p.financeStatus || '').toLowerCase() === 'approved'),
    );
    const ids = payable.map((p) => p.employeeId);
    const bank = ids.length ? await this.details.find({ where: { employeeId: In(ids) } }) : [];
    const byEmp = new Map(bank.map((b) => [b.employeeId, b]));
    const lines: any[][] = [['Employee Code', 'Employee Name', 'Account Holder', 'Account Number', 'IFSC', 'Bank', 'Amount', 'Narration']];
    const missing: any[] = [];
    let total = 0;
    for (const p of payable) {
      const amount = r0(p.netSalary - (p.holdType === 'joining_security' ? p.heldAmount || 0 : 0));
      if (amount <= 0) continue;
      const b = byEmp.get(p.employeeId);
      const name = employeeName(p.employee);
      if (!b?.bankAccountNumber || !b?.bankIfsc) {
        missing.push({ employeeId: p.employeeId, employeeName: name, employeeCode: p.employee?.employeeCode, amount });
        continue;
      }
      total += amount;
      lines.push([p.employee?.employeeCode, name, b.bankAccountHolder || name, b.bankAccountNumber, b.bankIfsc, b.bankName, amount, `SALARY ${ym(month, year)}`]);
    }
    const onHold = rows.filter((p) => p.status === 'hold').length;
    return {
      csv: toCsv(lines), count: lines.length - 1, total, missing,
      skippedOnHold: onHold,
      // Drafts not yet approved, and payslips already paid
      skippedNotFinal: rows.length - payable.length - onHold,
    };
  }

  async statutoryRegister(user: any, month: number, year: number) {
    const rows = await this.monthPayrolls(user, month, year);
    const ids = rows.map((p) => p.employeeId);
    const det = ids.length ? await this.details.find({ where: { employeeId: In(ids) } }) : [];
    const byEmp = new Map(det.map((d) => [d.employeeId, d]));
    const out = rows.map((p) => {
      const d = byEmp.get(p.employeeId);
      return {
        employeeId: p.employeeId,
        employeeCode: p.employee?.employeeCode,
        employeeName: employeeName(p.employee),
        uan: d?.uan || null,
        esicNumber: d?.esicNumber || null,
        pan: d?.pan || null,
        grossEarned: r0(p.basicSalary - p.leaveDeduction - p.halfDeduction + p.allowances + p.overtime),
        pfWage: r0(p.statutory?.pfWage || 0),
        pfEmployee: p.pfEmployee || 0,
        pfEmployer: p.pfEmployer || 0,
        esiEmployee: p.esiEmployee || 0,
        esiEmployer: p.esiEmployer || 0,
        professionalTax: p.professionalTax || 0,
        tds: p.tds || 0,
      };
    });
    const keys = ['grossEarned', 'pfWage', 'pfEmployee', 'pfEmployer', 'esiEmployee', 'esiEmployer', 'professionalTax', 'tds'];
    const totals: any = {};
    for (const k of keys) totals[k] = out.reduce((s, r) => s + (Number(r[k]) || 0), 0);
    const csv = toCsv([
      ['Code', 'Name', 'UAN', 'ESIC No', 'PAN', 'Gross earned', 'PF wage', 'PF (employee)', 'PF (employer)', 'ESI (employee)', 'ESI (employer)', 'Professional tax', 'TDS'],
      ...out.map((r) => [r.employeeCode, r.employeeName, r.uan, r.esicNumber, r.pan, ...keys.map((k) => r[k])]),
      ['', 'TOTAL', '', '', '', ...keys.map((k) => totals[k])],
    ]);
    return { rows: out, totals, csv };
  }

  // ── Loans & advances ────────────────────────────────────────────────────

  private loanView(l: EmployeeLoan) {
    return { ...l, employee: undefined, employeeName: employeeName(l.employee), outstanding: round2(l.amount - l.recovered) };
  }

  async requestLoan(user: any, dto: LoanRequestDto) {
    const emp = await this.ctx.meOrFail(user);
    if (dto.monthlyInstallment > dto.amount) throw new BadRequestException('The monthly instalment cannot be more than the amount');
    const open = await this.loans.count({ where: { employeeId: emp.id, status: In(['pending', 'active']), type: dto.type } });
    if (open) throw new ConflictException(`You already have an open ${dto.type}`);
    const row = await this.loans.save(this.loans.create({
      ...dto, companyId: emp.companyId, employeeId: emp.id, status: 'pending', recovered: 0, startMonth: dto.startMonth || null,
    }));
    await this.ctx.notifyHr(emp.companyId, `${dto.type === 'advance' ? 'Salary advance' : 'Loan'} request`,
      `${employeeName(emp)} asked for ₹${dto.amount.toLocaleString('en-IN')} (${dto.reason}).`, { type: 'LOAN', id: row.id });
    return row;
  }

  async createLoan(user: any, dto: LoanCreateDto) {
    this.ctx.assertHr(user);
    const emp = await this.ctx.employee(user, dto.employeeId);
    if (dto.monthlyInstallment > dto.amount) throw new BadRequestException('The monthly instalment cannot be more than the amount');
    const now = todayIst();
    const loan = await this.loans.save(this.loans.create({
      ...dto, companyId: emp.companyId, employeeId: emp.id, status: 'active', recovered: 0,
      startMonth: dto.startMonth || now.slice(0, 7),
      reviewedById: user.id, reviewedByName: this.ctx.actorName(user), reviewedAt: new Date(),
    }));
    if (emp.userId !== user?.id) {
      await this.ctx.notifyEmployee(emp, `${loan.type === 'advance' ? 'Salary advance' : 'Loan'} added`,
        `HR added a ${loan.type === 'advance' ? 'salary advance' : 'loan'} of ₹${Number(loan.amount).toLocaleString('en-IN')}. ₹${Number(loan.monthlyInstallment).toLocaleString('en-IN')} will be recovered from salary each month from ${loan.startMonth}.`,
        { type: 'LOAN', id: loan.id }, 'push');
    }
    return loan;
  }

  async myLoans(user: any) {
    const emp = await this.ctx.meOrFail(user);
    const rows = await this.loans.find({ where: { employeeId: emp.id }, relations: ['employee', 'employee.user'], order: { createdAt: 'DESC' } });
    return rows.map((l) => this.loanView(l));
  }

  async listLoans(user: any, status?: string) {
    this.ctx.assertHr(user);
    const companyId = this.ctx.companyId(user);
    const rows = await this.loans.find({
      where: { companyId, ...(status ? { status } : {}) },
      relations: ['employee', 'employee.user'],
      order: { createdAt: 'DESC' },
    });
    return rows.map((l) => this.loanView(l));
  }

  async loanRecoveries(user: any, id: string) {
    const loan = await this.loans.findOne({ where: { id }, relations: ['employee'] });
    if (!loan) throw new NotFoundException('Loan not found');
    this.ctx.assertSameCompany(user, loan.companyId);
    if (!this.ctx.isHr(user)) {
      const me = await this.ctx.meOrFail(user);
      if (me.id !== loan.employeeId) throw new NotFoundException('Loan not found');
    }
    return this.recoveries.find({ where: { loanId: id }, order: { year: 'ASC', month: 'ASC' } });
  }

  async decideLoan(user: any, id: string, dto: LoanDecisionDto) {
    this.ctx.assertHr(user);
    const loan = await this.loans.findOne({ where: { id }, relations: ['employee', 'employee.user'] });
    if (!loan) throw new NotFoundException('Loan not found');
    this.ctx.assertSameCompany(user, loan.companyId);
    if (loan.status !== 'pending') throw new BadRequestException('This request was already decided');
    loan.status = dto.decision === 'approve' ? 'active' : 'rejected';
    if (dto.decision === 'approve') {
      loan.startMonth = dto.startMonth || loan.startMonth || todayIst().slice(0, 7);
      if (dto.monthlyInstallment) loan.monthlyInstallment = Math.min(dto.monthlyInstallment, loan.amount);
    }
    loan.reviewedById = user.id;
    loan.reviewedByName = this.ctx.actorName(user);
    loan.reviewedAt = new Date();
    loan.reviewNote = dto.note || null;
    await this.loans.save(loan);
    await this.ctx.notifyEmployee(loan.employee, `${loan.type === 'advance' ? 'Salary advance' : 'Loan'} ${dto.decision === 'approve' ? 'approved' : 'rejected'}`,
      dto.decision === 'approve'
        ? `₹${loan.amount.toLocaleString('en-IN')} approved. ₹${loan.monthlyInstallment.toLocaleString('en-IN')} will be recovered from salary each month from ${loan.startMonth}.`
        : `Your request was rejected${dto.note ? `: ${dto.note}` : '.'}`,
      { type: 'LOAN', id: loan.id }, 'push');
    return this.loanView(loan);
  }

  async closeLoan(user: any, id: string) {
    this.ctx.assertHr(user);
    const loan = await this.loans.findOne({ where: { id }, relations: ['employee', 'employee.user'] });
    if (!loan) throw new NotFoundException('Loan not found');
    this.ctx.assertSameCompany(user, loan.companyId);
    if (loan.status !== 'active') throw new BadRequestException('Only an active loan can be closed');
    loan.status = 'closed';
    loan.reviewNote = [loan.reviewNote, `Closed early by ${this.ctx.actorName(user)}`].filter(Boolean).join(' | ');
    const saved = await this.loans.save(loan);
    if (loan.employee?.userId && loan.employee.userId !== user?.id) {
      await this.ctx.notifyEmployee(loan.employee, `${loan.type === 'advance' ? 'Salary advance' : 'Loan'} closed`,
        'HR closed it early. No more instalments will be taken from your salary.', { type: 'LOAN', id: loan.id }, 'push');
    }
    return this.loanView(saved);
  }

  // ── Expense claims ──────────────────────────────────────────────────────

  async submitClaim(user: any, dto: ExpenseClaimDto) {
    const emp = await this.ctx.meOrFail(user);
    if (dto.date.slice(0, 10) > todayIst()) throw new BadRequestException('The expense date cannot be in the future');
    const row = await this.expenses.save(this.expenses.create({
      title: dto.title,
      description: dto.description || null,
      amount: dto.amount,
      category: dto.category,
      type: 'debit',
      currency: 'INR',
      date: dto.date.slice(0, 10) as any,
      companyId: emp.companyId,
      employeeId: emp.id,
      status: 'pending',
      isClaim: true,
      attachmentUrl: dto.attachmentUrl || null,
    } as any)) as unknown as Expense;
    const msg = `${employeeName(emp)} claimed ₹${dto.amount.toLocaleString('en-IN')} for ${dto.title}.`;
    const sent = await this.ctx.notifyManagerOf(emp, 'Expense claim', msg, { type: 'CLAIM', id: row.id });
    if (!sent) await this.ctx.notifyHr(emp.companyId, 'Expense claim', msg, { type: 'CLAIM', id: row.id });
    return row;
  }

  async myClaims(user: any) {
    const emp = await this.ctx.meOrFail(user);
    const rows = await this.expenses.find({ where: { employeeId: emp.id, isClaim: true }, order: { createdAt: 'DESC' }, take: 200 });
    const payIds = [...new Set(rows.map((r) => r.reimbursedPayrollId).filter(Boolean))] as string[];
    const pays = payIds.length ? await this.payrolls.find({ where: { id: In(payIds) }, select: ['id', 'month', 'year'] }) : [];
    return rows.map((r) => {
      const p = pays.find((x) => x.id === r.reimbursedPayrollId);
      return { ...r, reimbursedIn: p ? `${p.month}/${p.year}` : null };
    });
  }

  async withdrawClaim(user: any, id: string) {
    const emp = await this.ctx.meOrFail(user);
    const row = await this.expenses.findOne({ where: { id, employeeId: emp.id, isClaim: true } });
    if (!row) throw new NotFoundException('Claim not found');
    if (row.status !== 'pending') throw new BadRequestException('Only a pending claim can be withdrawn');
    await this.expenses.remove(row);
    return { deleted: true };
  }

  async listClaims(user: any, status?: string) {
    this.ctx.assertHr(user);
    const companyId = this.ctx.companyId(user);
    const rows = await this.expenses.find({
      where: { companyId, isClaim: true, ...(status ? { status } : {}) },
      relations: ['employee', 'employee.user'],
      order: { createdAt: 'DESC' },
      take: 500,
    });
    return rows.map((r) => ({ ...r, employee: undefined, employeeName: employeeName(r.employee) }));
  }

  async decideClaim(user: any, id: string, dto: DecisionDto) {
    const row = await this.expenses.findOne({ where: { id, isClaim: true }, relations: ['employee', 'employee.user'] });
    if (!row) throw new NotFoundException('Claim not found');
    await this.ctx.assertCanApprove(user, row.employee);
    if (row.status !== 'pending') throw new BadRequestException('This claim was already decided');
    row.status = dto.decision === 'approve' ? 'approved' : 'rejected';
    row.reviewNote = [dto.note, `by ${this.ctx.actorName(user)}`].filter(Boolean).join(' ');
    await this.expenses.save(row);
    const settings = await this.ctx.settings(row.companyId);
    await this.ctx.notifyEmployee(row.employee, `Expense claim ${row.status}`,
      row.status === 'approved'
        ? `₹${Number(row.amount).toLocaleString('en-IN')} for ${row.title} was approved${settings.reimburseClaimsInPayroll ? ' and will be paid with your next salary' : ''}.`
        : `Your claim for ${row.title} was rejected${dto.note ? `: ${dto.note}` : '.'}`,
      { type: 'CLAIM', id: row.id }, 'push');
    return row;
  }
}
