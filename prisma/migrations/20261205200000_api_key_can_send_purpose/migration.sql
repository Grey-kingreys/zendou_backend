-- CreateEnum
CREATE TYPE "ApiKeyPurpose" AS ENUM ('API', 'MCP');

-- AlterTable
ALTER TABLE "ApiKey" ADD COLUMN     "canSend" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "purpose" "ApiKeyPurpose" NOT NULL DEFAULT 'API';
