import { Router } from 'express';
import { env } from '../config/env';

// Página aberta pelo link do e-mail de "esqueci minha senha". O Gmail remove
// links com esquema próprio (vagareapp://), então o e-mail aponta para cá (https)
// e esta página leva para a tela de reset do app com o mesmo token. A troca da
// senha continua sendo feita pelo app, via POST /auth/reset-password.
// O token é hex de 32 bytes (ver RESET_TOKEN_BYTES no AuthService).
const TOKEN_PATTERN = /^[a-f0-9]{64}$/i;

const page = (body: string) => `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Redefinir senha - Vagare</title>
<style>
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: #f4f6f8; color: #1f2933; }
  main { max-width: 360px; margin: 24px; padding: 32px 24px; background: #fff;
    border-radius: 16px; box-shadow: 0 2px 12px rgba(0,0,0,.08); text-align: center; }
  h1 { font-size: 20px; margin: 0 0 12px; }
  p { font-size: 15px; line-height: 1.5; color: #52606d; margin: 0 0 20px; }
  a.button { display: inline-block; padding: 14px 24px; border-radius: 10px;
    background: #1d4ed8; color: #fff; text-decoration: none; font-weight: 600; }
  small { display: block; margin-top: 20px; color: #7b8794; font-size: 13px; line-height: 1.4; }
</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>`;

const resetPasswordPageRoutes = Router();

resetPasswordPageRoutes.get('/', (req, res) => {
  // Sem script e sem recursos externos: só o CSS inline acima.
  res.set({
    'Content-Security-Policy':
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'X-Robots-Tag': 'noindex',
    'Referrer-Policy': 'no-referrer',
  });

  const token = typeof req.query.token === 'string' ? req.query.token : '';
  if (!TOKEN_PATTERN.test(token)) {
    res
      .status(400)
      .type('html')
      .send(
        page(`<h1>Link inválido</h1>
<p>Este link de redefinição de senha está incompleto ou inválido. Peça um novo link em "Esqueci minha senha" no app Vagare.</p>`),
      );
    return;
  }

  // O token já foi validado como hex, então pode ir no href sem escape.
  const appLink = `${env.appResetPasswordUrl}?token=${token}`;
  res
    .status(200)
    .type('html')
    .send(
      page(`<h1>Redefinir sua senha</h1>
<p>Toque no botão abaixo para criar uma nova senha no app Vagare.</p>
<a class="button" href="${appLink}">Abrir no app Vagare</a>
<small>Abra este link no celular com o app Vagare instalado. O link expira em 1 hora.</small>`),
    );
});

export { resetPasswordPageRoutes };
