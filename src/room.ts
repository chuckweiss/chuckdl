/** Making room in the store: which of the things stored there go when a new one would not fit. */

import { megabytes } from './format.ts';
import type { StoredObject } from './types.ts';

/**
 * What a key belongs to. A video is three objects under one name (`video/x-1`, `video/x-1.mp4`
 * and `video/x-1.jpg`) and none of them is any use without the others, so they go together.
 */
const publishOf = (key: string): string => key.replace(/\.[^./]*$/, '');

const sum = (objects: readonly StoredObject[]): number =>
  objects.reduce((total, object) => total + object.bytes, 0);

/**
 * Pure. The keys to remove so that `incoming` more bytes fit within `limit`: whole publishes,
 * the oldest first, and no more of them than it takes.
 *
 * Everything in the store counts towards the limit, because all of it is paid for, but only
 * what `owned` says the bot stored is ever removed: a bucket may hold other things. Throws
 * when removing all of the bot's own would still not make room.
 */
export const evictions = (
  objects: readonly StoredObject[],
  incoming: number,
  limit: number,
  owned: (key: string) => boolean,
): string[] => {
  const excess = sum(objects) + incoming - limit;
  if (excess <= 0) return [];

  const own = objects.filter((object) => owned(object.key));
  if (sum(own) < excess) {
    throw new Error(
      `No room for ${megabytes(incoming)} within ${megabytes(limit)}: ` +
        `${megabytes(sum(objects) - sum(own))} of what the store holds is not the bot's to remove`,
    );
  }

  const oldestFirst = [...Map.groupBy(own, (object) => publishOf(object.key)).values()]
    .map((parts) => ({
      keys: parts.map((part) => part.key),
      bytes: sum(parts),
      // A publish is as old as the last thing stored for it.
      storedAt: Math.max(...parts.map((part) => part.storedAt)),
    }))
    .toSorted((a, b) => a.storedAt - b.storedAt);

  const going: string[] = [];
  let freed = 0;
  for (const publish of oldestFirst) {
    if (freed >= excess) break;
    going.push(...publish.keys);
    freed += publish.bytes;
  }
  return going;
};
