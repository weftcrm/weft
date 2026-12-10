// SPDX-License-Identifier: AGPL-3.0-only
// A stand-in for `next/headers` in unit tests, where no request exists:
//   vi.mock("next/headers", () => import("./fake-request"));
// Tests describe the request with `resetFakeRequest`; cookies that server
// actions set are recorded in `fakeRequest.setCookies`.

type SetCookie = { name: string; value: string; options: Record<string, unknown> | undefined };

export const fakeRequest = {
  cookies: new Map<string, string>(),
  headers: new Headers(),
  setCookies: [] as SetCookie[],
};

export function resetFakeRequest(request: { cookie?: string; acceptLanguage?: string } = {}) {
  fakeRequest.cookies = new Map(
    request.cookie === undefined ? [] : [["weft_locale", request.cookie]],
  );
  fakeRequest.headers = new Headers(
    request.acceptLanguage === undefined ? {} : { "accept-language": request.acceptLanguage },
  );
  fakeRequest.setCookies = [];
}

export async function cookies() {
  return {
    get(name: string) {
      const value = fakeRequest.cookies.get(name);
      return value === undefined ? undefined : { name, value };
    },
    set(name: string, value: string, options?: Record<string, unknown>) {
      fakeRequest.setCookies.push({ name, value, options });
    },
  };
}

export async function headers() {
  return fakeRequest.headers;
}
