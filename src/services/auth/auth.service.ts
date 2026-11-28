import crypto from 'crypto';
import bcrypt from 'bcrypt';
import jwt, { JsonWebTokenError, TokenExpiredError } from 'jsonwebtoken';
import { AuthProvider, User } from '@prisma/client';
import { OAuth2Client } from 'google-auth-library';
import { env } from '../../config/env';
import { captureError, log } from '../../config/observability';
import { UserRepository } from '../../repositories/auth/user.repository';
import { SessionRepository } from '../../repositories/auth/session.repository';
import { MailService } from '../mail/mail.service';
import { AppError } from '../../types/errors';
import { AuthenticatedUser, AuthResponse, JwtPayload } from '../../types/express';
import { getPasswordPolicyError } from './passwordPolicy';
import {
  AppleIdentity,
  AppleIdentityTokenVerifier,
  AppleKeysUnavailableError,
} from './appleIdentityToken';
import { AppleAuthClient, createAppleAuthClient } from './appleAuthClient';

const BCRYPT_ROUNDS = 10;
const RESET_TOKEN_BYTES = 32;
const RESET_TOKEN_TTL_MS = 60 * 60 * 1000;
const REFRESH_TOKEN_BYTES = 32;
const DAY_MS = 24 * 60 * 60 * 1000;
const APPLE_PRIVATE_RELAY_DOMAIN = '@privaterelay.appleid.com';
const APPLE_FALLBACK_NAME = 'Usuário Apple';

export interface AuthServiceConfig {
  jwtSecret: string;
  jwtExpiresIn: string;
  refreshTokenTtlDays: number;
  googleClientId: string;
  appleBundleId: string;
  resetPasswordUrl: string;
}

export interface AppleLoginInput {
  identityToken: string;
  nonce: string;
  /** Só vem no primeiro login com a Apple. */
  fullName?: string | null;
  /** Código de uso único trocado pelo refresh token da Apple (revogação). */
  authorizationCode?: string | null;
}

export class AuthService {
  private readonly googleClient: OAuth2Client;

  constructor(
    private readonly userRepository: UserRepository = new UserRepository(),
    private readonly sessionRepository: SessionRepository = new SessionRepository(),
    private readonly config: AuthServiceConfig = {
      jwtSecret: env.jwtSecret,
      jwtExpiresIn: env.jwtExpiresIn,
      refreshTokenTtlDays: env.refreshTokenTtlDays,
      googleClientId: env.googleClientId,
      appleBundleId: env.appleBundleId,
      resetPasswordUrl: env.resetPasswordUrl,
    },
    private readonly mailService: MailService = new MailService(),
    private readonly appleVerifier: AppleIdentityTokenVerifier = new AppleIdentityTokenVerifier(),
    private readonly appleClient: AppleAuthClient = createAppleAuthClient(),
  ) {
    this.googleClient = new OAuth2Client(this.config.googleClientId);
  }

  async register(name: string, email: string, password: string): Promise<AuthResponse> {
    this.validateCredentialsInput(name, email, password);

    const existing = await this.userRepository.findByEmail(email.toLowerCase());
    if (existing) {
      throw new AppError('E-mail já cadastrado', 409);
    }

    const passwordHash = await this.hashPassword(password);
    const user = await this.userRepository.create({
      name: name.trim(),
      email: email.toLowerCase().trim(),
      passwordHash,
      provider: AuthProvider.local,
    });

    return this.buildAuthResponse(user);
  }

  async login(email: string, password: string): Promise<AuthResponse> {
    if (!email?.trim() || !password) {
      throw new AppError('Credenciais inválidas', 401);
    }

    const user = await this.userRepository.findByEmail(email.toLowerCase().trim());
    if (!user || !user.passwordHash) {
      throw new AppError('Credenciais inválidas', 401);
    }

    const isValid = await this.comparePassword(password, user.passwordHash);
    if (!isValid) {
      throw new AppError('Credenciais inválidas', 401);
    }

    return this.buildAuthResponse(user);
  }

  async googleLogin(idToken: string): Promise<AuthResponse> {
    if (!idToken?.trim()) {
      throw new AppError('Token do Google é obrigatório', 400);
    }

    if (!this.config.googleClientId) {
      throw new AppError('Login com Google não está configurado', 500);
    }

    let payload;
    try {
      const ticket = await this.googleClient.verifyIdToken({
        idToken,
        audience: this.config.googleClientId,
      });
      payload = ticket.getPayload();
    } catch {
      throw new AppError('Token do Google inválido', 401);
    }

    if (!payload?.email || !payload.email_verified) {
      throw new AppError('Token do Google inválido', 401);
    }

    const email = payload.email.toLowerCase();
    const name = payload.name?.trim() || email.split('@')[0];

    let user = await this.userRepository.findByEmail(email);
    if (!user) {
      user = await this.userRepository.create({
        name,
        email,
        passwordHash: null,
        provider: AuthProvider.google,
      });
    }

    return this.buildAuthResponse(user);
  }

  /**
   * Login com Apple. `nonce` é o valor original gerado pelo app; a Apple recebeu
   * só o SHA-256 dele, que volta dentro do token. Conferir os dois impede que um
   * token capturado seja reaproveitado. `fullName` só chega no primeiro login.
   */
  async appleLogin({
    identityToken,
    nonce,
    fullName,
    authorizationCode,
  }: AppleLoginInput): Promise<AuthResponse> {
    if (!identityToken?.trim()) {
      throw new AppError('Token da Apple é obrigatório', 400);
    }
    if (!nonce?.trim()) {
      throw new AppError('Nonce do login com Apple é obrigatório', 400);
    }

    let identity: AppleIdentity;
    try {
      identity = await this.appleVerifier.verify(identityToken, this.config.appleBundleId);
    } catch (error) {
      if (error instanceof AppleKeysUnavailableError) {
        throw new AppError(
          'Não foi possível validar o login com a Apple agora. Tente novamente.',
          503,
        );
      }
      throw new AppError('Token da Apple inválido', 401);
    }

    if (identity.nonce !== this.hashOpaqueToken(nonce)) {
      throw new AppError('Token da Apple inválido', 401);
    }

    const user = await this.findOrCreateAppleUser(identity, fullName);
    await this.saveAppleRefreshToken(user.id, authorizationCode);

    return this.buildAuthResponse(user);
  }

  private async findOrCreateAppleUser(
    identity: AppleIdentity,
    fullName: string | null | undefined,
  ): Promise<User> {
    const userByAppleId = await this.userRepository.findByAppleId(identity.sub);
    if (userByAppleId) {
      return userByAppleId;
    }

    if (!identity.email || !identity.emailVerified) {
      throw new AppError('Não foi possível obter o e-mail da conta Apple', 401);
    }
    const email = identity.email.toLowerCase();

    const userByEmail = await this.userRepository.findByEmail(email);
    if (userByEmail) {
      if (userByEmail.appleId) {
        throw new AppError('Este e-mail já está vinculado a outra conta Apple', 409);
      }
      // Conta criada antes com o mesmo e-mail (senha ou Google): passa a aceitar a Apple também.
      return this.userRepository.linkAppleId(userByEmail.id, identity.sub);
    }

    return this.userRepository.create({
      name: this.appleDisplayName(fullName, email),
      email,
      passwordHash: null,
      provider: AuthProvider.apple,
      appleId: identity.sub,
    });
  }

  /**
   * Guarda o refresh token da Apple para revogá-lo quando a conta for excluída.
   * Uma falha aqui não impede o login: só deixa a revogação sem token.
   */
  private async saveAppleRefreshToken(
    userId: string,
    authorizationCode: string | null | undefined,
  ): Promise<void> {
    if (!authorizationCode) {
      return;
    }
    if (!this.appleClient.isConfigured()) {
      log('warn', 'Sign in with Apple sem chave .p8 configurada; refresh token não salvo');
      return;
    }

    try {
      const refreshToken = await this.appleClient.exchangeAuthorizationCode(authorizationCode);
      await this.userRepository.setAppleRefreshToken(userId, refreshToken);
    } catch (error) {
      captureError(error, { context: 'AuthService.saveAppleRefreshToken' });
    }
  }

  async hashPassword(password: string): Promise<string> {
    return bcrypt.hash(password, BCRYPT_ROUNDS);
  }

  async comparePassword(password: string, hash: string): Promise<boolean> {
    return bcrypt.compare(password, hash);
  }

  generateToken(user: Pick<User, 'id' | 'email'>, sessionId: string): string {
    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      sid: sessionId,
    };

    return jwt.sign(payload, this.config.jwtSecret, {
      expiresIn: this.config.jwtExpiresIn as jwt.SignOptions['expiresIn'],
      algorithm: 'HS256',
    });
  }

  verifyToken(token: string): JwtPayload {
    try {
      const decoded = jwt.verify(token, this.config.jwtSecret, {
        algorithms: ['HS256'],
      }) as JwtPayload;
      if (!decoded.sub || !decoded.email || !decoded.sid) {
        throw new AppError('Token inválido', 401);
      }
      return decoded;
    } catch (error) {
      if (error instanceof TokenExpiredError) {
        throw new AppError('Token expirado', 401);
      }
      if (error instanceof JsonWebTokenError) {
        throw new AppError('Token inválido', 401);
      }
      throw error;
    }
  }

  async refresh(refreshToken: string): Promise<AuthResponse> {
    if (!refreshToken?.trim()) {
      throw new AppError('Refresh token é obrigatório', 400);
    }

    const currentHash = this.hashOpaqueToken(refreshToken);
    const session = await this.sessionRepository.findByRefreshTokenHash(currentHash);
    if (!session) {
      throw new AppError('Sessão encerrada. Faça login novamente.', 401);
    }

    if (!session.expiresAt || session.expiresAt.getTime() <= Date.now()) {
      await this.sessionRepository.deleteById(session.id);
      throw new AppError('Sessão expirada. Faça login novamente.', 401);
    }

    const user = await this.userRepository.findById(session.userId);
    if (!user) {
      throw new AppError('Usuário não encontrado', 401);
    }

    const nextRefreshToken = this.generateRefreshToken();
    const rotated = await this.sessionRepository.rotateRefreshToken(
      session.id,
      currentHash,
      this.hashOpaqueToken(nextRefreshToken),
      this.refreshTokenExpiresAt(),
    );
    if (!rotated) {
      throw new AppError('Sessão encerrada. Faça login novamente.', 401);
    }

    return {
      token: this.generateToken(user, session.id),
      refreshToken: nextRefreshToken,
      user: this.toPublicUser(user),
    };
  }

  async logout(sessionId: string): Promise<void> {
    await this.sessionRepository.deleteById(sessionId);
  }

  async requestPasswordReset(email: string): Promise<void> {
    if (!email?.trim()) {
      throw new AppError('E-mail é obrigatório', 400);
    }

    const user = await this.userRepository.findByEmail(email.toLowerCase().trim());
    if (!user || !user.passwordHash) {
      return;
    }

    const rawToken = crypto.randomBytes(RESET_TOKEN_BYTES).toString('hex');
    const expiresAt = new Date(Date.now() + RESET_TOKEN_TTL_MS);
    await this.userRepository.setResetToken(user.id, this.hashOpaqueToken(rawToken), expiresAt);

    const resetLink = `${this.config.resetPasswordUrl}?token=${rawToken}`;
    await this.mailService.sendPasswordResetEmail({
      to: user.email,
      name: user.name,
      resetLink,
    });
  }

  async resetPassword(token: string, newPassword: string): Promise<void> {
    if (!token?.trim()) {
      throw new AppError('Token é obrigatório', 400);
    }
    if (!newPassword) {
      throw new AppError('Senha é obrigatória', 400);
    }
    this.assertStrongPassword(newPassword);

    const user = await this.userRepository.findByResetTokenHash(this.hashOpaqueToken(token));
    if (!user) {
      throw new AppError('Token inválido ou expirado', 400);
    }

    const passwordHash = await this.hashPassword(newPassword);
    await this.userRepository.resetPassword(user.id, passwordHash);
    await this.sessionRepository.deleteAllByUserId(user.id);
  }

  private hashOpaqueToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  private generateRefreshToken(): string {
    return crypto.randomBytes(REFRESH_TOKEN_BYTES).toString('hex');
  }

  private refreshTokenExpiresAt(): Date {
    return new Date(Date.now() + this.config.refreshTokenTtlDays * DAY_MS);
  }

  private appleDisplayName(fullName: string | null | undefined, email: string): string {
    const name = fullName?.trim();
    if (name) {
      return name;
    }
    // O prefixo de um e-mail de retransmissão é aleatório; não serve como nome.
    return email.endsWith(APPLE_PRIVATE_RELAY_DOMAIN) ? APPLE_FALLBACK_NAME : email.split('@')[0];
  }

  private toPublicUser(user: User): AuthenticatedUser {
    return {
      id: user.id,
      name: user.name,
      email: user.email,
      provider: user.provider,
    };
  }

  private validateCredentialsInput(name: string, email: string, password: string): void {
    if (!name?.trim()) {
      throw new AppError('Nome é obrigatório', 400);
    }
    if (!email?.trim()) {
      throw new AppError('E-mail é obrigatório', 400);
    }
    if (!password) {
      throw new AppError('Senha é obrigatória', 400);
    }
    this.assertStrongPassword(password);
  }

  private assertStrongPassword(password: string): void {
    const policyError = getPasswordPolicyError(password);
    if (policyError) {
      throw new AppError(policyError, 400);
    }
  }

  private async buildAuthResponse(user: User): Promise<AuthResponse> {
    // Sessões abandonadas (app desinstalado etc.) nunca passam pelo /refresh,
    // então aproveitamos cada novo login para limpar as expiradas do usuário.
    await this.sessionRepository.deleteExpiredByUserId(user.id);

    const refreshToken = this.generateRefreshToken();
    const session = await this.sessionRepository.create(
      user.id,
      this.hashOpaqueToken(refreshToken),
      this.refreshTokenExpiresAt(),
    );

    return {
      token: this.generateToken(user, session.id),
      refreshToken,
      user: this.toPublicUser(user),
    };
  }
}
