/**
 * Tests never reach the internet: fetch to anything but this machine fails, as if offline. The automatic
 * prices are tested with a small saved sample of LiteLLM's list (test/fixtures/litellm-sample.json).
 */
const realFetch = globalThis.fetch;
const LOCAL = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;

globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (!LOCAL.test(url.hostname)) {
    throw new TypeError(`fetch failed: tests do not use the network (${url.hostname})`);
  }
  return realFetch(input, init);
}) as typeof fetch;
