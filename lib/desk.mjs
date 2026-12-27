// One request to a run's desk, the engine's page for the people of a run (SPEC, Appendix D).
import http from 'node:http';

/** Resolves to { status, json }. `url` is the desk's address, with its token. */
export function desk(url, method, route, body) {
  const u = new URL(url);
  const text = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((done, fail) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: u.port,
        path: route,
        method,
        headers: {
          host: `127.0.0.1:${u.port}`,
          'x-desk-token': u.searchParams.get('token') ?? '',
          connection: 'close',
          ...(text !== undefined && { origin: `http://127.0.0.1:${u.port}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) }),
        },
      },
      (res) => {
        res.on('error', fail);
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          try {
            done({ status: res.statusCode, json: raw ? JSON.parse(raw) : null });
          } catch (e) {
            fail(e);
          }
        });
      },
    );
    req.on('error', fail);
    req.setTimeout(3000, () => req.destroy(new Error('the desk did not answer')));
    if (text !== undefined) req.write(text);
    req.end();
  });
}
