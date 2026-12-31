import { 
  BadRequestException, Body, Controller, Delete, 
  Get, NotFoundException, Param, Patch, Post, Query, Request, UseGuards 
} from "@nestjs/common";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { AbilitiesGuard } from "../access-control/abilities.guard";
import { CheckAbilities } from "../access-control/abilities.decorator";
import { Action } from "../access-control/ability.factory";
import { isPlatformAdmin } from "../../common/platform";
import { ClientsService } from "./clients.service";

// Every client route needs a login plus a client permission (admins have all),
// and only sees the caller's company. A client with no company is seen only by
// platform admins (the 2027-01-01 migration fills old clients' company).
// Invoices use the client permission too.
@Controller('api/clients')
@UseGuards(JwtAuthGuard, AbilitiesGuard)
export class ClientsController {
  constructor(private readonly clientsService: ClientsService) {}

  private companyOf(req: any): string | null {
    return req.user?.company?.id || req.user?.companyId || null;
  }

  /** The caller's company; required for everyone except platform admins. */
  private requireCompany(req: any): string {
    const companyId = this.companyOf(req);
    if (!companyId) throw new BadRequestException('Company context not found');
    return companyId;
  }

  private async ownClient(req: any, id: string) {
    const client = await this.clientsService.findOne(id);
    if (isPlatformAdmin(req.user)) return client;
    if (!client.companyId || client.companyId !== this.companyOf(req)) {
      throw new NotFoundException(`Client with ID ${id} not found`);
    }
    return client;
  }

  @Get()
  @CheckAbilities({ action: Action.Read, subject: 'client' })
  async getAllClients(@Request() req: any) {
    const companyId = this.companyOf(req);
    if (!companyId && !isPlatformAdmin(req.user)) throw new BadRequestException('Company context not found');
    return this.clientsService.findAll(companyId);
  }

  // ── Invoices (before `:id` so "invoices" is not read as a client id) ──

  /** The company's own invoices. Filters: status (comma list), clientId, projectId, from, to (YYYY-MM-DD), search, overdue=true. */
  @Get('invoices')
  @CheckAbilities({ action: Action.Read, subject: 'client' })
  getInvoices(
    @Request() req: any,
    @Query('status') status?: string,
    @Query('clientId') clientId?: string,
    @Query('projectId') projectId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('search') search?: string,
    @Query('overdue') overdue?: string,
  ) {
    return this.clientsService.findInvoices(this.requireCompany(req), {
      status, clientId, projectId, from, to, search, overdue: overdue === 'true',
    });
  }

  @Get('invoices/:invoiceId')
  @CheckAbilities({ action: Action.Read, subject: 'client' })
  getInvoice(@Request() req: any, @Param('invoiceId') invoiceId: string) {
    return this.clientsService.findInvoice(this.requireCompany(req), invoiceId);
  }

  /** Email the same invoice again (or for the first time, if the first email failed). */
  @Post('invoices/:invoiceId/send')
  @CheckAbilities({ action: Action.Update, subject: 'client' })
  resendInvoice(@Request() req: any, @Param('invoiceId') invoiceId: string) {
    return this.clientsService.resendInvoice(this.requireCompany(req), invoiceId, req.user?.id);
  }

  @Patch('invoices/:invoiceId/paid')
  @CheckAbilities({ action: Action.Update, subject: 'client' })
  markInvoicePaid(
    @Request() req: any,
    @Param('invoiceId') invoiceId: string,
    @Body() body: { paidAt?: string; note?: string },
  ) {
    return this.clientsService.markInvoicePaid(this.requireCompany(req), invoiceId, body || {});
  }

  @Patch('invoices/:invoiceId/cancel')
  @CheckAbilities({ action: Action.Update, subject: 'client' })
  cancelInvoice(
    @Request() req: any,
    @Param('invoiceId') invoiceId: string,
    @Body() body: { reason?: string },
  ) {
    return this.clientsService.cancelInvoice(this.requireCompany(req), invoiceId, body || {});
  }

  /** Invoice for a project whose client has no client record (name and email in the body). */
  @Post('send-invoice')
  @CheckAbilities({ action: Action.Update, subject: 'client' })
  sendInvoiceWithoutClient(@Body() invoiceData: any, @Request() req: any) {
    const companyId = this.requireCompany(req);
    if (!invoiceData?.clientEmail) throw new BadRequestException('clientEmail is required');
    return this.clientsService.sendInvoice('', companyId, invoiceData, req.user?.id);
  }

  @Get(':id')
  @CheckAbilities({ action: Action.Read, subject: 'client' })
  getOneClient(@Request() req: any, @Param('id') id: string) {
    return this.ownClient(req, id);
  }

  @Post()
  @CheckAbilities({ action: Action.Create, subject: 'client' })
  async createClient(@Request() req: any, @Body() clientData: any) {
    const companyId = this.companyOf(req);
    if (!companyId && !isPlatformAdmin(req.user)) throw new BadRequestException('Company context not found');
    const { id: _id, invoices: _inv, ...rest } = clientData || {};
    return await this.clientsService.create({ ...rest, companyId: companyId || rest?.companyId });
  }

  @Patch(':id')
  @CheckAbilities({ action: Action.Update, subject: 'client' })
  async updateClient(@Request() req: any, @Param('id') id: string, @Body() updateData: any) {
    await this.ownClient(req, id);
    const { companyId, id: _id, invoices: _inv, projects: _proj, ...rest } = updateData || {};
    return await this.clientsService.update(id, rest);
  }

  @Delete(':id')
  @CheckAbilities({ action: Action.Delete, subject: 'client' })
  async deleteClient(@Request() req: any, @Param('id') id: string) {
    await this.ownClient(req, id);
    return await this.clientsService.remove(id);
  }

  @Post(':id/send-invoice')
  @CheckAbilities({ action: Action.Update, subject: 'client' })
  async sendInvoice(
    @Param('id') id: string,
    @Body() invoiceData: any, 
    @Request() req: any 
  ) {
    const companyId = this.requireCompany(req);
    await this.ownClient(req, id);
    return this.clientsService.sendInvoice(id, companyId, invoiceData, req.user?.id);
  }
}
