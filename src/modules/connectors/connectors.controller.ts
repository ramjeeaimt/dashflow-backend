import { Body, Controller, Delete, Get, Param, Patch, Post, Request, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CONNECTOR_SCOPES, ConnectorsService } from './connectors.service';

@Controller('connectors')
@UseGuards(JwtAuthGuard)
export class ConnectorsController {
  constructor(private readonly service: ConnectorsService) {}

  @Get('scopes')
  getScopes() {
    return CONNECTOR_SCOPES;
  }

  @Get('policy')
  getPolicy(@Request() req: any) {
    return this.service.getPolicy(req.user.company.id);
  }

  @Patch('policy')
  updatePolicy(@Body() body: any, @Request() req: any) {
    return this.service.updatePolicy(req.user.company.id, req.user, body);
  }

  @Get('tokens')
  listTokens(@Request() req: any) {
    return this.service.listTokens(req.user.company.id, req.user);
  }

  @Post('tokens')
  createToken(@Body() body: any, @Request() req: any) {
    return this.service.createToken(req.user.company.id, req.user, body);
  }

  @Patch('tokens/:id')
  updateToken(@Param('id') id: string, @Body() body: any, @Request() req: any) {
    return this.service.updateToken(req.user.company.id, req.user, id, body);
  }

  @Delete('tokens/:id')
  revokeToken(@Param('id') id: string, @Request() req: any) {
    return this.service.revokeToken(req.user.company.id, req.user, id);
  }

  @Get('logs')
  listAuditLogs(@Request() req: any) {
    return this.service.listAuditLogs(req.user.company.id, req.user);
  }
}
