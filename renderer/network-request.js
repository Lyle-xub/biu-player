/* Bounded connection attempts; caller cancellation must never start a retry. */
function create({ primary, direct, primaryTimeout = 2500, directTimeout = 5000 }) {
  async function attempt(fetcher, url, options, timeout) {
    const controller = new AbortController();
    let timer, timedOut = false;
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    signal.throwIfAborted();
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        const err = new Error('网络连接超时');
        err.code = 'ETIMEDOUT';
        reject(err);
      }, timeout);
    });
    const req = Promise.resolve().then(() => fetcher(url, { ...options, signal }));
    req.then((res) => { if (timedOut) res?.body?.cancel?.().catch?.(() => {}); }, () => {});
    try { return await Promise.race([req, deadline]); }
    finally { clearTimeout(timer); }
  }
  return async (url, options = {}) => {
    const method = String(options.method || 'GET').toUpperCase();
    const idempotent = method === 'GET' || method === 'HEAD';
    try {
      const response = await attempt(primary, url, options, primaryTimeout);
      if (![502, 503, 504].includes(response.status) || !idempotent) return response;
      response.body?.cancel().catch(() => {});
    } catch (error) {
      if (options.signal?.aborted || (!idempotent && error?.code === 'ETIMEDOUT')) throw error;
    }
    const opts = { ...options };
    delete opts.credentials;
    return attempt(direct, url, opts, directTimeout);
  };
}
module.exports = { create };
