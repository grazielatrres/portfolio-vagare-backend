import crypto, { JsonWebKey, KeyObject } from 'crypto';
import jwt from 'jsonwebtoken';

export const APPLE_ISSUER = 'https://appleid.apple.com';
const APPLE_KEYS_URL = 'https://appleid.apple.com/auth/keys';
// A Apple troca as chaves raramente; 1h de cache evita uma busca por login.
const KEYS_TTL_MS = 60 * 60 * 1000;
// Um `kid` desconhecido força nova busca, mas no máximo uma por minuto, para que
// tokens forjados com `kid` aleatório não virem uma enxurrada de requisições à Apple.
const MIN_REFETCH_INTERVAL_MS = 60 * 1000;

export interface AppleJwk extends JsonWebKey {
  kid: string;
}

export interface AppleIdentity {
  /** Identificador estável do usuário na Apple (por app/time). */
  sub: string;
  email: string | null;
  emailVerified: boolean;
  nonce: string | null;
}

/** As chaves públicas da Apple não puderam ser obtidas (rede/indisponibilidade). */
export class AppleKeysUnavailableError extends Error {}

interface AppleTokenPayload extends jwt.JwtPayload {
  email?: string;
  email_verified?: boolean | string;
  nonce?: string;
}

export type AppleKeysFetcher = () => Promise<AppleJwk[]>;

async function fetchAppleKeys(): Promise<AppleJwk[]> {
  let response: Response;
  try {
    response = await fetch(APPLE_KEYS_URL);
  } catch (error) {
    throw new AppleKeysUnavailableError(`Falha ao buscar chaves da Apple: ${String(error)}`);
  }
  if (!response.ok) {
    throw new AppleKeysUnavailableError(`Chaves da Apple responderam ${response.status}`);
  }
  const body = (await response.json()) as { keys?: AppleJwk[] };
  return body.keys ?? [];
}

/**
 * Valida o identityToken do Sign in with Apple: assinatura RS256 com as chaves
 * públicas da Apple, emissor, audiência (bundle ID do app) e expiração.
 */
export class AppleIdentityTokenVerifier {
  private keys = new Map<string, KeyObject>();
  private fetchedAt = 0;

  constructor(
    private readonly fetchKeys: AppleKeysFetcher = fetchAppleKeys,
    private readonly now: () => number = Date.now,
  ) {}

  async verify(identityToken: string, audience: string): Promise<AppleIdentity> {
    const decoded = jwt.decode(identityToken, { complete: true });
    const kid = decoded?.header.kid;
    if (!kid) {
      throw new Error('Token da Apple sem kid');
    }

    const key = await this.getKey(kid);
    const payload = jwt.verify(identityToken, key, {
      algorithms: ['RS256'],
      issuer: APPLE_ISSUER,
      audience,
    }) as AppleTokenPayload;

    if (!payload.sub) {
      throw new Error('Token da Apple sem sub');
    }

    return {
      sub: payload.sub,
      email: payload.email ?? null,
      // A Apple manda o booleano ora como true, ora como "true".
      emailVerified: payload.email_verified === true || payload.email_verified === 'true',
      nonce: payload.nonce ?? null,
    };
  }

  private async getKey(kid: string): Promise<KeyObject> {
    const elapsed = this.now() - this.fetchedAt;
    const isStale = elapsed > KEYS_TTL_MS;
    const canRefetchUnknown = !this.keys.has(kid) && elapsed > MIN_REFETCH_INTERVAL_MS;

    if (isStale || canRefetchUnknown) {
      await this.loadKeys();
    }

    const key = this.keys.get(kid);
    if (!key) {
      throw new Error('Chave da Apple desconhecida');
    }
    return key;
  }

  private async loadKeys(): Promise<void> {
    const jwks = await this.fetchKeys();
    this.keys = new Map(
      jwks.map((jwk) => [jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' })]),
    );
    this.fetchedAt = this.now();
  }
}
