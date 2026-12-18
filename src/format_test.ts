import { assertEquals } from '@std/assert';
import { DAY, HOUR, megabytes, MINUTE, SECOND, seconds, span, userMessage } from './format.ts';

Deno.test('units of time are milliseconds', () => {
  assertEquals([SECOND, MINUTE, HOUR, DAY], [1000, 60_000, 3_600_000, 86_400_000]);
});

Deno.test('seconds, span and megabytes', () => {
  assertEquals(seconds(12.34), '12.3 s');
  assertEquals(seconds(0), '0.0 s');
  assertEquals(span(30 * SECOND), '30 s');
  assertEquals(span(20), '0.02 s');
  assertEquals(span(15 * MINUTE), '15 min');
  assertEquals(megabytes(4_191_215), '4.2 MB');
  assertEquals(megabytes(0), '0.0 MB');
});

Deno.test('userMessage: the error itself, never what caused it', () => {
  assertEquals(userMessage(new Error('nope')), 'nope');
  assertEquals(
    userMessage(new Error('  yt-dlp exited with code 1\nERROR: gone\n')),
    'yt-dlp exited with code 1\nERROR: gone',
  );
  assertEquals(userMessage('a string'), 'a string');
  assertEquals(userMessage(new Error('')), 'Unknown error');
  assertEquals(userMessage(undefined), 'undefined');

  const secret = new Error('error sending request for url (https://acct.r2.example/bucket/key)');
  assertEquals(
    userMessage(new Error('Storage is unavailable', { cause: secret })),
    'Storage is unavailable',
  );
  // A cause that cannot even be serialised changes nothing.
  const circular: Record<string, unknown> = { id: 1n };
  circular.self = circular;
  assertEquals(userMessage(new Error('x', { cause: circular })), 'x');
});
