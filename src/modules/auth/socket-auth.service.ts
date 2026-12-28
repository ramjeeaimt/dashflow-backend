import { Injectable, OnModuleInit } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { isPlatformAdmin } from '../../common/platform';
import { NotificationsGateway } from '../notifications/notifications.gateway';
import { onAuthChanged } from './auth-cache';
import { JwtStrategy } from './jwt.strategy';

/** Gives the live socket the same login rules as the REST API. */
@Injectable()
export class SocketAuthService implements OnModuleInit {
  constructor(
    private readonly jwt: JwtService,
    private readonly strategy: JwtStrategy,
    private readonly gateway: NotificationsGateway,
  ) {}

  onModuleInit() {
    this.gateway.useAuthenticator((token) => this.userFor(token));
    onAuthChanged((userId) => {
      this.gateway.recheck(userId).catch(() => undefined);
    });
  }

  private async userFor(token: string): Promise<any | null> {
    let payload: any;
    try {
      payload = await this.jwt.verifyAsync(token);
    } catch {
      return null;
    }
    const user = await this.strategy.validate(payload);
    if (!user) return null;
    const company: any = user.company;
    if (!isPlatformAdmin(user) && (company?.status === 'blocked' || company?.isDeleted)) return null;
    return user;
  }
}
