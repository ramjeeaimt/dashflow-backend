import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Request,
  UseGuards,
  ValidationPipe,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { HrContext } from './hr.common';
import { LeavePolicyService } from './leave-policy.service';
import { TeamService } from './team.service';
import { PeopleService } from './people.service';
import { PayrollExtrasService } from './payroll-extras.service';
import { PerformanceService } from './performance.service';
import { RecruitmentService } from './recruitment.service';
import { EngagementService } from './engagement.service';
import { ReportsService } from './reports.service';
import * as D from './hr.dto';

const Valid = new ValidationPipe({ whitelist: true, transform: true });
const Id = new ParseUUIDPipe();
const int = (v?: string) => (v ? Number(v) : undefined);

/**
 * Standard-HRM endpoints. Every route needs a login; who may do what (HR,
 * reporting manager, the employee themself) is checked in the services,
 * because many routes serve more than one of those roles.
 */
@Controller('hr')
@UseGuards(JwtAuthGuard)
export class HrController {
  constructor(
    private readonly ctx: HrContext,
    private readonly leave: LeavePolicyService,
    private readonly team: TeamService,
    private readonly people: PeopleService,
    private readonly pay: PayrollExtrasService,
    private readonly perf: PerformanceService,
    private readonly hiring: RecruitmentService,
    private readonly engage: EngagementService,
    private readonly reports: ReportsService,
  ) {}

  // ── Settings & who am I ─────────────────────────────────────────────────

  @Get('me')
  async whoAmI(@Request() req: any) {
    const me = await this.ctx.me(req.user);
    const reports = me ? await this.ctx.directReportIds(me.id) : [];
    return {
      employeeId: me?.id || null,
      isHr: this.ctx.isHr(req.user),
      isCeoOrFounder: this.ctx.isCeoOrFounder(req.user),
      // May approve promotion and salary requests (CEO/Founder, or admin if allowed).
      canApprovePromotions: await this.people.mayDecidePromotions(req.user, this.ctx.companyId(req.user)),
      isManager: reports.length > 0,
      directReports: reports.length,
    };
  }

  @Get('settings')
  settings(@Request() req: any) {
    return this.ctx.settings(this.ctx.companyId(req.user));
  }

  @Put('settings')
  saveSettings(@Request() req: any, @Body(Valid) dto: D.SettingsDto) {
    this.ctx.assertHr(req.user);
    return this.ctx.saveSettings(this.ctx.companyId(req.user), dto.settings);
  }

  // ── Leave policy ────────────────────────────────────────────────────────

  @Get('leave/types') leaveTypes(@Request() r: any) { return this.leave.listTypes(r.user); }
  @Post('leave/types') createLeaveType(@Request() r: any, @Body(Valid) d: D.LeaveTypeDto) { return this.leave.createType(r.user, d); }
  @Patch('leave/types/:id') updateLeaveType(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.LeaveTypeDto) { return this.leave.updateType(r.user, id, d); }
  @Get('leave/balances/me') myBalances(@Request() r: any, @Query('year') y?: string) { return this.leave.myBalances(r.user, int(y)); }
  @Get('leave/balances') allBalances(@Request() r: any, @Query('year') y?: string) { return this.leave.allBalances(r.user, int(y)); }
  @Get('leave/balances/:employeeId') employeeBalances(@Request() r: any, @Param('employeeId', Id) id: string, @Query('year') y?: string) { return this.leave.employeeBalances(r.user, id, int(y)); }
  @Get('leave/ledger/:employeeId') ledger(@Request() r: any, @Param('employeeId') id: string, @Query('year') y?: string) { return this.leave.ledgerFor(r.user, id, int(y)); }
  @Post('leave/adjust') adjust(@Request() r: any, @Body(Valid) d: D.LeaveAdjustDto) { return this.leave.adjust(r.user, d); }
  @Post('leave/encash') encash(@Request() r: any, @Body(Valid) d: D.LeaveEncashDto) { return this.leave.encash(r.user, d); }
  @Post('leave/carry-forward') carryForward(@Request() r: any, @Body(Valid) d: D.CarryForwardDto) { return this.leave.carryForward(r.user, d); }
  @Get('comp-off/me') myCompOffs(@Request() r: any) { return this.leave.myCompOffs(r.user); }
  @Post('comp-off') compOff(@Request() r: any, @Body(Valid) d: D.CompOffDto) { return this.leave.requestCompOff(r.user, d); }

  // ── Team, approvals, org chart ──────────────────────────────────────────

  @Get('org-chart') orgChart(@Request() r: any) { return this.team.orgChart(r.user); }
  @Get('team') myTeam(@Request() r: any) { return this.team.myTeam(r.user); }
  @Get('approvals') approvals(@Request() r: any) { return this.team.approvals(r.user); }

  @Patch('approvals/:kind/:id')
  decide(@Request() r: any, @Param('kind') kind: string, @Param('id', Id) id: string, @Body(Valid) d: D.LoanDecisionDto) {
    switch (kind) {
      case 'leave': return this.team.managerLeaveDecision(r.user, id, d);
      case 'regularization': return this.team.decideRegularization(r.user, id, d);
      case 'comp_off': return this.leave.decideCompOff(r.user, id, d);
      case 'overtime': return this.team.decideOvertime(r.user, id, d);
      case 'claim': return this.pay.decideClaim(r.user, id, d);
      case 'loan': return this.pay.decideLoan(r.user, id, d);
      default: throw new BadRequestException('Unknown approval type');
    }
  }

  // ── Attendance: corrections, overtime, shifts ───────────────────────────

  @Get('regularizations/me') myRegs(@Request() r: any) { return this.team.myRegularizations(r.user); }
  @Post('regularizations') reg(@Request() r: any, @Body(Valid) d: D.RegularizationDto) { return this.team.requestRegularization(r.user, d); }
  @Get('overtime/me') myOt(@Request() r: any) { return this.team.myOvertime(r.user); }
  @Get('overtime') otList(@Request() r: any, @Query('month') m?: string, @Query('year') y?: string) { return this.team.overtimeList(r.user, int(m), int(y)); }
  @Post('overtime') ot(@Request() r: any, @Body(Valid) d: D.OvertimeDto) { return this.team.requestOvertime(r.user, d); }
  @Delete('overtime/:id') withdrawOt(@Request() r: any, @Param('id', Id) id: string) { return this.team.withdrawOvertime(r.user, id); }

  @Get('shifts') shifts(@Request() r: any) { return this.team.listShifts(r.user); }
  @Post('shifts') createShift(@Request() r: any, @Body(Valid) d: D.ShiftDto) { return this.team.saveShift(r.user, d); }
  @Get('shifts/roster') roster(@Request() r: any, @Query('from') f: string, @Query('to') t: string) { return this.team.getRoster(r.user, f, t); }
  @Put('shifts/roster') saveRoster(@Request() r: any, @Body(Valid) d: D.RosterUpdateDto) { return this.team.updateRoster(r.user, d); }
  @Get('shifts/roster/me') myRoster(@Request() r: any, @Query('from') f: string, @Query('to') t: string) { return this.team.myRoster(r.user, f, t); }
  @Patch('shifts/:id') updateShift(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.ShiftDto) { return this.team.saveShift(r.user, d, id); }
  @Delete('shifts/:id') deleteShift(@Request() r: any, @Param('id', Id) id: string) { return this.team.deleteShift(r.user, id); }
  @Post('shifts/:id/assign') assignShift(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.AssignShiftDto) { return this.team.assignShift(r.user, id, d); }

  // ── People: details, employment, history, onboarding, assets ────────────
  // ':employeeId' accepts 'me' for the caller's own record.

  @Get('people/:employeeId/details') details(@Request() r: any, @Param('employeeId') id: string) { return this.people.getDetails(r.user, id); }
  @Put('people/:employeeId/details') saveDetails(@Request() r: any, @Param('employeeId') id: string, @Body(Valid) d: D.PrivateDetailsDto) { return this.people.saveDetails(r.user, id, d); }
  @Get('people/:employeeId/employment') employment(@Request() r: any, @Param('employeeId') id: string) { return this.people.getEmployment(r.user, id); }
  @Patch('people/:employeeId/employment') saveEmployment(@Request() r: any, @Param('employeeId', Id) id: string, @Body(Valid) d: D.EmploymentDto) { return this.people.updateEmployment(r.user, id, d); }
  @Get('people/:employeeId/history') history(@Request() r: any, @Param('employeeId') id: string) { return this.people.listHistory(r.user, id); }
  @Post('people/:employeeId/history') careerEvent(@Request() r: any, @Param('employeeId', Id) id: string, @Body(Valid) d: D.CareerEventDto) { return this.people.addCareerEvent(r.user, id, d); }
  @Get('people/:employeeId/assets') empAssets(@Request() r: any, @Param('employeeId') id: string) { return this.people.employeeAssets(r.user, id); }

  @Get('onboarding') onboardings(@Request() r: any, @Query('status') s?: string) { return this.people.listOnboardings(r.user, s); }
  @Get('onboarding/me') myOnboarding(@Request() r: any) { return this.people.myOnboarding(r.user); }
  @Post('onboarding') startOnboarding(@Request() r: any, @Body(Valid) d: D.StartOnboardingDto) { return this.people.startOnboarding(r.user, d); }
  @Patch('onboarding/:id/checklist') toggle(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.ChecklistToggleDto) { return this.people.toggleChecklist(r.user, id, d); }
  @Post('onboarding/:id/checklist') addItem(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.ChecklistAddDto) { return this.people.addChecklistItem(r.user, id, d); }
  @Patch('onboarding/:id/complete') completeOnb(@Request() r: any, @Param('id', Id) id: string) { return this.people.completeOnboarding(r.user, id); }
  @Patch('onboarding/:id/cancel') cancelOnb(@Request() r: any, @Param('id', Id) id: string) { return this.people.completeOnboarding(r.user, id, true); }

  @Get('assets') assets(@Request() r: any, @Query() q: any) { return this.people.listAssets(r.user, q); }
  @Post('assets') createAsset(@Request() r: any, @Body(Valid) d: D.AssetDto) { return this.people.saveAsset(r.user, d); }
  @Patch('assets/:id') updateAsset(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.AssetDto) { return this.people.saveAsset(r.user, d, id); }
  @Delete('assets/:id') deleteAsset(@Request() r: any, @Param('id', Id) id: string) { return this.people.deleteAsset(r.user, id); }
  @Post('assets/:id/assign') assignAsset(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.AssetAssignDto) { return this.people.assignAsset(r.user, id, d); }
  @Post('assets/:id/return') returnAsset(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.AssetReturnDto) { return this.people.returnAsset(r.user, id, d); }
  @Get('assets/:id/history') assetHistory(@Request() r: any, @Param('id', Id) id: string) { return this.people.assetHistory(r.user, id); }

  // ── Payroll extras ──────────────────────────────────────────────────────

  @Get('payroll/pt-states') ptStates() { return this.pay.ptStates(); }
  @Get('payroll/structure/:employeeId') structure(@Request() r: any, @Param('employeeId') id: string) { return this.pay.getStructure(r.user, id); }
  @Put('payroll/structure/:employeeId') saveStructure(@Request() r: any, @Param('employeeId', Id) id: string, @Body(Valid) d: D.SalaryStructureDto) { return this.pay.saveStructure(r.user, id, d); }
  @Post('payroll/structure/:employeeId/preview') previewStructure(@Request() r: any, @Param('employeeId', Id) id: string, @Body(Valid) d: D.SalaryStructureDto) { return this.pay.previewStructure(r.user, id, d); }
  @Get('payroll/declarations/me') myDecl(@Request() r: any, @Query('fy') fy?: string) { return this.pay.myDeclaration(r.user, fy); }
  @Put('payroll/declarations/me') saveDecl(@Request() r: any, @Body(Valid) d: D.DeclarationDto) { return this.pay.saveMyDeclaration(r.user, d); }
  @Get('payroll/declarations') decls(@Request() r: any, @Query('fy') fy?: string) { return this.pay.listDeclarations(r.user, fy); }
  @Patch('payroll/declarations/:id/verify') verifyDecl(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.VerifyDeclarationDto) { return this.pay.verifyDeclaration(r.user, id, d); }
  @Get('payroll/tax-statement/:employeeId') taxStatement(@Request() r: any, @Param('employeeId') id: string, @Query('fy') fy?: string) { return this.pay.taxStatement(r.user, id, fy); }
  @Get('payroll/bank-file') bankFile(@Request() r: any, @Query('month') m: string, @Query('year') y: string) { return this.pay.bankFile(r.user, Number(m), Number(y)); }
  @Get('payroll/statutory-register') register(@Request() r: any, @Query('month') m: string, @Query('year') y: string) { return this.pay.statutoryRegister(r.user, Number(m), Number(y)); }

  @Get('loans/me') myLoans(@Request() r: any) { return this.pay.myLoans(r.user); }
  @Post('loans/request') requestLoan(@Request() r: any, @Body(Valid) d: D.LoanRequestDto) { return this.pay.requestLoan(r.user, d); }
  @Get('loans') loans(@Request() r: any, @Query('status') s?: string) { return this.pay.listLoans(r.user, s); }
  @Post('loans') createLoan(@Request() r: any, @Body(Valid) d: D.LoanCreateDto) { return this.pay.createLoan(r.user, d); }
  @Get('loans/:id/recoveries') loanRecoveries(@Request() r: any, @Param('id', Id) id: string) { return this.pay.loanRecoveries(r.user, id); }
  @Patch('loans/:id/close') closeLoan(@Request() r: any, @Param('id', Id) id: string) { return this.pay.closeLoan(r.user, id); }

  @Get('claims/me') myClaims(@Request() r: any) { return this.pay.myClaims(r.user); }
  @Post('claims') claim(@Request() r: any, @Body(Valid) d: D.ExpenseClaimDto) { return this.pay.submitClaim(r.user, d); }
  @Delete('claims/:id') withdrawClaim(@Request() r: any, @Param('id', Id) id: string) { return this.pay.withdrawClaim(r.user, id); }
  @Get('claims') claims(@Request() r: any, @Query('status') s?: string) { return this.pay.listClaims(r.user, s); }

  // ── Performance ─────────────────────────────────────────────────────────

  @Get('performance/cycles') cycles(@Request() r: any) { return this.perf.listCycles(r.user); }
  @Post('performance/cycles') createCycle(@Request() r: any, @Body(Valid) d: D.CycleDto) { return this.perf.saveCycle(r.user, d); }
  @Patch('performance/cycles/:id') updateCycle(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.CycleDto) { return this.perf.saveCycle(r.user, d, id); }
  @Post('performance/cycles/:id/launch') launch(@Request() r: any, @Param('id', Id) id: string) { return this.perf.launchCycle(r.user, id); }
  @Post('performance/cycles/:id/close') closeCycle(@Request() r: any, @Param('id', Id) id: string) { return this.perf.closeCycle(r.user, id); }
  @Get('performance/cycles/:id/reviews') cycleReviews(@Request() r: any, @Param('id', Id) id: string) { return this.perf.cycleReviews(r.user, id); }
  @Get('performance/goals/:employeeId') goals(@Request() r: any, @Param('employeeId') id: string, @Query('cycleId') c?: string) { return this.perf.listGoals(r.user, id, c); }
  @Post('performance/goals') createGoal(@Request() r: any, @Body(Valid) d: D.GoalDto) { return this.perf.saveGoal(r.user, d); }
  @Patch('performance/goals/:id') updateGoal(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.GoalDto) { return this.perf.saveGoal(r.user, d, id); }
  @Delete('performance/goals/:id') deleteGoal(@Request() r: any, @Param('id', Id) id: string) { return this.perf.deleteGoal(r.user, id); }
  @Get('performance/reviews/me') myReviews(@Request() r: any) { return this.perf.myReviews(r.user); }
  @Get('performance/reviews/team') teamReviews(@Request() r: any) { return this.perf.teamReviews(r.user); }
  @Post('performance/reviews/:id/self') selfReview(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.SelfReviewDto) { return this.perf.submitSelf(r.user, id, d); }
  @Post('performance/reviews/:id/manager') mgrReview(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.ManagerReviewDto) { return this.perf.submitManager(r.user, id, d); }
  @Patch('performance/reviews/:id/finalize') finalize(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.FinalizeReviewDto) { return this.perf.finalize(r.user, id, d); }

  // ── Recruitment ─────────────────────────────────────────────────────────

  @Get('recruitment/jobs') jobs(@Request() r: any) { return this.hiring.listJobs(r.user); }
  @Post('recruitment/jobs') createJob(@Request() r: any, @Body(Valid) d: D.JobDto) { return this.hiring.saveJob(r.user, d); }
  @Patch('recruitment/jobs/:id') updateJob(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.JobDto) { return this.hiring.saveJob(r.user, d, id); }
  @Get('recruitment/candidates') candidates(@Request() r: any, @Query('jobId') j?: string) { return this.hiring.listCandidates(r.user, j); }
  @Post('recruitment/candidates') addCandidate(@Request() r: any, @Body(Valid) d: D.CandidateDto) { return this.hiring.addCandidate(r.user, d); }
  @Patch('recruitment/candidates/:id/status') candidateStatus(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.CandidateStatusDto) { return this.hiring.setCandidateStatus(r.user, id, d); }
  @Get('recruitment/board') board(@Request() r: any) { return this.hiring.board(r.user); }
  @Get('recruitment/my-interviews') myInterviews(@Request() r: any) { return this.hiring.myInterviews(r.user); }
  @Get('recruitment/applications/:id') pipeline(@Request() r: any, @Param('id', Id) id: string) { return this.hiring.pipeline(r.user, id); }
  @Post('recruitment/interviews') schedule(@Request() r: any, @Body(Valid) d: D.InterviewDto) { return this.hiring.schedule(r.user, d); }
  @Patch('recruitment/interviews/:id/status') interviewStatus(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.InterviewStatusDto) { return this.hiring.setInterviewStatus(r.user, id, d); }
  @Post('recruitment/interviews/:id/feedback') feedback(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.FeedbackDto) { return this.hiring.submitFeedback(r.user, id, d); }
  @Post('recruitment/offers') offer(@Request() r: any, @Body(Valid) d: D.OfferDto) { return this.hiring.createOffer(r.user, d); }
  @Patch('recruitment/offers/:id/status') offerStatus(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.OfferStatusDto) { return this.hiring.setOfferStatus(r.user, id, d); }
  @Post('recruitment/offers/:id/convert') convert(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.ConvertCandidateDto) { return this.hiring.convert(r.user, id, d); }

  // ── Engagement ──────────────────────────────────────────────────────────

  @Get('announcements') feed(@Request() r: any) { return this.engage.feed(r.user); }
  @Post('announcements') announce(@Request() r: any, @Body(Valid) d: D.AnnouncementDto) { return this.engage.saveAnnouncement(r.user, d); }
  @Patch('announcements/:id') updateAnnouncement(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.AnnouncementDto) { return this.engage.saveAnnouncement(r.user, d, id); }
  @Delete('announcements/:id') deleteAnnouncement(@Request() r: any, @Param('id', Id) id: string) { return this.engage.deleteAnnouncement(r.user, id); }

  @Get('training/courses') courses(@Request() r: any) { return this.engage.listCourses(r.user); }
  @Post('training/courses') createCourse(@Request() r: any, @Body(Valid) d: D.CourseDto) { return this.engage.saveCourse(r.user, d); }
  @Patch('training/courses/:id') updateCourse(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.CourseDto) { return this.engage.saveCourse(r.user, d, id); }
  @Post('training/courses/:id/enroll') enroll(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.EnrollDto) { return this.engage.enroll(r.user, id, d); }
  @Get('training/courses/:id/enrollments') enrollments(@Request() r: any, @Param('id', Id) id: string) { return this.engage.courseEnrollments(r.user, id); }
  @Get('training/me') myTraining(@Request() r: any) { return this.engage.myTraining(r.user); }
  @Patch('training/me/:id') updateTraining(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.EnrollmentProgressDto) { return this.engage.updateMyTraining(r.user, id, d); }

  @Get('surveys') surveys(@Request() r: any) { return this.engage.listSurveys(r.user); }
  @Post('surveys') createSurvey(@Request() r: any, @Body(Valid) d: D.SurveyDto) { return this.engage.saveSurvey(r.user, d); }
  @Patch('surveys/:id') updateSurvey(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.SurveyDto) { return this.engage.saveSurvey(r.user, d, id); }
  @Patch('surveys/:id/status') surveyStatus(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.SurveyStatusDto) { return this.engage.setSurveyStatus(r.user, id, d); }
  @Post('surveys/:id/answer') answer(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.SurveyAnswerDto) { return this.engage.answer(r.user, id, d); }
  @Get('surveys/:id/results') results(@Request() r: any, @Param('id', Id) id: string) { return this.engage.results(r.user, id); }

  @Get('helpdesk/me') myTickets(@Request() r: any) { return this.engage.myTickets(r.user); }
  @Get('helpdesk') tickets(@Request() r: any, @Query('status') s?: string) { return this.engage.listTickets(r.user, s); }
  @Post('helpdesk') raise(@Request() r: any, @Body(Valid) d: D.TicketDto) { return this.engage.raiseTicket(r.user, d); }
  @Post('helpdesk/:id/comments') comment(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.TicketCommentDto) { return this.engage.commentTicket(r.user, id, d); }
  @Patch('helpdesk/:id') updateTicket(@Request() r: any, @Param('id', Id) id: string, @Body(Valid) d: D.TicketUpdateDto) { return this.engage.updateTicket(r.user, id, d); }

  // ── Reports ─────────────────────────────────────────────────────────────

  @Get('reports/summary') summary(@Request() r: any, @Query('from') f?: string, @Query('to') t?: string) { return this.reports.summary(r.user, f, t); }

  // ── Promotion & Salary Revision Approvals ───────────────────────────────

  @Get('promotions')
  listPromotions(@Request() r: any, @Query('employeeId') employeeId?: string, @Query('status') status?: string) {
    return this.people.listPromotionRequests(r.user, employeeId, status);
  }

  @Post('promotions')
  submitPromotion(@Request() r: any, @Body(Valid) body: D.PromotionRequestDto) {
    return this.people.submitPromotionRequest(r.user, body);
  }

  @Post('promotions/:id/approve')
  approvePromotion(@Request() r: any, @Param('id', Id) id: string, @Body('reviewNote') reviewNote?: string) {
    return this.people.approvePromotionRequest(r.user, id, reviewNote);
  }

  @Post('promotions/:id/reject')
  rejectPromotion(@Request() r: any, @Param('id', Id) id: string, @Body('reviewNote') reviewNote?: string) {
    return this.people.rejectPromotionRequest(r.user, id, reviewNote);
  }
}
