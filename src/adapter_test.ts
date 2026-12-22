import { assertEquals, assertThrows } from '@std/assert';
import { adapterAddress } from './adapter.ts';

Deno.test('adapterAddress: the IPv4 address of the adapter named, or nothing at all', () => {
  const addresses = [
    { name: 'Loopback Pseudo-Interface 1', family: 'IPv4', address: '127.0.0.1' },
    { name: 'Ethernet 11', family: 'IPv6', address: 'fe80::1' },
    { name: 'Ethernet 11', family: 'IPv4', address: '192.168.0.69' },
    { name: 'Wi-Fi 4', family: 'IPv4', address: '192.168.0.70' },
    // Up, and without an answer from the router: Windows made this address up.
    { name: 'Ethernet 10', family: 'IPv4', address: '169.254.12.7' },
    { name: 'Tunnel', family: 'IPv6', address: 'fc00::2' },
  ] as const;

  const found: readonly [string, string][] = [
    ['Wi-Fi 4', '192.168.0.70'],
    ['wi-fi 4', '192.168.0.70'],
    // Its IPv4 address, though its IPv6 one is listed first.
    ['Ethernet 11', '192.168.0.69'],
    // An address of this PC stands for itself.
    ['192.168.0.70', '192.168.0.70'],
    ['127.0.0.1', '127.0.0.1'],
  ];
  for (const [adapter, expected] of found) {
    assertEquals(adapterAddress(adapter, addresses, 'Torrents'), expected, adapter);
  }

  // Unplugged adapters are not listed at all. What is tied to one must never take another way out.
  const missing = ['Wi-Fi', 'Ethernet 10', '169.254.12.7', 'Tunnel', '10.0.0.5', 'fe80::1'];
  for (const adapter of missing) {
    assertThrows(
      () => adapterAddress(adapter, addresses, 'Torrents'),
      Error,
      `Torrents are set to go through the network adapter "${adapter}" only, and it is not connected.`,
    );
  }
  assertThrows(() => adapterAddress('Wi-Fi 4', [], 'Torrents'), Error, 'it is not connected');
  // The error names what was tied to the adapter.
  assertThrows(
    () => adapterAddress('Ethernet 11', [], 'Downloads'),
    Error,
    'Downloads are set to go through the network adapter "Ethernet 11" only, and it is not connected.',
  );
});
