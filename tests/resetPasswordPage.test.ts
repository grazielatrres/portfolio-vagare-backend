import request from 'supertest';
import { createApp } from '../src/app';

// O e-mail de reset aponta para esta página (https) porque o Gmail remove links
// vagareapp://. Ela só repassa o token para o deep link do app.
describe('GET /reset-password', () => {
  const app = createApp();
  const token = 'a1'.repeat(32);

  it('mostra o botão que abre o app com o token', async () => {
    const response = await request(app).get('/reset-password').query({ token });

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/text\/html/);
    expect(response.text).toContain(`href="vagareapp://reset-password?token=${token}"`);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['referrer-policy']).toBe('no-referrer');
    expect(response.headers['content-security-policy']).toContain("default-src 'none'");
  });

  it.each([
    ['sem token', {}],
    ['token curto', { token: 'abc123' }],
    ['token com caracteres fora do hex', { token: `${'a'.repeat(62)}"><` }],
    ['token repetido na query', { token: [token, token] }],
  ])('recusa link inválido (%s)', async (_caso, query) => {
    const response = await request(app).get('/reset-password').query(query);

    expect(response.status).toBe(400);
    expect(response.text).toContain('Link inválido');
    expect(response.text).not.toContain('vagareapp://');
  });
});
