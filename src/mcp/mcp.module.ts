import { Module } from '@nestjs/common';
import { ApiKeysModule } from '../api-keys/api-keys.module';
import { McpController } from './mcp.controller';

/** Serveur MCP distant (`POST /mcp`), voir `mcp.controller.ts`. */
@Module({
  imports: [ApiKeysModule],
  controllers: [McpController],
})
export class McpModule {}
