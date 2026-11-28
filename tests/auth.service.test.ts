// auth.service.test.ts — RF01, RF02, RF03, RF04, RF05, RN01, RN02, RN03, RNF04, RNF05

import { AuthProvider, User } from '@prisma/client';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { AppleLoginInput, AuthService } from '../src/services/auth/auth.service';
import {
  AppleIdentityTokenVerifier,
  AppleKeysUnavailableError,
} from '../src/services/auth/appleIdentityToken';
import { AppleAuthClient } from '../src/services/auth/appleAuthClient';
import { UserRepository } from '../src/repositories/auth/user.repository';
import { SessionRepository } from '../src/repositories/auth/session.repository';
import { MailService } from '../src/services/mail/mail.service';
import { AppError } from '../src/types/errors';

function buildUser(overrides: Partial<User> = {}): User {
  const now = new Date();
  return {
    id: 'user-1',
    name: 'Maria Silva',
    email: 'maria@example.com',
    passwordHash: null,
    provider: AuthProvider.local,
    appleId: null,
    appleRefreshToken: null,
    resetTokenHash: null,
    resetTokenExpiresAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function mockGoogleVerify(authService: AuthService, verifyIdToken: jest.Mock): void {
  (
    authService as unknown as { googleClient: { verifyIdToken: typeof verifyIdToken } }
  ).googleClient = { verifyIdToken };
}

describe('AuthService', () => {
  const config = {
    jwtSecret: 'test-secret',
    jwtExpiresIn: '1h',
    refreshTokenTtlDays: 60,
    googleClientId: 'google-client-id',
    appleBundleId: 'com.example.app',
    resetPasswordUrl: 'vagareapp://reset-password',
  };

  let userRepository: jest.Mocked<UserRepository>;
  let sessionRepository: jest.Mocked<SessionRepository>;
  let mailService: jest.Mocked<MailService>;
  let appleVerifier: jest.Mocked<AppleIdentityTokenVerifier>;
  let appleClient: jest.Mocked<AppleAuthClient>;
  let authService: AuthService;

  beforeEach(() => {
    userRepository = {
      findByEmail: jest.fn(),
      findById: jest.fn(),
      findByAppleId: jest.fn(),
      linkAppleId: jest.fn(),
      setAppleRefreshToken: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      setResetToken: jest.fn(),
      findByResetTokenHash: jest.fn(),
      resetPassword: jest.fn(),
    } as unknown as jest.Mocked<UserRepository>;

    sessionRepository = {
      create: jest.fn().mockResolvedValue({ id: 'session-1' }),
      existsById: jest.fn(),
      findByRefreshTokenHash: jest.fn(),
      rotateRefreshToken: jest.fn(),
      deleteById: jest.fn(),
      deleteAllByUserId: jest.fn(),
      deleteExpiredByUserId: jest.fn(),
    } as unknown as jest.Mocked<SessionRepository>;

    mailService = {
      sendPasswordResetEmail: jest.fn(),
    } as unknown as jest.Mocked<MailService>;

    appleVerifier = {
      verify: jest.fn(),
    } as unknown as jest.Mocked<AppleIdentityTokenVerifier>;

    appleClient = {
      isConfigured: jest.fn().mockReturnValue(true),
      exchangeAuthorizationCode: jest.fn().mockResolvedValue('apple-refresh-token'),
      revokeRefreshToken: jest.fn(),
    } as unknown as jest.Mocked<AppleAuthClient>;

    authService = new AuthService(
      userRepository,
      sessionRepository,
      config,
      mailService,
      appleVerifier,
      appleClient,
    );
  });

  describe('hashPassword / comparePassword', () => {
    it('gera hash bcrypt diferente da senha em texto puro', async () => {
      const password = 'senha123';
      const hash = await authService.hashPassword(password);

      expect(hash).not.toBe(password);
      expect(hash.startsWith('$2')).toBe(true);
    });

    it('valida corretamente a senha contra o hash', async () => {
      const password = 'senha123';
      const hash = await authService.hashPassword(password);

      await expect(authService.comparePassword(password, hash)).resolves.toBe(true);
      await expect(authService.comparePassword('outra', hash)).resolves.toBe(false);
    });
  });

  describe('generateToken / verifyToken', () => {
    it('gera e valida um JWT com sub, email e sid', () => {
      const token = authService.generateToken(
        {
          id: 'user-1',
          email: 'maria@example.com',
        },
        'session-1',
      );

      const payload = authService.verifyToken(token);

      expect(payload.sub).toBe('user-1');
      expect(payload.email).toBe('maria@example.com');
      expect(payload.sid).toBe('session-1');
    });

    it('rejeita token sem sid com 401', () => {
      const token = jwt.sign({ sub: 'user-1', email: 'maria@example.com' }, config.jwtSecret, {
        expiresIn: '1h',
      });

      try {
        authService.verifyToken(token);
        throw new Error('deveria ter lançado');
      } catch (error) {
        expect(error).toBeInstanceOf(AppError);
        expect((error as AppError).statusCode).toBe(401);
        expect((error as AppError).message).toBe('Token inválido');
      }
    });

    it('rejeita token inválido com 401', () => {
      try {
        authService.verifyToken('token.invalido');
        throw new Error('deveria ter lançado');
      } catch (error) {
        expect(error).toBeInstanceOf(AppError);
        expect((error as AppError).statusCode).toBe(401);
        expect((error as AppError).message).toBe('Token inválido');
      }
    });

    it('rejeita token com assinatura inválida com 401', () => {
      const token = jwt.sign(
        { sub: 'user-1', email: 'maria@example.com', sid: 'session-1' },
        'secret-errado',
        { expiresIn: '1h' },
      );

      try {
        authService.verifyToken(token);
        throw new Error('deveria ter lançado');
      } catch (error) {
        expect(error).toBeInstanceOf(AppError);
        expect((error as AppError).statusCode).toBe(401);
        expect((error as AppError).message).toBe('Token inválido');
      }
    });

    it('rejeita token expirado com 401 e mensagem clara', () => {
      const expired = jwt.sign({ sub: 'user-1', email: 'maria@example.com' }, config.jwtSecret, {
        expiresIn: -10,
      });

      try {
        authService.verifyToken(expired);
        throw new Error('deveria ter lançado');
      } catch (error) {
        expect(error).toBeInstanceOf(AppError);
        expect((error as AppError).statusCode).toBe(401);
        expect((error as AppError).message).toMatch(/expirado/i);
      }
    });
  });

  describe('register', () => {
    it('cria usuário com senha hasheada e retorna JWT', async () => {
      userRepository.findByEmail.mockResolvedValue(null);
      userRepository.create.mockImplementation(async (data) =>
        buildUser({
          name: data.name,
          email: data.email,
          passwordHash: data.passwordHash ?? null,
          provider: data.provider ?? AuthProvider.local,
        }),
      );

      const result = await authService.register('Maria Silva', 'maria@example.com', 'Senha@123');

      expect(userRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Maria Silva',
          email: 'maria@example.com',
          provider: AuthProvider.local,
        }),
      );

      const createArg = userRepository.create.mock.calls[0][0];
      expect(createArg.passwordHash).toBeDefined();
      expect(createArg.passwordHash).not.toBe('Senha@123');
      expect(result.token).toBeDefined();
      expect(result.user.email).toBe('maria@example.com');
    });

    it('retorna 400 quando a senha tem menos de 8 caracteres', async () => {
      await expect(
        authService.register('Maria', 'maria@example.com', 'Ab@1'),
      ).rejects.toMatchObject({
        statusCode: 400,
        message: 'A senha deve ter no mínimo 8 caracteres',
      });

      expect(userRepository.create).not.toHaveBeenCalled();
    });

    it.each([
      ['SENHA@123', 'A senha deve conter pelo menos uma letra minúscula'],
      ['senha@123', 'A senha deve conter pelo menos uma letra maiúscula'],
      ['Senha@abc', 'A senha deve conter pelo menos um número'],
      ['Senha1234', 'A senha deve conter pelo menos um caractere especial'],
      ['Senha @123', 'A senha não pode conter espaços'],
    ])('retorna 400 para senha fraca "%s"', async (password, message) => {
      await expect(
        authService.register('Maria', 'maria@example.com', password),
      ).rejects.toMatchObject({ statusCode: 400, message });

      expect(userRepository.create).not.toHaveBeenCalled();
    });

    it('retorna 409 quando o e-mail já está cadastrado', async () => {
      userRepository.findByEmail.mockResolvedValue(buildUser());

      await expect(
        authService.register('Outra', 'maria@example.com', 'Senha@123'),
      ).rejects.toMatchObject({
        statusCode: 409,
        message: 'E-mail já cadastrado',
      });
    });
  });

  describe('login', () => {
    it('autentica com credenciais válidas e retorna JWT', async () => {
      const passwordHash = await authService.hashPassword('senha123');
      userRepository.findByEmail.mockResolvedValue(buildUser({ passwordHash }));

      const result = await authService.login('maria@example.com', 'senha123');

      expect(result.token).toBeDefined();
      expect(result.user.id).toBe('user-1');
    });

    it('cria a sessão com o hash do refresh token (nunca o token puro) e expiração futura', async () => {
      const passwordHash = await authService.hashPassword('senha123');
      userRepository.findByEmail.mockResolvedValue(buildUser({ passwordHash }));

      const result = await authService.login('maria@example.com', 'senha123');

      expect(result.refreshToken).toMatch(/^[0-9a-f]{64}$/);
      const [userId, refreshTokenHash, expiresAt] = sessionRepository.create.mock.calls[0];
      expect(userId).toBe('user-1');
      expect(refreshTokenHash).toHaveLength(64);
      expect(refreshTokenHash).not.toBe(result.refreshToken);
      expect(expiresAt.getTime()).toBeGreaterThan(Date.now() + 59 * 24 * 60 * 60 * 1000);
    });

    it('remove as sessões expiradas do usuário antes de criar a nova', async () => {
      const passwordHash = await authService.hashPassword('senha123');
      userRepository.findByEmail.mockResolvedValue(buildUser({ passwordHash }));

      await authService.login('maria@example.com', 'senha123');

      expect(sessionRepository.deleteExpiredByUserId).toHaveBeenCalledWith('user-1');
      expect(sessionRepository.deleteExpiredByUserId.mock.invocationCallOrder[0]).toBeLessThan(
        sessionRepository.create.mock.invocationCallOrder[0],
      );
    });

    it('não limpa sessões quando as credenciais são inválidas', async () => {
      userRepository.findByEmail.mockResolvedValue(null);

      await expect(authService.login('naoexiste@example.com', 'senha123')).rejects.toMatchObject({
        statusCode: 401,
      });
      expect(sessionRepository.deleteExpiredByUserId).not.toHaveBeenCalled();
    });

    it('retorna 401 genérico para e-mail inexistente', async () => {
      userRepository.findByEmail.mockResolvedValue(null);

      await expect(authService.login('naoexiste@example.com', 'senha123')).rejects.toMatchObject({
        statusCode: 401,
        message: 'Credenciais inválidas',
      });
    });

    it('retorna 401 genérico para senha incorreta', async () => {
      const passwordHash = await authService.hashPassword('senha123');
      userRepository.findByEmail.mockResolvedValue(buildUser({ passwordHash }));

      await expect(authService.login('maria@example.com', 'errada')).rejects.toMatchObject({
        statusCode: 401,
        message: 'Credenciais inválidas',
      });
    });
  });

  describe('googleLogin', () => {
    it('cria usuário google quando ainda não existe e retorna JWT', async () => {
      mockGoogleVerify(
        authService,
        jest.fn().mockResolvedValue({
          getPayload: () => ({
            email: 'google@example.com',
            email_verified: true,
            name: 'Google User',
          }),
        }),
      );

      userRepository.findByEmail.mockResolvedValue(null);
      userRepository.create.mockResolvedValue(
        buildUser({
          id: 'google-user',
          name: 'Google User',
          email: 'google@example.com',
          passwordHash: null,
          provider: AuthProvider.google,
        }),
      );

      const result = await authService.googleLogin('valid-google-token');

      expect(userRepository.create).toHaveBeenCalledWith({
        name: 'Google User',
        email: 'google@example.com',
        passwordHash: null,
        provider: AuthProvider.google,
      });
      expect(result.user.provider).toBe(AuthProvider.google);
      expect(result.token).toBeDefined();
    });

    it('recupera usuário existente sem criar duplicata', async () => {
      mockGoogleVerify(
        authService,
        jest.fn().mockResolvedValue({
          getPayload: () => ({
            email: 'google@example.com',
            email_verified: true,
            name: 'Google User',
          }),
        }),
      );

      userRepository.findByEmail.mockResolvedValue(
        buildUser({
          email: 'google@example.com',
          provider: AuthProvider.google,
          passwordHash: null,
        }),
      );

      const result = await authService.googleLogin('valid-google-token');

      expect(userRepository.create).not.toHaveBeenCalled();
      expect(result.user.email).toBe('google@example.com');
    });

    it('retorna 401 para token do Google inválido', async () => {
      mockGoogleVerify(authService, jest.fn().mockRejectedValue(new Error('invalid')));

      await expect(authService.googleLogin('bad-token')).rejects.toMatchObject({
        statusCode: 401,
        message: 'Token do Google inválido',
      });
    });
  });

  describe('appleLogin', () => {
    const rawNonce = 'nonce-original';
    const hashedNonce = crypto.createHash('sha256').update(rawNonce).digest('hex');

    function mockAppleIdentity(overrides: Record<string, unknown> = {}): void {
      appleVerifier.verify.mockResolvedValue({
        sub: 'apple-sub-1',
        email: 'Maria@Privaterelay.AppleId.com',
        emailVerified: true,
        nonce: hashedNonce,
        ...overrides,
      });
    }

    function appleLogin(input: Partial<AppleLoginInput> = {}) {
      return authService.appleLogin({ identityToken: 'apple-token', nonce: rawNonce, ...input });
    }

    it('valida o token com o bundle ID configurado', async () => {
      mockAppleIdentity();
      userRepository.findByAppleId.mockResolvedValue(buildUser({ appleId: 'apple-sub-1' }));

      await appleLogin();

      expect(appleVerifier.verify).toHaveBeenCalledWith('apple-token', 'com.example.app');
    });

    it('entra com o usuário já vinculado ao sub da Apple, mesmo sem e-mail no token', async () => {
      mockAppleIdentity({ email: null });
      userRepository.findByAppleId.mockResolvedValue(
        buildUser({ id: 'apple-user', provider: AuthProvider.apple, appleId: 'apple-sub-1' }),
      );

      const result = await appleLogin();

      expect(userRepository.findByAppleId).toHaveBeenCalledWith('apple-sub-1');
      expect(userRepository.create).not.toHaveBeenCalled();
      expect(result.user.id).toBe('apple-user');
    });

    it('cria usuário apple com o nome enviado no primeiro login e aceita e-mail relay', async () => {
      mockAppleIdentity();
      userRepository.findByAppleId.mockResolvedValue(null);
      userRepository.findByEmail.mockResolvedValue(null);
      userRepository.create.mockImplementation(async (data) =>
        buildUser({ ...data, id: 'new-apple-user', appleId: data.appleId ?? null }),
      );

      const result = await appleLogin({ fullName: '  Maria Silva ' });

      expect(userRepository.create).toHaveBeenCalledWith({
        name: 'Maria Silva',
        email: 'maria@privaterelay.appleid.com',
        passwordHash: null,
        provider: AuthProvider.apple,
        appleId: 'apple-sub-1',
      });
      expect(result.user.provider).toBe(AuthProvider.apple);
      expect(result.token).toBeDefined();
    });

    it('usa nome genérico quando não há nome e o e-mail é relay', async () => {
      mockAppleIdentity();
      userRepository.findByAppleId.mockResolvedValue(null);
      userRepository.findByEmail.mockResolvedValue(null);
      userRepository.create.mockImplementation(async (data) => buildUser({ ...data }));

      await appleLogin({ fullName: null });

      expect(userRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Usuário Apple' }),
      );
    });

    it('usa o prefixo do e-mail como nome quando o e-mail é o real', async () => {
      mockAppleIdentity({ email: 'joana@icloud.com' });
      userRepository.findByAppleId.mockResolvedValue(null);
      userRepository.findByEmail.mockResolvedValue(null);
      userRepository.create.mockImplementation(async (data) => buildUser({ ...data }));

      await appleLogin();

      expect(userRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'joana' }),
      );
    });

    it('vincula a Apple a uma conta existente com o mesmo e-mail', async () => {
      mockAppleIdentity({ email: 'maria@example.com' });
      userRepository.findByAppleId.mockResolvedValue(null);
      userRepository.findByEmail.mockResolvedValue(buildUser({ id: 'local-user' }));
      userRepository.linkAppleId.mockResolvedValue(
        buildUser({ id: 'local-user', appleId: 'apple-sub-1' }),
      );

      const result = await appleLogin();

      expect(userRepository.linkAppleId).toHaveBeenCalledWith('local-user', 'apple-sub-1');
      expect(userRepository.create).not.toHaveBeenCalled();
      expect(result.user.id).toBe('local-user');
    });

    it('retorna 409 se o e-mail já está vinculado a outra conta Apple', async () => {
      mockAppleIdentity({ email: 'maria@example.com' });
      userRepository.findByAppleId.mockResolvedValue(null);
      userRepository.findByEmail.mockResolvedValue(buildUser({ appleId: 'outro-sub' }));

      await expect(appleLogin()).rejects.toMatchObject({
        statusCode: 409,
      });
      expect(userRepository.linkAppleId).not.toHaveBeenCalled();
    });

    it('retorna 401 quando o nonce não confere', async () => {
      mockAppleIdentity();

      await expect(appleLogin({ nonce: 'outro-nonce' })).rejects.toMatchObject({
        statusCode: 401,
        message: 'Token da Apple inválido',
      });
      expect(userRepository.findByAppleId).not.toHaveBeenCalled();
    });

    it('retorna 401 para token inválido', async () => {
      appleVerifier.verify.mockRejectedValue(new Error('invalid signature'));

      await expect(appleLogin({ identityToken: 'bad-token' })).rejects.toMatchObject({
        statusCode: 401,
        message: 'Token da Apple inválido',
      });
    });

    it('retorna 503 quando as chaves da Apple estão indisponíveis', async () => {
      appleVerifier.verify.mockRejectedValue(new AppleKeysUnavailableError('offline'));

      await expect(appleLogin()).rejects.toMatchObject({
        statusCode: 503,
      });
    });

    it('retorna 401 para conta nova sem e-mail verificado', async () => {
      mockAppleIdentity({ emailVerified: false });
      userRepository.findByAppleId.mockResolvedValue(null);

      await expect(appleLogin()).rejects.toMatchObject({
        statusCode: 401,
        message: 'Não foi possível obter o e-mail da conta Apple',
      });
      expect(userRepository.create).not.toHaveBeenCalled();
    });

    it('retorna 400 sem token ou sem nonce', async () => {
      await expect(appleLogin({ identityToken: '' })).rejects.toMatchObject({
        statusCode: 400,
      });
      await expect(appleLogin({ nonce: ' ' })).rejects.toMatchObject({
        statusCode: 400,
      });
      expect(appleVerifier.verify).not.toHaveBeenCalled();
    });

    describe('refresh token da Apple (revogação na exclusão de conta)', () => {
      beforeEach(() => {
        mockAppleIdentity();
        userRepository.findByAppleId.mockResolvedValue(
          buildUser({ id: 'apple-user', appleId: 'apple-sub-1' }),
        );
      });

      it('troca o authorizationCode e salva o refresh token', async () => {
        await appleLogin({ authorizationCode: 'auth-code' });

        expect(appleClient.exchangeAuthorizationCode).toHaveBeenCalledWith('auth-code');
        expect(userRepository.setAppleRefreshToken).toHaveBeenCalledWith(
          'apple-user',
          'apple-refresh-token',
        );
      });

      it('salva o refresh token também na conta recém-criada', async () => {
        userRepository.findByAppleId.mockResolvedValue(null);
        userRepository.findByEmail.mockResolvedValue(null);
        userRepository.create.mockResolvedValue(buildUser({ id: 'new-apple-user' }));

        await appleLogin({ authorizationCode: 'auth-code' });

        expect(userRepository.setAppleRefreshToken).toHaveBeenCalledWith(
          'new-apple-user',
          'apple-refresh-token',
        );
      });

      it('não chama a Apple sem authorizationCode', async () => {
        await appleLogin();

        expect(appleClient.exchangeAuthorizationCode).not.toHaveBeenCalled();
        expect(userRepository.setAppleRefreshToken).not.toHaveBeenCalled();
      });

      it('não chama a Apple quando a chave .p8 não está configurada', async () => {
        appleClient.isConfigured.mockReturnValue(false);

        const result = await appleLogin({ authorizationCode: 'auth-code' });

        expect(appleClient.exchangeAuthorizationCode).not.toHaveBeenCalled();
        expect(result.token).toBeDefined();
      });

      it('mantém o login quando a troca do código falha', async () => {
        appleClient.exchangeAuthorizationCode.mockRejectedValue(new Error('invalid_grant'));

        const result = await appleLogin({ authorizationCode: 'auth-code' });

        expect(userRepository.setAppleRefreshToken).not.toHaveBeenCalled();
        expect(result.user.id).toBe('apple-user');
      });

      it('não troca o código quando o token é rejeitado', async () => {
        await expect(
          appleLogin({ nonce: 'outro-nonce', authorizationCode: 'auth-code' }),
        ).rejects.toMatchObject({ statusCode: 401 });

        expect(appleClient.exchangeAuthorizationCode).not.toHaveBeenCalled();
      });
    });
  });

  describe('refresh', () => {
    const validSession = () => ({
      id: 'session-1',
      userId: 'user-1',
      expiresAt: new Date(Date.now() + 60_000),
    });

    it('rotaciona o refresh token, renova a expiração e retorna novo par de tokens', async () => {
      sessionRepository.findByRefreshTokenHash.mockResolvedValue(validSession());
      userRepository.findById.mockResolvedValue(buildUser());
      sessionRepository.rotateRefreshToken.mockResolvedValue(true);

      const result = await authService.refresh('refresh-atual');

      const [lookupHash] = sessionRepository.findByRefreshTokenHash.mock.calls[0];
      const [sessionId, currentHash, nextHash, expiresAt] =
        sessionRepository.rotateRefreshToken.mock.calls[0];
      expect(sessionId).toBe('session-1');
      expect(currentHash).toBe(lookupHash);
      expect(nextHash).not.toBe(currentHash);
      expect(expiresAt.getTime()).toBeGreaterThan(Date.now() + 59 * 24 * 60 * 60 * 1000);

      expect(result.refreshToken).not.toBe('refresh-atual');
      expect(authService.verifyToken(result.token)).toMatchObject({
        sub: 'user-1',
        sid: 'session-1',
      });
      expect(result.user.id).toBe('user-1');
    });

    it('retorna 400 sem refresh token', async () => {
      await expect(authService.refresh('')).rejects.toMatchObject({ statusCode: 400 });
    });

    it('retorna 401 quando nenhuma sessão corresponde ao refresh token', async () => {
      sessionRepository.findByRefreshTokenHash.mockResolvedValue(null);

      await expect(authService.refresh('desconhecido')).rejects.toMatchObject({
        statusCode: 401,
      });
    });

    it('retorna 401 e remove a sessão quando ela já expirou', async () => {
      sessionRepository.findByRefreshTokenHash.mockResolvedValue({
        ...validSession(),
        expiresAt: new Date(Date.now() - 1000),
      });

      await expect(authService.refresh('refresh-atual')).rejects.toMatchObject({
        statusCode: 401,
      });
      expect(sessionRepository.deleteById).toHaveBeenCalledWith('session-1');
      expect(sessionRepository.rotateRefreshToken).not.toHaveBeenCalled();
    });

    it('retorna 401 para sessão antiga sem expiração (criada antes do refresh token)', async () => {
      sessionRepository.findByRefreshTokenHash.mockResolvedValue({
        ...validSession(),
        expiresAt: null,
      });

      await expect(authService.refresh('refresh-atual')).rejects.toMatchObject({
        statusCode: 401,
      });
    });

    it('retorna 401 quando outra requisição já rotacionou o mesmo refresh token', async () => {
      sessionRepository.findByRefreshTokenHash.mockResolvedValue(validSession());
      userRepository.findById.mockResolvedValue(buildUser());
      sessionRepository.rotateRefreshToken.mockResolvedValue(false);

      await expect(authService.refresh('refresh-atual')).rejects.toMatchObject({
        statusCode: 401,
      });
    });

    it('retorna 401 quando o usuário da sessão não existe mais', async () => {
      sessionRepository.findByRefreshTokenHash.mockResolvedValue(validSession());
      userRepository.findById.mockResolvedValue(null);

      await expect(authService.refresh('refresh-atual')).rejects.toMatchObject({
        statusCode: 401,
      });
    });
  });

  describe('logout', () => {
    it('destrói a sessão correspondente ao sid do token', async () => {
      await authService.logout('session-1');

      expect(sessionRepository.deleteById).toHaveBeenCalledWith('session-1');
    });
  });

  describe('requestPasswordReset', () => {
    it('gera e salva token hasheado com expiração e dispara o e-mail', async () => {
      userRepository.findByEmail.mockResolvedValue(buildUser({ passwordHash: 'hashed' }));

      await authService.requestPasswordReset('maria@example.com');

      expect(userRepository.setResetToken).toHaveBeenCalledTimes(1);
      const [userId, resetTokenHash, expiresAt] = userRepository.setResetToken.mock.calls[0];
      expect(userId).toBe('user-1');
      expect(resetTokenHash).toEqual(expect.any(String));
      expect(resetTokenHash).toHaveLength(64);
      expect(expiresAt).toBeInstanceOf(Date);
      expect(expiresAt.getTime()).toBeGreaterThan(Date.now());

      expect(mailService.sendPasswordResetEmail).toHaveBeenCalledTimes(1);
      const emailArg = mailService.sendPasswordResetEmail.mock.calls[0][0];
      expect(emailArg.to).toBe('maria@example.com');
      expect(emailArg.resetLink).toContain(config.resetPasswordUrl);
    });

    it('retorna silenciosamente sem lançar erro quando o e-mail não existe', async () => {
      userRepository.findByEmail.mockResolvedValue(null);

      await expect(
        authService.requestPasswordReset('naoexiste@example.com'),
      ).resolves.toBeUndefined();

      expect(userRepository.setResetToken).not.toHaveBeenCalled();
      expect(mailService.sendPasswordResetEmail).not.toHaveBeenCalled();
    });

    it('retorna silenciosamente sem lançar erro quando o usuário não tem passwordHash', async () => {
      userRepository.findByEmail.mockResolvedValue(buildUser({ passwordHash: null }));

      await expect(authService.requestPasswordReset('maria@example.com')).resolves.toBeUndefined();

      expect(userRepository.setResetToken).not.toHaveBeenCalled();
      expect(mailService.sendPasswordResetEmail).not.toHaveBeenCalled();
    });
  });

  describe('resetPassword', () => {
    it('atualiza a senha com token válido e encerra todas as sessões do usuário', async () => {
      userRepository.findByResetTokenHash.mockResolvedValue(buildUser());

      await authService.resetPassword('token-valido', 'NovaSenha@123');

      expect(userRepository.resetPassword).toHaveBeenCalledWith('user-1', expect.any(String));
      const newPasswordHash = userRepository.resetPassword.mock.calls[0][1];
      expect(newPasswordHash).not.toBe('NovaSenha@123');
      expect(sessionRepository.deleteAllByUserId).toHaveBeenCalledWith('user-1');
    });

    it('retorna 400 quando o token é inválido ou expirado', async () => {
      userRepository.findByResetTokenHash.mockResolvedValue(null);

      await expect(
        authService.resetPassword('token-invalido', 'NovaSenha@123'),
      ).rejects.toMatchObject({
        statusCode: 400,
        message: 'Token inválido ou expirado',
      });

      expect(userRepository.resetPassword).not.toHaveBeenCalled();
      expect(sessionRepository.deleteAllByUserId).not.toHaveBeenCalled();
    });

    it('retorna 400 quando a nova senha não atende aos critérios de segurança', async () => {
      await expect(authService.resetPassword('token-valido', 'senhafraca')).rejects.toMatchObject({
        statusCode: 400,
        message: 'A senha deve conter pelo menos uma letra maiúscula',
      });

      expect(userRepository.findByResetTokenHash).not.toHaveBeenCalled();
      expect(userRepository.resetPassword).not.toHaveBeenCalled();
    });
  });
});
