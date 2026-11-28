// appleAuthClient.test.ts — troca e revogação do refresh token do Sign in with Apple

import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import {
  AppleAuthClient,
  createAppleAuthClient,
  decodeApplePrivateKey,
} from '../src/services/auth/appleAuthClient';

// Mesmo formato do .p8 da Apple: chave EC P-256 em PKCS#8.
const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString().trim();

const config = {
  clientId: 'com.example.app',
  teamId: 'TEAM123456',
  keyId: 'KEY1234567',
  privateKey: Buffer.from(pem).toString('base64'),
};

function okResponse(body: string): Response {
  return { ok: true, status: 200, text: async () => body } as Response;
}

function sentParams(fetchFn: jest.Mock): URLSearchParams {
  return new URLSearchParams(fetchFn.mock.calls[0][1].body as string);
}

describe('decodeApplePrivateKey', () => {
  it('aceita a chave em base64 (uma linha)', () => {
    expect(decodeApplePrivateKey(Buffer.from(pem).toString('base64'))).toBe(pem);
  });

  it('aceita PEM com \\n escapados', () => {
    expect(decodeApplePrivateKey(pem.replace(/\n/g, '\\n'))).toBe(pem);
  });

  it('devolve vazio quando não configurada', () => {
    expect(decodeApplePrivateKey('  ')).toBe('');
  });
});

describe('AppleAuthClient', () => {
  it('só fica configurado com bundle ID, team, key ID e chave', () => {
    expect(new AppleAuthClient(config).isConfigured()).toBe(true);
    expect(new AppleAuthClient({ ...config, keyId: '' }).isConfigured()).toBe(false);
    expect(new AppleAuthClient({ ...config, teamId: '' }).isConfigured()).toBe(false);
    expect(new AppleAuthClient({ ...config, privateKey: '' }).isConfigured()).toBe(false);
  });

  it('troca o authorizationCode pelo refresh token com client_secret ES256 válido', async () => {
    const fetchFn = jest
      .fn()
      .mockResolvedValue(okResponse(JSON.stringify({ refresh_token: 'apple-refresh' })));
    const client = new AppleAuthClient(config, fetchFn);

    await expect(client.exchangeAuthorizationCode('auth-code')).resolves.toBe('apple-refresh');

    expect(fetchFn).toHaveBeenCalledWith(
      'https://appleid.apple.com/auth/token',
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      }),
    );
    const params = sentParams(fetchFn);
    expect(params.get('client_id')).toBe('com.example.app');
    expect(params.get('grant_type')).toBe('authorization_code');
    expect(params.get('code')).toBe('auth-code');

    const secret = params.get('client_secret') as string;
    const decoded = jwt.verify(secret, publicKey, {
      algorithms: ['ES256'],
      complete: true,
    }) as jwt.Jwt;
    expect(decoded.header.kid).toBe('KEY1234567');
    expect(decoded.payload).toMatchObject({
      iss: 'TEAM123456',
      sub: 'com.example.app',
      aud: 'https://appleid.apple.com',
    });
  });

  it('revoga o refresh token', async () => {
    const fetchFn = jest.fn().mockResolvedValue(okResponse(''));
    const client = new AppleAuthClient(config, fetchFn);

    await client.revokeRefreshToken('apple-refresh');

    expect(fetchFn.mock.calls[0][0]).toBe('https://appleid.apple.com/auth/revoke');
    const params = sentParams(fetchFn);
    expect(params.get('token')).toBe('apple-refresh');
    expect(params.get('token_type_hint')).toBe('refresh_token');
    expect(params.get('client_secret')).toBeTruthy();
  });

  it('falha quando a Apple responde com erro', async () => {
    const fetchFn = jest.fn().mockResolvedValue({
      ok: false,
      status: 400,
      text: async () => '{"error":"invalid_grant"}',
    });
    const client = new AppleAuthClient(config, fetchFn);

    await expect(client.exchangeAuthorizationCode('code-usado')).rejects.toThrow(
      'Apple respondeu 400: {"error":"invalid_grant"}',
    );
  });

  it('falha quando a Apple não devolve refresh_token', async () => {
    const fetchFn = jest.fn().mockResolvedValue(okResponse('{"access_token":"x"}'));
    const client = new AppleAuthClient(config, fetchFn);

    await expect(client.exchangeAuthorizationCode('auth-code')).rejects.toThrow(
      'A Apple não retornou refresh_token',
    );
  });

  it('não chama a Apple sem a chave configurada', async () => {
    const fetchFn = jest.fn();
    const client = new AppleAuthClient({ ...config, privateKey: '' }, fetchFn);

    await expect(client.revokeRefreshToken('apple-refresh')).rejects.toThrow(
      'Chave do Sign in with Apple não configurada',
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('usa o fetch global por padrão', async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockResolvedValue(okResponse('')) as unknown as typeof fetch;
    try {
      await new AppleAuthClient(config).revokeRefreshToken('apple-refresh');
      expect(global.fetch).toHaveBeenCalledTimes(1);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('createAppleAuthClient lê o env (sem chave nos testes)', () => {
    expect(createAppleAuthClient().isConfigured()).toBe(false);
  });
});
