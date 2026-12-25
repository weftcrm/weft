// SPDX-License-Identifier: AGPL-3.0-only
// Preloaded only by the sealed browser fixture, never by the production server: it answers in the
// place of Google Places, with invented addresses, and refuses a request with anything more in it
// than the text of an address.
const original = globalThis.fetch;
const streets = ["1", "2", "2/A", "12", "120"].map((number, index) => ({
  id: `invented-${index}`,
  line: `Via delle Prove ${number}, Esempio, Italia`,
  whole: `Via delle Prove ${number}, 00000 Esempio EX, Italia`,
}));
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname !== "places.googleapis.com") return original(input, init);
  const request = new Request(input, init);
  if (request.headers.get("x-goog-api-key") !== "synthetic-address-key")
    return new Response("{}", { status: 403 });
  if (url.pathname === "/v1/places:autocomplete" && request.method === "POST") {
    const {
      input: text,
      sessionToken,
      languageCode,
      includedPrimaryTypes,
      ...more
    } = await request.json();
    if (!sessionToken || !languageCode || !includedPrimaryTypes || Object.keys(more).length)
      throw Error("Unexpected synthetic request");
    if (!text.toLowerCase().startsWith("via delle")) return Response.json({});
    return Response.json({
      suggestions: streets.map(({ id, line }) => ({
        placePrediction: { placeId: id, text: { text: line } },
      })),
    });
  }
  const street = streets.find(({ id }) => url.pathname === `/v1/places/${id}`);
  if (street && request.method === "GET" && url.searchParams.has("sessionToken"))
    return Response.json({ formattedAddress: street.whole });
  throw Error("Unexpected synthetic request");
};
