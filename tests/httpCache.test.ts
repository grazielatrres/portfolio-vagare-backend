import request from 'supertest';
import { createApp } from '../src/app';

// O fetch do app no Android passa por um OkHttp com cache HTTP em disco. Com ETag,
// ele revalida com If-None-Match e um 304 (sem corpo, response.ok = false) pode
// chegar ao app como "Erro inesperado" (Sentry VAGARE-MOBILE-2). A API responde
// sem ETag e com no-store para que nenhum cliente guarde ou revalide respostas.
describe('Cache HTTP da API', () => {
  const app = createApp();

  it('não envia ETag e proíbe o cache das respostas', async () => {
    const response = await request(app).get('/health');

    expect(response.status).toBe(200);
    expect(response.headers.etag).toBeUndefined();
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('não responde 304 a uma requisição condicional', async () => {
    const first = await request(app).get('/health');
    const conditional = await request(app)
      .get('/health')
      .set('If-None-Match', first.headers.etag ?? 'W/"qualquer-etag"');

    expect(conditional.status).toBe(200);
    expect(conditional.body).toEqual({ status: 'ok' });
  });

  it('também proíbe o cache das respostas de erro', async () => {
    const response = await request(app).get('/trips');

    expect(response.status).toBe(401);
    expect(response.headers['cache-control']).toBe('no-store');
  });
});
