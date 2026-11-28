// appleIdentityToken.test.ts — validação do identityToken do Sign in with Apple

import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import {
  APPLE_ISSUER,
  AppleIdentityTokenVerifier,
  AppleJwk,
  AppleKeysUnavailableError,
} from '../src/services/auth/appleIdentityToken';

const AUDIENCE = 'com.example.app';
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk: AppleJwk = { ...publicKey.export({ format: 'jwk' }), kid: 'key-1', alg: 'RS256' };

function signToken(payload: Record<string, unknown> = {}, options: jwt.SignOptions = {}): string {
  return jwt.sign(
    { email: 'maria@icloud.com', email_verified: 'true', nonce: 'n', ...payload },
    privateKey,
    {
      algorithm: 'RS256',
      keyid: 'key-1',
      issuer: APPLE_ISSUER,
      audience: AUDIENCE,
      subject: 'apple-sub-1',
      expiresIn: '5m',
      ...options,
    },
  );
}

describe('AppleIdentityTokenVerifier', () => {
  it('aceita token válido e normaliza os campos', async () => {
    const verifier = new AppleIdentityTokenVerifier(jest.fn().mockResolvedValue([jwk]));

    await expect(verifier.verify(signToken(), AUDIENCE)).resolves.toEqual({
      sub: 'apple-sub-1',
      email: 'maria@icloud.com',
      emailVerified: true,
      nonce: 'n',
    });
  });

  it('trata e-mail e nonce ausentes', async () => {
    const verifier = new AppleIdentityTokenVerifier(jest.fn().mockResolvedValue([jwk]));
    const token = signToken({ email: undefined, email_verified: undefined, nonce: undefined });

    await expect(verifier.verify(token, AUDIENCE)).resolves.toMatchObject({
      email: null,
      emailVerified: false,
      nonce: null,
    });
  });

  it('rejeita audiência de outro app', async () => {
    const verifier = new AppleIdentityTokenVerifier(jest.fn().mockResolvedValue([jwk]));

    await expect(
      verifier.verify(signToken({}, { audience: 'outro.app' }), AUDIENCE),
    ).rejects.toThrow();
  });

  it('rejeita emissor diferente da Apple', async () => {
    const verifier = new AppleIdentityTokenVerifier(jest.fn().mockResolvedValue([jwk]));

    await expect(
      verifier.verify(signToken({}, { issuer: 'https://evil.example' }), AUDIENCE),
    ).rejects.toThrow();
  });

  it('rejeita token expirado', async () => {
    const verifier = new AppleIdentityTokenVerifier(jest.fn().mockResolvedValue([jwk]));
    const expired = signToken({}, { expiresIn: -60 });

    await expect(verifier.verify(expired, AUDIENCE)).rejects.toThrow(jwt.TokenExpiredError);
  });

  it('rejeita token assinado por outra chave com o mesmo kid', async () => {
    const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const forged = jwt.sign({ sub: 'x' }, other.privateKey, {
      algorithm: 'RS256',
      keyid: 'key-1',
      issuer: APPLE_ISSUER,
      audience: AUDIENCE,
    });
    const verifier = new AppleIdentityTokenVerifier(jest.fn().mockResolvedValue([jwk]));

    await expect(verifier.verify(forged, AUDIENCE)).rejects.toThrow();
  });

  it('rejeita token sem kid ou malformado', async () => {
    const verifier = new AppleIdentityTokenVerifier(jest.fn().mockResolvedValue([jwk]));

    await expect(verifier.verify('nao-e-um-jwt', AUDIENCE)).rejects.toThrow();
  });

  it('reaproveita as chaves em cache entre logins', async () => {
    const fetchKeys = jest.fn().mockResolvedValue([jwk]);
    const verifier = new AppleIdentityTokenVerifier(fetchKeys);

    await verifier.verify(signToken(), AUDIENCE);
    await verifier.verify(signToken(), AUDIENCE);

    expect(fetchKeys).toHaveBeenCalledTimes(1);
  });

  it('busca as chaves de novo para kid desconhecido, no máximo uma vez por minuto', async () => {
    let now = 1_000_000;
    const fetchKeys = jest.fn().mockResolvedValue([jwk]);
    const verifier = new AppleIdentityTokenVerifier(fetchKeys, () => now);
    const unknownKid = signToken({}, { keyid: 'key-2' });

    await verifier.verify(signToken(), AUDIENCE);
    await expect(verifier.verify(unknownKid, AUDIENCE)).rejects.toThrow(
      'Chave da Apple desconhecida',
    );
    expect(fetchKeys).toHaveBeenCalledTimes(1);

    now += 61_000;
    await expect(verifier.verify(unknownKid, AUDIENCE)).rejects.toThrow(
      'Chave da Apple desconhecida',
    );
    expect(fetchKeys).toHaveBeenCalledTimes(2);
  });

  describe('busca padrão das chaves', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
      global.fetch = originalFetch;
    });

    it('lança AppleKeysUnavailableError quando a Apple responde com erro', async () => {
      global.fetch = jest
        .fn()
        .mockResolvedValue({ ok: false, status: 503 }) as unknown as typeof fetch;
      const verifier = new AppleIdentityTokenVerifier();

      await expect(verifier.verify(signToken(), AUDIENCE)).rejects.toBeInstanceOf(
        AppleKeysUnavailableError,
      );
    });

    it('lança AppleKeysUnavailableError quando não há rede', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('ENOTFOUND')) as unknown as typeof fetch;
      const verifier = new AppleIdentityTokenVerifier();

      await expect(verifier.verify(signToken(), AUDIENCE)).rejects.toBeInstanceOf(
        AppleKeysUnavailableError,
      );
    });

    it('usa as chaves retornadas pela Apple', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ keys: [jwk] }),
      }) as unknown as typeof fetch;
      const verifier = new AppleIdentityTokenVerifier();

      await expect(verifier.verify(signToken(), AUDIENCE)).resolves.toMatchObject({
        sub: 'apple-sub-1',
      });
      expect(global.fetch).toHaveBeenCalledWith('https://appleid.apple.com/auth/keys');
    });
  });
});
