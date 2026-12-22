/** Network adapters: the address of the one a setting names. */

/** One address of one of this PC's network adapters, as `Deno.networkInterfaces` lists them. */
export type AdapterAddress = Readonly<{
  name: string;
  family: 'IPv4' | 'IPv6';
  address: string;
}>;

/** What can be tied to one adapter, as an error names it. */
export type Tied = 'Torrents' | 'Downloads';

/** What Windows gives an adapter that asked for an address and got no answer. It leads nowhere. */
const SELF_ASSIGNED = '169.254.';

/**
 * Pure. The address `what` is tied to: the IPv4 address of the adapter named, or the address
 * itself when this PC has it. A program that makes its connections from that address leaves
 * by that adapter and no other. Throws when the adapter is not connected: the point of naming
 * one is that what is tied to it never goes out by another.
 */
export const adapterAddress = (
  adapter: string,
  addresses: readonly AdapterAddress[],
  what: Tied,
): string => {
  const wanted = adapter.toLowerCase();
  const found = addresses.find(({ name, family, address }) =>
    family === 'IPv4' && !address.startsWith(SELF_ASSIGNED) &&
    (name.toLowerCase() === wanted || address === wanted)
  );
  if (found) return found.address;
  throw new Error(
    `${what} are set to go through the network adapter "${adapter}" only, and it is not connected.`,
  );
};
