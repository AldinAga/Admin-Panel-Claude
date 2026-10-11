import { parseTrustProxy } from './trust-proxy';

describe('parseTrustProxy', () => {
  it.each([undefined, '', '   ', 'off', 'OFF'])('%p means off', (raw) => {
    expect(parseTrustProxy(raw)).toBe(false);
  });

  it('reads a hop count', () => {
    expect(parseTrustProxy('2')).toBe(2);
    expect(parseTrustProxy('1')).toBe(1);
    expect(parseTrustProxy('10')).toBe(10);
  });

  it('reads a comma separated list of addresses and CIDR ranges', () => {
    expect(parseTrustProxy('10.0.0.1,10.0.0.0/8')).toEqual(['10.0.0.1', '10.0.0.0/8']);
    expect(parseTrustProxy(' 10.0.0.1 , ::1 , fd00::/8 ')).toEqual(['10.0.0.1', '::1', 'fd00::/8']);
  });

  // "yes" would be read by Express as a (nonsense) hostname-ish subnet and "0"
  // and 11 are not meaningful hop counts; every one of them is a typo that
  // would silently leave the limiter keyed on the wrong address.
  it.each(['yes', 'true', '0', '11', '-1', '1.5', 'loopback', '10.0.0.1,', '10.0.0.0/33', '10.0.0.1/x', '999.1.1.1', '2,3', 'fe80::1%eth0', '10.0.0.1,fe80::1%25eth0', 'fe80::%eth0/64'])(
    'rejects %p with an error naming TRUST_PROXY',
    (raw) => {
      expect(() => parseTrustProxy(raw)).toThrow(/TRUST_PROXY/);
    },
  );
});
