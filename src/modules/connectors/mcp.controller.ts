import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  MethodNotAllowedException,
  Post,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import type { Response } from 'express';
import { RawResponse } from '../../common/interceptors/transform.interceptor';
import { ConnectorsService } from './connectors.service';

const PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18'];

/**
 * Permission-scoped MCP (Model Context Protocol) JSON-RPC 2.0 endpoint (`/mcp`)
 * for LLMs (Claude, Cursor, Antigravity, ChatGPT) & external connectors.
 */
@Controller('mcp')
export class McpController {
  constructor(private readonly service: ConnectorsService) {}

  private extractToken(authHeader?: string, apiKeyHeader?: string): string {
    if (apiKeyHeader?.trim()) return apiKeyHeader.trim();
    if (/^bearer /i.test(authHeader || '')) return authHeader!.slice(7).trim();
    throw new UnauthorizedException('Missing Bearer df_live_... token or X-Api-Key header.');
  }

  @Get('tools')
  async listToolsRest(
    @Headers('authorization') authHeader?: string,
    @Headers('x-api-key') apiKeyHeader?: string,
  ) {
    const token = await this.service.authenticateRawToken(this.extractToken(authHeader, apiKeyHeader));
    const permissions = await this.service.activeScopes(token);
    return {
      server: 'dashflow-mcp',
      tokenName: token.name,
      permissions,
      tools: this.service.getMcpToolsForPermissions(permissions),
    };
  }

  /** MCP clients probe for a server stream; 405 tells them there is none. */
  @Get()
  noStream() {
    throw new MethodNotAllowedException('Use POST for MCP requests.');
  }

  // Replies are plain JSON-RPC. The app's usual { data, statusCode } envelope
  // would make them unreadable to every MCP client.
  @Post()
  @HttpCode(200)
  @RawResponse()
  async handleRpc(
    @Body() rpc: any,
    @Res({ passthrough: true }) res: Response,
    @Headers('authorization') authHeader?: string,
    @Headers('x-api-key') apiKeyHeader?: string,
  ) {
    const token = await this.service.authenticateRawToken(this.extractToken(authHeader, apiKeyHeader));
    const id = rpc?.id ?? null;
    const method = rpc?.method;

    // Notifications carry no id and must not be answered.
    if (typeof method === 'string' && method.startsWith('notifications/')) {
      res.status(202);
      return undefined;
    }

    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSIONS.includes(rpc?.params?.protocolVersion)
            ? rpc.params.protocolVersion
            : PROTOCOL_VERSIONS[0],
          serverInfo: { name: 'dashflow-mcp', version: '1.0.0' },
          capabilities: { tools: {} },
        },
      };
    }

    if (method === 'tools/list') {
      const tools = this.service.getMcpToolsForPermissions(await this.service.activeScopes(token)).map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      }));
      return { jsonrpc: '2.0', id, result: { tools } };
    }

    if (method === 'tools/call') {
      const name = rpc?.params?.name;
      const args = rpc?.params?.arguments ?? {};
      try {
        const data = await this.service.executeMcpTool(token, name, args);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          },
        };
      } catch (err: any) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: err?.message || 'Tool execution failed' }],
          },
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }
}
