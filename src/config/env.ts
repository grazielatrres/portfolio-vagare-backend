import dotenv from 'dotenv';

dotenv.config();

export const env = {
  nodeEnv: process.env.NODE_ENV ?? 'development',
  port: Number(process.env.PORT ?? 3000),
  jwtSecret: process.env.JWT_SECRET ?? '',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN ?? '1h',
  // `||` (e não `??`) para que REFRESH_TOKEN_TTL_DAYS= vazio também caia no padrão,
  // em vez de virar Number('') === 0 e criar sessões já expiradas.
  refreshTokenTtlDays: Number(process.env.REFRESH_TOKEN_TTL_DAYS || 60),
  googleClientId: process.env.GOOGLE_CLIENT_ID ?? '',
  // Audiência do identityToken do Sign in with Apple = bundle ID do app iOS.
  appleBundleId: process.env.APPLE_BUNDLE_ID || 'com.grazielatrres.vagare-app',
  // Chave .p8 do Sign in with Apple: assina o client_secret usado para obter e
  // revogar o refresh token. Sem as três, o login funciona, mas sem revogação.
  appleTeamId: process.env.APPLE_TEAM_ID ?? '',
  appleKeyId: process.env.APPLE_KEY_ID ?? '',
  applePrivateKey: process.env.APPLE_PRIVATE_KEY ?? '',
  gmailUser: process.env.GMAIL_USER ?? '',
  gmailAppPassword: process.env.GMAIL_APP_PASSWORD ?? '',
  mailFromName: process.env.MAIL_FROM_NAME ?? 'Vagare',
  resetPasswordUrl: process.env.RESET_PASSWORD_URL ?? 'vagareapp://reset-password',
  openWeatherApiKey: process.env.OPENWEATHER_API_KEY ?? '',
  // Observabilidade (Sentry). Sem SENTRY_DSN o envio fica desligado.
  sentryDsn: process.env.SENTRY_DSN ?? '',
  sentryTracesSampleRate: Number(process.env.SENTRY_TRACES_SAMPLE_RATE || 0.1),
  // SHA do commit publicado (o deploy define IMAGE_TAG -> SENTRY_RELEASE).
  release: process.env.SENTRY_RELEASE || undefined,
};

export function assertServerEnv(): void {
  const required = ['DATABASE_URL', 'JWT_SECRET'] as const;
  const missing = required.filter((key) => !process.env[key]);

  if (missing.length > 0) {
    throw new Error(`Variáveis de ambiente obrigatórias ausentes: ${missing.join(', ')}`);
  }

  const refreshTokenTtl = process.env.REFRESH_TOKEN_TTL_DAYS;
  if (refreshTokenTtl) {
    const days = Number(refreshTokenTtl);
    if (!Number.isInteger(days) || days <= 0) {
      throw new Error(
        `REFRESH_TOKEN_TTL_DAYS inválido: "${refreshTokenTtl}". Use um número inteiro de dias maior que zero.`,
      );
    }
  }
}
