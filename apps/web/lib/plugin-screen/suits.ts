// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Whether a value from `JSON.parse` fits the closed form of a scene, as plain browser JavaScript.
 * It says the same as `readInteractiveValue`, with which the server checks an operation: a unit
 * test compares the two.
 */
export const SUITS = `
const suits = (value, rule) => {
  switch (rule.type) {
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value) &&
        Object.keys(value).every((name) => Object.hasOwn(rule.properties, name) && suits(value[name], rule.properties[name])) &&
        (rule.required || []).every((name) => Object.hasOwn(value, name));
    case "array":
      return Array.isArray(value) && value.length <= rule.maxItems && value.every((item) => suits(item, rule.items));
    case "string":
      return typeof value === "string" && rule.enum.includes(value) && [...value].length <= rule.maxLength;
    case "boolean":
      return typeof value === "boolean";
    default:
      return (rule.type === "integer" ? Number.isInteger(value) : Number.isFinite(value)) && value >= rule.minimum && value <= rule.maximum;
  }
};`;
