import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertSafeHostname,
  DownloadLimitError,
  fetchSafe,
  isPrivateAddress,
  nodeHostResolver,
  resolveHostAddresses,
  type HostResolver,
} from './attachment.ts';

describe('fetchSafe', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('按实际字节数截断并取消超限响应，不信任过小的 Content-Length', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(1, 2, 3));
        controller.enqueue(Uint8Array.of(4, 5, 6));
      },
      cancel,
    });
    vi.spyOn(nodeHostResolver, 'lookup').mockResolvedValue(['8.8.8.8']);
    vi.stubGlobal('fetch', async () => new Response(body, { headers: { 'Content-Length': '2' } }));
    await expect(fetchSafe('https://example.org/image', 5)).rejects.toBeInstanceOf(DownloadLimitError);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('允许已配置的局域网网关和公网 HTTPS 跳转，离开网关后禁止跳回私网', async () => {
    const gatewayOrigin = 'http://127.0.0.1:8100';
    const lookup = vi.spyOn(nodeHostResolver, 'lookup').mockImplementation(async (host) =>
      [host === 'cdn.example.org' ? '8.8.8.8' : '127.0.0.1']);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: '/same' } }))
      .mockResolvedValueOnce(Response.redirect('https://cdn.example.org/image'))
      .mockResolvedValueOnce(Response.redirect('https://private.example.org/file'));
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchSafe(gatewayOrigin + '/image', 10, { gatewayOrigin })).rejects.toThrow(/SSRF/);
    expect(lookup.mock.calls).toEqual([['cdn.example.org'], ['private.example.org']]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const [, init] of fetchMock.mock.calls) expect(init.redirect).toBe('manual');
  });
});

const resolver = (overrides: Partial<HostResolver>): HostResolver => ({
  lookup: async () => [],
  resolve4: async () => [],
  resolve6: async () => [],
  ...overrides,
});

describe('isPrivateAddress', () => {
  it('flags private, loopback, CGNAT and multicast IPv4', () => {
    for (const ip of ['10.1.2.3', '172.16.0.1', '172.31.255.254', '192.168.1.1', '127.0.0.1', '169.254.1.1', '100.64.1.1', '224.0.0.1', '0.0.0.0']) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
  });

  it('keeps public IPv4 public', () => {
    for (const ip of ['183.60.230.228', '14.17.85.88', '8.8.8.8', '172.32.0.1']) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });

  it('flags loopback, link-local, unique-local and multicast IPv6', () => {
    for (const ip of ['::1', '::', 'fe80::1', 'fe80::7f02:c958:d556:3e74%2', 'fd12:3456::1', 'fc00::1', 'ff02::1']) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
  });

  it('keeps public IPv6 public, including the QQ media range', () => {
    for (const ip of ['240e:97c:2f:3003::47', '240e:3bc:ce7:3570:b042:2fa:bb2e:4ac6', '2001:4860:4860::8888']) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });

  it('judges IPv4-mapped IPv6 by the embedded IPv4', () => {
    expect(isPrivateAddress('::ffff:10.0.0.1')).toBe(true);
    expect(isPrivateAddress('::ffff:192.168.1.1')).toBe(true);
    expect(isPrivateAddress('::ffff:8.8.8.8')).toBe(false);
  });

  it('treats unparsable values as public rather than silently blocking', () => {
    expect(isPrivateAddress('not-an-ip')).toBe(false);
    expect(isPrivateAddress('999.1.1.1')).toBe(false);
  });
});

describe('resolveHostAddresses', () => {
  it('uses the system resolver first (the path curl/PowerShell take)', async () => {
    const addresses = await resolveHostAddresses('multimedia.nt.qq.com.cn', resolver({
      lookup: async () => ['183.60.230.228', '240e:97c:2f:3003::47'],
      resolve4: async () => { throw new Error('c-ares could not reach fe80::1'); },
    }));
    expect(addresses).toEqual(['183.60.230.228', '240e:97c:2f:3003::47']);
  });

  it('falls back to c-ares A/AAAA when the system resolver returns nothing', async () => {
    const addresses = await resolveHostAddresses('example.com', resolver({
      lookup: async () => { throw new Error('getaddrinfo ENOTFOUND'); },
      resolve4: async () => ['93.184.216.34'],
      resolve6: async () => ['2606:2800:220:1::1'],
    }));
    expect(addresses).toEqual(['93.184.216.34', '2606:2800:220:1::1']);
  });

  it('returns an empty list only when every resolver fails', async () => {
    const addresses = await resolveHostAddresses('nope.invalid', resolver({
      lookup: async () => { throw new Error('ENOTFOUND'); },
      resolve4: async () => { throw new Error('ETIMEOUT'); },
      resolve6: async () => { throw new Error('ETIMEOUT'); },
    }));
    expect(addresses).toEqual([]);
  });
});

describe('assertSafeHostname', () => {
  it('passes when only the system resolver can answer', async () => {
    await expect(assertSafeHostname('multimedia.nt.qq.com.cn', resolver({
      lookup: async () => ['183.60.230.228'],
      resolve4: async () => [],
    }))).resolves.toBeUndefined();
  });

  it('blocks a host that resolves to a private IPv4', async () => {
    await expect(assertSafeHostname('evil.test', resolver({
      lookup: async () => ['192.168.1.10'],
    }))).rejects.toThrow(/SSRF blocked/);
  });

  it('blocks a host that resolves to a link-local IPv6', async () => {
    await expect(assertSafeHostname('evil6.test', resolver({
      lookup: async () => ['fe80::1'],
    }))).rejects.toThrow(/SSRF blocked/);
  });

  it('still reports a DNS failure when nothing resolves', async () => {
    await expect(assertSafeHostname('dead.test', resolver({}))).rejects.toThrow(/DNS resolution failed/);
  });
});
