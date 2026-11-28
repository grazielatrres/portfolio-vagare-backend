import jwt from 'jsonwebtoken';
import { env } from '../../config/env';
import { APPLE_ISSUER } from './appleIdentityToken';

const APPLE_TOKEN_URL = 'https://appleid.apple.com/auth/token';
const APPLE_REVOKE_URL = 'https://appleid.apple.com/auth/revoke';
// A Apple aceita até 6 meses; um client_secret curto por chamada é suficiente.
const CLIENT_SECRET_TTL = '5m';

export interface AppleAuthClientConfig {
  /** Bundle ID do app iOS. */
  clientId: string;
  teamId: string;
  keyId: string;
  /** Conteúdo do .p8, em base64 (uma linha) ou PEM com "\n" literais. */
  privateKey: string;
}

type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

/**
 * O `.env` do servidor (env_file do docker compose) não aceita valores com
 * várias linhas, então a chave chega em base64 ou como PEM com "\n" escapados.
 */
export function decodeApplePrivateKey(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return '';
  }
  if (trimmed.includes('BEGIN PRIVATE KEY')) {
    return trimmed.replace(/\\n/g, '\n');
  }
  return Buffer.from(trimmed, 'base64').toString('utf8').trim();
}

/**
 * Chamadas à API REST do Sign in with Apple que exigem a chave .p8: trocar o
 * authorizationCode pelo refresh token e revogá-lo quando a conta é excluída
 * (exigência da Apple para apps que oferecem login com Apple).
 */
export class AppleAuthClient {
  private readonly privateKey: string;

  constructor(
    private readonly config: AppleAuthClientConfig,
    private readonly fetchFn: FetchFn = (input, init) => fetch(input, init),
  ) {
    this.privateKey = decodeApplePrivateKey(config.privateKey);
  }

  isConfigured(): boolean {
    return Boolean(
      this.config.clientId && this.config.teamId && this.config.keyId && this.privateKey,
    );
  }

  /** Troca o authorizationCode (uso único, vale 5 min) pelo refresh token. */
  async exchangeAuthorizationCode(code: string): Promise<string> {
    const body = (await this.post(APPLE_TOKEN_URL, {
      grant_type: 'authorization_code',
      code,
    })) as { refresh_token?: string };

    if (!body.refresh_token) {
      throw new Error('A Apple não retornou refresh_token');
    }
    return body.refresh_token;
  }

  async revokeRefreshToken(refreshToken: string): Promise<void> {
    await this.post(APPLE_REVOKE_URL, {
      token: refreshToken,
      token_type_hint: 'refresh_token',
    });
  }

  private buildClientSecret(): string {
    return jwt.sign({}, this.privateKey, {
      algorithm: 'ES256',
      keyid: this.config.keyId,
      issuer: this.config.teamId,
      subject: this.config.clientId,
      audience: APPLE_ISSUER,
      expiresIn: CLIENT_SECRET_TTL,
    });
  }

  private async post(url: string, params: Record<string, string>): Promise<unknown> {
    if (!this.isConfigured()) {
      throw new Error('Chave do Sign in with Apple não configurada');
    }

    const response = await this.fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.config.clientId,
        client_secret: this.buildClientSecret(),
        ...params,
      }).toString(),
    });

    const text = await response.text();
    if (!response.ok) {
      // O corpo de erro da Apple é só { "error": "invalid_grant" } etc., sem dados do usuário.
      throw new Error(`Apple respondeu ${response.status}: ${text.slice(0, 200)}`);
    }
    // O /auth/revoke responde 200 com corpo vazio.
    return text ? JSON.parse(text) : {};
  }
}

export function createAppleAuthClient(): AppleAuthClient {
  return new AppleAuthClient({
    clientId: env.appleBundleId,
    teamId: env.appleTeamId,
    keyId: env.appleKeyId,
    privateKey: env.applePrivateKey,
  });
}
