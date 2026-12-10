import { 
  BadRequestException, Body, Controller, Delete, 
  Get, NotFoundException, Param, Patch, Post, Request, UseGuards 
} from "@nestjs/common";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { ClientsService } from "./clients.service";

// Every client route needs a login and only sees the caller's company.
// Clients saved before company scoping (companyId null) stay visible.
@Controller('api/clients')
@UseGuards(JwtAuthGuard)
export class ClientsController {
  constructor(private readonly clientsService: ClientsService) {}

  private companyOf(req: any): string | null {
    return req.user?.company?.id || req.user?.companyId || null;
  }

  private async ownClient(req: any, id: string) {
    const client = await this.clientsService.findOne(id);
    const companyId = this.companyOf(req);
    if (client.companyId && companyId && client.companyId !== companyId) {
      throw new NotFoundException(`Client with ID ${id} not found`);
    }
    return client;
  }

  @Get()
  async getAllClients(@Request() req: any) {
    const companyId = this.companyOf(req);
    const all = await this.clientsService.findAll();
    return companyId ? all.filter((c) => !c.companyId || c.companyId === companyId) : all;
  }

  @Get(':id')
  getOneClient(@Request() req: any, @Param('id') id: string) {
    return this.ownClient(req, id);
  }

  @Post()
  async createClient(@Request() req: any, @Body() clientData: any) {
    const companyId = this.companyOf(req);
    return await this.clientsService.create({ ...clientData, companyId: companyId || clientData?.companyId });
  }

  @Patch(':id')
  async updateClient(@Request() req: any, @Param('id') id: string, @Body() updateData: any) {
    await this.ownClient(req, id);
    const { companyId, id: _id, ...rest } = updateData || {};
    return await this.clientsService.update(id, rest);
  }

  @Delete(':id')
  async deleteClient(@Request() req: any, @Param('id') id: string) {
    await this.ownClient(req, id);
    return await this.clientsService.remove(id);
  }

  @Post(':id/send-invoice')
  async sendInvoice(
    @Param('id') id: string,
    @Body() invoiceData: any, 
    @Request() req: any 
  ) {
    const companyId = req.user?.companyId || req.user?.company?.id;
    if (!companyId) {
      throw new BadRequestException('Company context not found');
    }
    await this.ownClient(req, id);
    return this.clientsService.sendInvoice(id, companyId, invoiceData);
  }
}