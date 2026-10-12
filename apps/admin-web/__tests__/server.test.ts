// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const { stripClientAddressHeaders } = createRequire(import.meta.url)('../server.js') as {
  stripClientAddressHeaders: (req: { headers: Record<string, string | string[] | undefined> }) => void;
};

describe('server.js stripClientAddressHeaders', () => {
  it('removes browser-supplied x-forwarded-for and x-real-ip so Next fills the former from the socket', () => {
    const req = { headers: { 'x-forwarded-for': '1.2.3.4', 'x-real-ip': '5.6.7.8', cookie: 'ap_session=T', host: 'h' } };
    stripClientAddressHeaders(req);
    expect(req.headers).toEqual({ cookie: 'ap_session=T', host: 'h' });
  });

  it('is a no-op when neither header is present', () => {
    const req = { headers: { host: 'h' } };
    stripClientAddressHeaders(req);
    expect(req.headers).toEqual({ host: 'h' });
  });
});
