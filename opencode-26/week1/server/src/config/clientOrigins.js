const DEFAULT_CLIENT_URL = 'http://localhost:3000';

/**
 * Origins from CLIENT_URL, which may be a comma-separated list.
 * Paths and trailing slashes are dropped, so "https://app.com/" matches the browser's Origin.
 * @returns {string[]} empty when CLIENT_URL is not set
 */
export const getClientOrigins = () =>
  (process.env.CLIENT_URL || '')
    .split(',')
    .map((url) => url.trim())
    .filter(Boolean)
    .map((url) => {
      if (!/^https?:\/\//.test(url) || !URL.canParse(url)) {
        throw new Error(`CLIENT_URL has an invalid entry: "${url}". Use full URLs like ${DEFAULT_CLIENT_URL}`);
      }
      return new URL(url).origin;
    });

/** The frontend that OAuth redirects go back to: the first CLIENT_URL entry. */
export const getPrimaryClientUrl = () => getClientOrigins()[0] ?? DEFAULT_CLIENT_URL;
