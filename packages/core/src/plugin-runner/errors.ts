// SPDX-License-Identifier: AGPL-3.0-only
export class RunnerError extends Error {
  constructor(code: string) {
    super(code);
    this.code = code;
  }
  readonly code: string;
}
