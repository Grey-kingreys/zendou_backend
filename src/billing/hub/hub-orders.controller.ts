import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '../../auth';
import type { AuthUser } from '../../auth';
import { SessionOrApiKeyGuard } from '../../common/session-or-api-key.guard';
import type { RawEntriesListQuery } from '../billing.types';
import { CreateHubOrderDto } from './dto/create-hub-order.dto';
import { HubOrderOtpDto } from './dto/hub-order-otp.dto';
import { RetryHubOrderDto } from './dto/retry-hub-order.dto';
import { HubOrdersService } from './hub-orders.service';
import type {
  HubMethodsResponse,
  HubOrderItem,
  PaginatedHubOrders,
} from './hub.types';

/**
 * Paiement des packs par le hub Djomy (V24) : session seulement, comme le
 * reste de `/v1/billing` (aucune route n'est ouverte aux clés API). Une
 * commande n'est visible que de son propriétaire (404 sinon).
 */
@Controller('billing')
@UseGuards(SessionOrApiKeyGuard)
export class HubOrdersController {
  constructor(private readonly hubOrdersService: HubOrdersService) {}

  @Get('hub/methods')
  listMethods(): HubMethodsResponse {
    return this.hubOrdersService.listMethods();
  }

  @Post('orders')
  @HttpCode(HttpStatus.CREATED)
  createOrder(
    @Body() dto: CreateHubOrderDto,
    @CurrentUser() user: AuthUser,
  ): Promise<HubOrderItem> {
    return this.hubOrdersService.createOrder(user.id, dto);
  }

  @Get('orders')
  listOrders(
    @Query() query: RawEntriesListQuery,
    @CurrentUser() user: AuthUser,
  ): Promise<PaginatedHubOrders> {
    return this.hubOrdersService.listOrders(user.id, query);
  }

  @Get('orders/:id')
  getOrder(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
  ): Promise<HubOrderItem> {
    return this.hubOrdersService.getOrder(user.id, id);
  }

  @Post('orders/:id/otp')
  @HttpCode(HttpStatus.OK)
  confirmOtp(
    @Param('id') id: string,
    @Body() dto: HubOrderOtpDto,
    @CurrentUser() user: AuthUser,
  ): Promise<HubOrderItem> {
    return this.hubOrdersService.confirmOtp(user.id, id, dto);
  }

  @Post('orders/:id/retry')
  @HttpCode(HttpStatus.OK)
  retryOrder(
    @Param('id') id: string,
    @Body() dto: RetryHubOrderDto,
    @CurrentUser() user: AuthUser,
  ): Promise<HubOrderItem> {
    return this.hubOrdersService.retryOrder(user.id, id, dto);
  }
}
