import { Module } from '@nestjs/common';
import { ApiKeysModule } from '../api-keys/api-keys.module';
import { OAuthModule } from '../oauth/oauth.module';
import { McpAuthGuard } from './mcp-auth.guard';
import { McpController } from './mcp.controller';

/**
 * Serveur MCP distant (`POST /mcp`), voir `mcp.controller.ts`. `OAuthModule`
 * apporte la traduction des jetons OAuth en clés API (`McpAuthGuard`).
 */
@Module({
  imports: [ApiKeysModule, OAuthModule],
  controllers: [McpController],
  providers: [McpAuthGuard],
})
export class McpModule {}
