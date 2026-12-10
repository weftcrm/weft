// SPDX-License-Identifier: MIT

/**
 * JSON Schema 2020-12 for manifest format 2.
 * The validator in `validate.ts` is what Weft runs. The schema uses the same
 * engine-range grammar, action-reference ceiling and connector path limit.
 * One grant per resource and operation stays in the validator: a schema cannot
 * state it.
 * Nothing fetches this document. Nested objects declare `properties` and then
 * `additionalProperties: false`, so a grant or an action is a real object.
 */
import {
  ACTION_REF_PATTERN,
  CAPABILITY_PATTERN,
  EFFECTS,
  FIELD_PATH_PATTERN,
  MAX_CONNECTOR_PATHS,
  METHODS,
  RISKS,
  VERSION_RANGE_PATTERN,
} from "./names.ts";

export const MANIFEST_FORMAT_VERSION = 2 as const;

const DOTTED = "^[a-z][a-z0-9_]*(?:\\.[a-z][a-z0-9_]*)+$";
const SIMPLE = "^[a-z][a-z0-9_]{0,62}$";
const RELATIVE_FILE = "^\\./(?:[a-z0-9][a-z0-9._-]*)(?:/(?:[a-z0-9][a-z0-9._-]*))*/?$";
const CONNECTOR_URL =
  "^(?:configured-at-install|https://[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?(?:/[a-z0-9._~/-]*)?)$";
const CONNECTOR_PATH = "^/(?!.*(?:\\.\\.|\\*))[a-zA-Z0-9._~/-]*$";
const SCHEDULE = "^(?:\\*|[0-9]{1,2})(?: (?:\\*|[0-9]{1,2})){4}$";
const TIME_ZONE = "^(?:site|[A-Za-z]+(?:/[A-Za-z_]+)+)$";

const dotted = { type: "string", minLength: 3, maxLength: 120, pattern: DOTTED } as const;
const simple = { type: "string", minLength: 1, maxLength: 63, pattern: SIMPLE } as const;
const relativeFile = {
  type: "string",
  minLength: 2,
  maxLength: 120,
  pattern: RELATIVE_FILE,
} as const;
const version = { type: "integer", minimum: 1, maximum: 2_147_483_647 } as const;
const operation = { enum: ["read", "create", "update", "delete"] } as const;

const fieldList = {
  type: "array",
  minItems: 1,
  maxItems: 64,
  uniqueItems: true,
  items: { type: "string", maxLength: 120, pattern: FIELD_PATH_PATTERN },
} as const;

const event = {
  type: "object",
  additionalProperties: false,
  required: ["id", "version", "fields"],
  properties: {
    id: dotted,
    version,
    fields: { $ref: "#/$defs/fieldList" },
  },
} as const;

export const MANIFEST_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://weftcrm.com/schemas/plugin-manifest-v2.json",
  title: "Weft plugin manifest v2",
  type: "object",
  additionalProperties: false,
  required: [
    "format",
    "id",
    "version",
    "publisher",
    "engines",
    "requiresCapabilities",
    "providesCapabilities",
    "data",
    "actions",
  ],
  properties: {
    format: { const: MANIFEST_FORMAT_VERSION },
    id: { type: "string", pattern: "^(?:com|org|net|io|app|dev)(?:\\.[a-z][a-z0-9-]*){2,}$" },
    version: {
      type: "string",
      pattern: "^(0|[1-9][0-9]{0,8})\\.(0|[1-9][0-9]{0,8})\\.(0|[1-9][0-9]{0,8})$",
    },
    publisher: { type: "string", pattern: "^[a-z][a-z0-9-]{0,62}$" },
    engines: {
      type: "object",
      additionalProperties: false,
      required: ["weft"],
      properties: {
        weft: { type: "string", minLength: 1, maxLength: 80, pattern: VERSION_RANGE_PATTERN },
      },
    },
    requiresCapabilities: {
      type: "object",
      maxProperties: 64,
      additionalProperties: {
        type: "string",
        minLength: 1,
        maxLength: 80,
        pattern: VERSION_RANGE_PATTERN,
      },
      propertyNames: { pattern: CAPABILITY_PATTERN },
    },
    providesCapabilities: {
      type: "object",
      maxProperties: 64,
      additionalProperties: {
        type: "string",
        pattern: "^(0|[1-9][0-9]{0,8})(?:\\.(0|[1-9][0-9]{0,8})(?:\\.(0|[1-9][0-9]{0,8}))?)?$",
      },
      propertyNames: { pattern: CAPABILITY_PATTERN },
    },
    data: {
      type: "object",
      additionalProperties: false,
      required: ["grants", "export", "search"],
      properties: {
        adds: {
          type: "object",
          additionalProperties: false,
          properties: {
            recordTypes: { type: "array", maxItems: 64, items: dotted },
            lineKinds: {
              type: "array",
              maxItems: 64,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["key", "schema"],
                properties: {
                  key: dotted,
                  schema: relativeFile,
                  printable: { type: "boolean" },
                },
              },
            },
          },
        },
        grants: {
          type: "array",
          maxItems: 64,
          items: {
            oneOf: [
              {
                type: "object",
                additionalProperties: false,
                required: ["resource", "op", "fields"],
                properties: {
                  resource: { ...dotted, not: { const: "core.file" } },
                  op: operation,
                  fields: { $ref: "#/$defs/fieldList" },
                },
              },
              {
                type: "object",
                additionalProperties: false,
                required: ["resource", "op", "scope"],
                properties: {
                  resource: { const: "core.file" },
                  op: operation,
                  scope: { const: "own_plugin" },
                },
              },
            ],
          },
        },
        export: { type: "boolean" },
        search: { type: "array", maxItems: 64, items: dotted },
      },
    },
    actions: {
      type: "array",
      maxItems: 64,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "version", "risk", "effects"],
        properties: {
          id: dotted,
          version,
          risk: { enum: [...RISKS] },
          effects: {
            type: "array",
            maxItems: 64,
            uniqueItems: true,
            items: { enum: [...EFFECTS] },
          },
          calls: {
            type: "array",
            maxItems: 64,
            uniqueItems: true,
            items: { type: "string", maxLength: 140, pattern: ACTION_REF_PATTERN },
          },
        },
      },
    },
    events: {
      type: "object",
      additionalProperties: false,
      properties: {
        emits: { type: "array", maxItems: 64, items: event },
        subscribes: { type: "array", maxItems: 64, items: event },
      },
    },
    ui: {
      type: "array",
      maxItems: 64,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["slot", "kind", "view"],
        properties: {
          slot: dotted,
          kind: { const: "declarative" },
          view: relativeFile,
          lineKind: dotted,
        },
      },
    },
    connectors: {
      type: "array",
      maxItems: 32,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "baseUrl", "methods", "paths", "secretRef", "maxBodyKb"],
        properties: {
          id: simple,
          baseUrl: { type: "string", minLength: 1, maxLength: 300, pattern: CONNECTOR_URL },
          methods: {
            type: "array",
            minItems: 1,
            maxItems: 8,
            uniqueItems: true,
            items: { enum: [...METHODS] },
          },
          paths: {
            type: "array",
            minItems: 1,
            maxItems: MAX_CONNECTOR_PATHS,
            items: { type: "string", pattern: CONNECTOR_PATH },
          },
          secretRef: simple,
          maxBodyKb: { type: "integer", minimum: 1, maximum: 1024 },
        },
      },
    },
    jobs: {
      type: "array",
      maxItems: 32,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "schedule", "timezone", "misfire"],
        properties: {
          id: simple,
          schedule: { type: "string", pattern: SCHEDULE },
          timezone: { type: "string", pattern: TIME_ZONE },
          misfire: { const: "skip" },
        },
      },
    },
    migrations: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "steps"],
      properties: {
        kind: { const: "declarative" },
        steps: relativeFile,
      },
    },
  },
  $defs: { fieldList },
} as const;
