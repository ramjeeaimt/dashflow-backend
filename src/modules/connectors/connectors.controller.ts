import { BadRequestException, Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Request, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ConnectorsService } from './connectors.service';

const companyOf = (req: any): string => {
  const id = req.user?.company?.id;
  if (!id) throw new BadRequestException('Your account is not linked to a company.');
  return id;
};

@Controller('connectors')
@UseGuards(JwtAuthGuard)
export class ConnectorsController {
  constructor(private readonly service: ConnectorsService) {}

  @Get('scopes')
  getScopes(@Request() req: any) {
    return this.service.scopesFor(req.user);
  }

  @Get('policy')
  getPolicy(@Request() req: any) {
    return this.service.getPolicy(companyOf(req), req.user);
  }

  @Patch('policy')
  updatePolicy(@Body() body: any, @Request() req: any) {
    return this.service.updatePolicy(companyOf(req), req.user, body);
  }

  @Get('tokens')
  listTokens(@Request() req: any) {
    return this.service.listTokens(companyOf(req), req.user);
  }

  @Post('tokens')
  createToken(@Body() body: any, @Request() req: any) {
    return this.service.createToken(companyOf(req), req.user, body);
  }

  @Patch('tokens/:id')
  updateToken(@Param('id', ParseUUIDPipe) id: string, @Body() body: any, @Request() req: any) {
    return this.service.updateToken(companyOf(req), req.user, id, body);
  }

  @Delete('tokens/:id')
  revokeToken(@Param('id', ParseUUIDPipe) id: string, @Request() req: any) {
    return this.service.revokeToken(companyOf(req), req.user, id);
  }

  @Get('logs')
  listAuditLogs(@Request() req: any) {
    return this.service.listAuditLogs(companyOf(req), req.user);
  }
}
