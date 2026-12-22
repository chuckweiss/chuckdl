/** Trying again, as the rest of the bot wants it from the standard library's `retry`. */

import { retry, RetryError, type RetryOptions } from '@std/async';

/** `retry`, rejecting with the last attempt's own error instead of the wrapper around it. */
export const retrying = <T>(attempt: () => Promise<T>, options: RetryOptions): Promise<T> =>
  retry(attempt, options).catch((error) => {
    throw error instanceof RetryError ? error.cause : error;
  });
