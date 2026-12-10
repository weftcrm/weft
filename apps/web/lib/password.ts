// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Password length the setup page and Better Auth accept. **[proposal]**
 *
 * Length is counted as String.length, in UTF-16 code units, the way Better Auth
 * counts it (minPasswordLength, maxPasswordLength): a letter such as "é" (when
 * typed as one code point) counts 1; an emoji outside the Basic Multilingual
 * Plane counts 2. So 12 to 128 units is 6 to 64 such emoji.
 */
export const PASSWORD_LENGTH = Object.freeze({ min: 12, max: 128 });
