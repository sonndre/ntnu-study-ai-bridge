// Route the allowlisted synthetic origin to the local test server. Fail closed.
const actualFetch = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (url.origin !== "https://fixture.idi.ntnu.no") throw new Error("Unexpected external request");
  const response = await actualFetch("http://127.0.0.1:" + Number(process.env.FIXTURE_PORT) + url.pathname + url.search, options);
  Object.defineProperty(response, "url", { value: url.href });
  return response;
};
