import { Body, Controller, Get, HttpCode, Inject, Post, Req, UseGuards } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { eq } from 'drizzle-orm';
import { DB, Db } from '../db/database.module';
import * as schema from '../db/schema';
import { LoginThrottlerGuard } from './login-throttle';
import { OperatorAuthGuard, OperatorRequest } from './operator-auth.guard';
import { AnySession } from './permissions';
import { SessionsService } from './sessions.service';

@Controller('admin/v1/auth')
export class AuthController {
  constructor(
    private readonly sessions: SessionsService,
    @Inject(DB) private readonly db: Db,
  ) {}

  @Post('login')
  @HttpCode(200)
  @UseGuards(LoginThrottlerGuard)
  // The activation bucket belongs to POST /v1/installations/activate.
  @SkipThrottle({ activation: true })
  async login(@Body() body: unknown): Promise<{ token: string; expiresAt: string; absoluteExpiresAt: string }> {
    const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
    const { token, expiresAt, absoluteExpiresAt } = await this.sessions.login(b.email, b.password, b.totp);
    return { token, expiresAt: expiresAt.toISOString(), absoluteExpiresAt: absoluteExpiresAt.toISOString() };
  }

  // Not behind the login throttler: it needs a live bearer token, so it is no
  // password-guessing surface.
  @Post('refresh')
  @HttpCode(200)
  @UseGuards(OperatorAuthGuard)
  @AnySession()
  async refresh(@Req() req: OperatorRequest): Promise<{ token: string; expiresAt: string; absoluteExpiresAt: string }> {
    const { token, expiresAt, absoluteExpiresAt } = await this.sessions.refresh(req.operator!.sessionId);
    return { token, expiresAt: expiresAt.toISOString(), absoluteExpiresAt: absoluteExpiresAt.toISOString() };
  }

  @Post('logout')
  @HttpCode(204)
  @UseGuards(OperatorAuthGuard)
  @AnySession()
  async logout(@Req() req: OperatorRequest): Promise<void> {
    await this.sessions.revoke(req.operator!.sessionId);
  }

  @Get('me')
  @UseGuards(OperatorAuthGuard)
  @AnySession()
  async me(@Req() req: OperatorRequest) {
    const op = req.operator!;
    const [row] = await this.db.select().from(schema.operator).where(eq(schema.operator.id, op.id));
    const roles = await this.db
      .select({ key: schema.role.key })
      .from(schema.operatorRole)
      .innerJoin(schema.role, eq(schema.role.id, schema.operatorRole.roleId))
      .where(eq(schema.operatorRole.operatorId, op.id));
    return {
      id: op.id,
      email: row.email,
      name: row.displayName,
      roles: roles.map((r) => r.key).sort(),
      permissions: [...op.permissions].sort(),
    };
  }
}
