import http from 'node:http';
import https from 'node:https';

/**
 * A local stand-in for Gmail and Google's token endpoint. Every HTTPS request made by the process
 * is sent here instead, so tests run the real Google client, with its real errors, and nothing can
 * reach the internet. Start it after the test database, which may need to download its binary.
 */
export async function startFakeGoogle() {
  const google = {
    messages: [],        // newest first: { id, daysAgo, sender, subject, snippet }
    accessToken: 'access-1',
    requests: [],        // { type: 'list' | 'get' | 'token' | 'profile', id, params }
    peakDownloads: 0,
    intercept: () => {}, // return { status, body, headers }, 'hang' or 'drop' to override an answer
    reset() {
      Object.assign(google, { messages: [], accessToken: 'access-1', requests: [], peakDownloads: 0, intercept: () => {} });
    },
    count: (type) => google.requests.filter((request) => request.type === type).length,
    ids: () => google.requests.filter((request) => request.type === 'get').map((request) => request.id),
  };
  let downloads = 0;

  const answer = ({ type, id, params }, headers) => {
    if (type === 'token') return ok({ access_token: google.accessToken, refresh_token: 'refresh-new', expires_in: 3600 });
    if (headers.authorization !== `Bearer ${google.accessToken}`) return googleError(401, 'authError', 'Invalid Credentials');
    if (type === 'profile') return ok({ emailAddress: 'me@example.test' });

    if (type === 'get') {
      const message = google.messages.find((item) => item.id === id);
      if (!message) return googleError(404, 'notFound', 'Requested entity was not found.');
      const date = new Date(Date.now() - message.daysAgo * 86_400_000);
      return ok({
        id, threadId: id, internalDate: String(date.getTime()), snippet: message.snippet,
        payload: { headers: [
          { name: 'Subject', value: message.subject },
          { name: 'From', value: message.sender },
          { name: 'Date', value: date.toUTCString() },
        ] },
      });
    }

    const days = Number(/newer_than:(\d+)d/.exec(params.q)?.[1] ?? Infinity);
    const matches = google.messages.filter((item) => item.daysAgo < days);
    const start = params.pageToken ? Number(params.pageToken.replace('after-', '')) : 0;
    if (Number.isNaN(start)) return googleError(400, 'invalidArgument', 'Invalid pageToken');
    const end = start + Number(params.maxResults);
    return ok({
      messages: matches.slice(start, end).map((item) => ({ id: item.id, threadId: item.id })),
      ...(end < matches.length && { nextPageToken: `after-${end}` }),
      resultSizeEstimate: 9999, // as unreliable as the real one
    });
  };

  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', async () => {
      const url = new URL(req.url, 'http://fake');
      const id = /\/messages\/(.+)$/.exec(url.pathname)?.[1];
      const type = url.pathname === '/token' ? 'token'
        : url.pathname.endsWith('/profile') ? 'profile' : id ? 'get' : 'list';
      const request = { type, id, params: Object.fromEntries(url.searchParams) };
      google.requests.push(request);

      if (type === 'get') google.peakDownloads = Math.max(google.peakDownloads, downloads += 1);
      await new Promise((resolve) => setTimeout(resolve, 2));
      if (type === 'get') downloads -= 1;

      const reply = (await google.intercept(request, google.count(type))) ?? answer(request, req.headers);
      if (reply === 'hang') return;
      if (reply === 'drop') return void req.socket.destroy();
      res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const realRequest = https.request;
  https.request = ({ method, path, headers }, callback) =>
    http.request({ method, path, headers, host: '127.0.0.1', port: server.address().port }, callback);

  google.stop = async () => {
    https.request = realRequest;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  return google;
}

const ok = (body) => ({ status: 200, body });

/** An error in the format the Gmail API uses. */
export const googleError = (status, reason, message = reason, headers = {}) => ({
  status, headers, body: { error: { code: status, message, errors: [{ reason, message, domain: 'global' }] } },
});

/** An error in the format Google's token endpoint uses. */
export const tokenError = (status, error) => ({ status, body: { error, error_description: error } });
