import { Body, Controller, Get, Headers, HttpCode, Post, UnauthorizedException } from '@nestjs/common';
import { ConnectorsService } from './connectors.service';

/**
 * Permission-scoped MCP (Model Context Protocol) JSON-RPC 2.0 endpoint (`/mcp`)
 * for LLMs (Claude, Cursor, Antigravity, ChatGPT) & external connectors.
 */
@Controller('mcp')
export class McpController {
  constructor(private readonly service: ConnectorsService) {}

  private extractToken(authHeader?: string, apiKeyHeader?: string): string {
    if (apiKeyHeader?.trim()) return apiKeyHeader.trim();
    if (authHeader?.startsWith('Bearer ')) return authHeader.slice(7).trim();
    throw new UnauthorizedException('Missing Bearer df_live_... token or X-Api-Key header.');
  }

  @Get('tools')
  async listToolsRest(
    @Headers('authorization') authHeader?: string,
    @Headers('x-api-key') apiKeyHeader?: string,
  ) {
    const token = await this.service.authenticateRawToken(this.extractToken(authHeader, apiKeyHeader));
    return {
      server: 'dashflow-mcp',
      tokenName: token.name,
      permissions: token.permissions,
      tools: this.service.getMcpToolsForPermissions(token.permissions || []),
    };
  }

  @Post()
  @HttpCode(200)
  async handleRpc(
    @Body() rpc: any,
    @Headers('authorization') authHeader?: string,
    @Headers('x-api-key') apiKeyHeader?: string,
  ) {
    const token = await this.service.authenticateRawToken(this.extractToken(authHeader, apiKeyHeader));
    const id = rpc?.id ?? null;
    const method = rpc?.method;

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          serverInfo: { name: 'dashflow-mcp', version: '1.0.0' },
          capabilities: { tools: {} },
        },
      };
    }

    if (method === 'notifications/initialized') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      const tools = this.service.getMcpToolsForPermissions(token.permissions || []).map((t) => ({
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
