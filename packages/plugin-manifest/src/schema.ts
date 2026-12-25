// SPDX-License-Identifier: MIT

import { VIEW_CONTENT_SCHEMA, VIEW_SLOT_SCHEMA } from "@weft/plugin-ui";
import { ABOUT_SCHEMA } from "./about.ts";
import { importsSchema } from "./imports.ts";
import { interactiveDefs, interactiveSchema } from "./interactive.ts";
import { LINE_CHECK_SCHEMA } from "./line-check.ts";
import { mcpCardSchema, responseSchema } from "./mcp-schema.ts";
import {
  ACTION_REF_PATTERN,
  CAPABILITIES,
  DOTTED_NAME,
  EFFECTS,
  FIELD_PATH_PATTERN,
  MANIFEST_OPS,
  MAX_ACTION_VERSION,
  MAX_CONNECTOR_PATHS,
  MAX_NAME_LENGTH,
  METHODS,
  PLUGIN_ID,
  PROVIDED_VERSION_PATTERN,
  RISKS,
  SEMVER_PATTERN,
  VERSION_RANGE_PATTERN,
} from "./names.ts";
/**
 * JSON Schema 2020-12 for manifest format 2.
 * The validator walks these same rules. Identity across array members (such
 * as one grant per resource and operation) is checked after the JSON shape.
 * Nothing fetches this document or follows any of the paths it admits.
 */
import { personExportFileSchema, personExportSchema } from "./person-export.ts";
import { personalDocumentsSchema } from "./personal-documents.ts";
import { screensSchema } from "./screens.ts";
import { ANCHOR_KINDS } from "./sequence.ts";
import { MANIFEST_TIME_ZONES, TZDATA_VERSION } from "./time-zones.ts";
import { TOUCHES_SCHEMA } from "./touches.ts";

export const MANIFEST_FORMAT_VERSION = 2 as const;

const SIMPLE = "^[a-z][a-z0-9_]*$";
const RELATIVE_FILE = "^\\./[a-z0-9][a-z0-9._-]*(?:/[a-z0-9][a-z0-9._-]*)*/?$";
const DNS_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const TCP_PORT =
  "(?:[1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5])";
const CONNECTOR_URL = `^(?:configured-at-install|https://(?=[a-z0-9.-]{1,253}(?::|$))(?:${DNS_LABEL}\\.)+(?!(?:arpa|internal|local|localhost|onion)(?::|$))[a-z]{2,63}(?::${TCP_PORT})?)$`;
const PATH_SEGMENT = "[a-zA-Z0-9_-][a-zA-Z0-9._-]*";
const CONNECTOR_PATH = `^/(?!.*\\.\\.)(?:${PATH_SEGMENT}(?:/${PATH_SEGMENT})*)?$`;
const SCHEDULE =
  "^(?:\\*|[0-5]?[0-9]) (?:\\*|[01]?[0-9]|2[0-3]) (?:\\*|0?[1-9]|[12][0-9]|3[01]) (?:\\*|0?[1-9]|1[0-2]) (?:\\*|[0-6])$";
function text(pattern: string, maxLength: number, minLength = 1) {
  // Require end of input even in regex engines that accept a final line break at "$".
  return {
    type: "string",
    minLength,
    maxLength,
    pattern: pattern.replace(/\$$/, "(?![\\s\\S])"),
  } as const;
}

const consentText = (limit: number) => text("^(?=.*\\S)[^<>\\x00-\\x08\\x0b-\\x1f]*$", limit);
const strokes = {
  type: "array",
  minItems: 1,
  maxItems: 48,
  items: {
    type: "object",
    additionalProperties: false,
    required: ["d", "tone", "opacity", "width"],
    properties: {
      d: text("^M[MLCQZ0-9., -]+$", 2048),
      tone: { enum: ["highlight", "accent"] },
      opacity: { type: "number", minimum: 0, maximum: 1 },
      width: { type: "number", minimum: 1, maximum: 3 },
    },
  },
} as const;
const consentCopy = {
  type: "object",
  additionalProperties: false,
  required: ["question", "explanation", "decline", "detail", "yes", "no"],
  properties: {
    question: consentText(240),
    explanation: consentText(1200),
    decline: consentText(400),
    detail: consentText(8192),
    yes: consentText(400),
    no: consentText(400),
  },
} as const;

const dotted = text(DOTTED_NAME.source, MAX_NAME_LENGTH, 3);
const pluginDotted = text(DOTTED_NAME.source.replace("^", "^(?!core\\.)"), MAX_NAME_LENGTH, 3);
// A dotted path into a record value. "[]" after a key means every element of that list.
const erasurePath = text(
  "^[a-zA-Z][a-zA-Z0-9_]*(?:\\[\\])?(?:\\.[a-zA-Z][a-zA-Z0-9_]*(?:\\[\\])?){0,7}$",
  160,
);
const anchorKey = text("^[a-z][a-z0-9_.-]{0,63}$", 64);
const anchorKeys = {
  type: "array",
  minItems: 1,
  maxItems: 64,
  uniqueItems: true,
  items: anchorKey,
} as const;
const simple = text(SIMPLE, 63);
const relativeFile = text(RELATIVE_FILE, MAX_NAME_LENGTH, 3);
const version = { type: "integer", minimum: 1, maximum: MAX_ACTION_VERSION } as const;
const operation = { enum: MANIFEST_OPS } as const;
const range = text(VERSION_RANGE_PATTERN, 80);
const capabilityNames = { enum: CAPABILITIES } as const;

const fieldList = {
  type: "array",
  minItems: 1,
  maxItems: 64,
  uniqueItems: true,
  items: text(FIELD_PATH_PATTERN, MAX_NAME_LENGTH),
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

export const MANIFEST_SCHEMA = freezeTree({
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
    id: text(PLUGIN_ID.source, MAX_NAME_LENGTH),
    version: text(SEMVER_PATTERN, 29),
    publisher: text("^[a-z][a-z0-9-]*$", 63),
    about: ABOUT_SCHEMA,
    engines: {
      type: "object",
      additionalProperties: false,
      required: ["weft"],
      properties: {
        weft: range,
      },
    },
    requiresCapabilities: {
      type: "object",
      maxProperties: CAPABILITIES.length,
      additionalProperties: range,
      propertyNames: capabilityNames,
    },
    providesCapabilities: {
      type: "object",
      maxProperties: CAPABILITIES.length,
      additionalProperties: text(PROVIDED_VERSION_PATTERN, 29),
      propertyNames: capabilityNames,
    },
    data: {
      type: "object",
      additionalProperties: false,
      required: ["grants", "export", "search"],
      properties: {
        companySchemas: {
          type: "object",
          maxProperties: 64,
          propertyNames: pluginDotted,
          additionalProperties: {
            type: "object",
            additionalProperties: false,
            properties: {
              scope: { const: "company" },
              access: { enum: ["owner", "plugin.reserved"] },
              immutable: { type: "boolean" },
              visibility: { enum: ["any", "all"] },
              publicFields: {
                type: "object",
                maxProperties: 64,
                propertyNames: text("^[a-zA-Z][a-zA-Z0-9_]*$", 64),
                additionalProperties: { enum: ["text", "boolean", "timestamp"] },
              },
            },
          },
        },
        consentRequests: {
          type: "object",
          maxProperties: 64,
          propertyNames: text("^[a-z][a-z0-9_.-]*$", 64),
          additionalProperties: {
            type: "object",
            additionalProperties: false,
            required: ["version", "self", "parent", "soleParent"],
            properties: {
              version: text("^[a-zA-Z0-9._-]+$", 64),
              self: consentCopy,
              parent: consentCopy,
              soleParent: consentCopy,
              renew: consentCopy,
              declared: consentCopy,
              declaredParent: consentCopy,
              declaredSoleParent: consentCopy,
              declaredGuardian: consentCopy,
              guardian: consentCopy,
              internalDeclaration: { type: "boolean" },
              eraseOnDecline: { type: "boolean" },
              illustration: {
                type: "object",
                additionalProperties: false,
                required: ["wide"],
                properties: { wide: strokes, narrow: strokes },
              },
            },
          },
        },
        personExport: personExportSchema(pluginDotted, erasurePath),
        personExportFile: {
          type: "object",
          additionalProperties: false,
          required: ["file", "digest"],
          properties: {
            file: { const: "./person-export.json" },
            digest: text("^[0-9a-f]{64}$", 64, 64),
          },
        },
        touches: TOUCHES_SCHEMA,
        purposeErasure: {
          type: "object",
          additionalProperties: false,
          required: ["version", "records"],
          properties: {
            version: { const: 1 },
            records: {
              type: "array",
              maxItems: 256,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["resource", "purpose", "erase"],
                properties: {
                  resource: pluginDotted,
                  purpose: text("^[a-z][a-z0-9_.-]*$", 64),
                  erase: { enum: ["none", "record", "parts"] },
                  owner: erasurePath,
                  person: text("^[a-zA-Z][a-zA-Z0-9_]*$", 64),
                  parts: {
                    type: "array",
                    minItems: 1,
                    maxItems: 64,
                    items: {
                      type: "object",
                      additionalProperties: false,
                      required: ["path"],
                      properties: {
                        path: erasurePath,
                        owner: erasurePath,
                        person: text("^[a-zA-Z][a-zA-Z0-9_]*$", 64),
                        file: { const: true },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        consentEvidence: {
          type: "object",
          additionalProperties: false,
          required: ["proof", "state", "purposes", "fields"],
          properties: {
            ai: {
              type: "object",
              additionalProperties: false,
              required: ["health", "providers", "actions"],
              properties: {
                health: text("^[a-z][a-z0-9_.-]*$", 64),
                providers: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    surplus: text("^[a-z][a-z0-9_.-]*$", 64),
                    orbio: text("^[a-z][a-z0-9_.-]*$", 64),
                    openai: text("^[a-z][a-z0-9_.-]*$", 64),
                    mistral: text("^[a-z][a-z0-9_.-]*$", 64),
                  },
                },
                actions: {
                  type: "object",
                  maxProperties: 32,
                  propertyNames: text(SIMPLE, 48),
                  additionalProperties: {
                    type: "object",
                    additionalProperties: false,
                    required: ["instruction", "fields"],
                    properties: {
                      instruction: text("^[^\\x00-\\x1f]+$", 512),
                      fields: {
                        type: "array",
                        minItems: 1,
                        maxItems: 32,
                        items: {
                          type: "object",
                          additionalProperties: false,
                          required: ["name"],
                          properties: {
                            name: text(SIMPLE, 48),
                            unit: text("^[a-zA-Z%]+$", 8),
                            min: { type: "number", minimum: -180, maximum: 3000 },
                            max: { type: "number", minimum: -180, maximum: 3000 },
                            decimals: { type: "integer", minimum: 0, maximum: 2 },
                            values: {
                              type: "array",
                              minItems: 1,
                              maxItems: 64,
                              uniqueItems: true,
                              items: text(SIMPLE, 48),
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            proof: pluginDotted,
            state: pluginDotted,
            healthPurposes: {
              type: "array",
              minItems: 1,
              maxItems: 64,
              uniqueItems: true,
              items: text("^[a-z][a-z0-9_.-]*$", 64),
            },
            purposes: {
              type: "array",
              minItems: 1,
              maxItems: 64,
              uniqueItems: true,
              items: text("^[a-z][a-z0-9_.-]*$", 64),
            },
            fields: {
              type: "object",
              additionalProperties: false,
              required: ["purpose", "proofRef", "revoked"],
              properties: {
                purpose: text("^[a-zA-Z][a-zA-Z0-9_]*$", 64),
                proofRef: text("^[a-zA-Z][a-zA-Z0-9_]*$", 64),
                revoked: text("^[a-zA-Z][a-zA-Z0-9_]*$", 64),
                revokedAt: text("^[a-zA-Z][a-zA-Z0-9_]*$", 64),
              },
            },
          },
        },
        adds: {
          type: "object",
          additionalProperties: false,
          properties: {
            sequenceTypes: anchorKeys,
            sequenceLines: anchorKeys,
            numberSeries: {
              type: "array",
              minItems: 1,
              maxItems: 64,
              uniqueItems: true,
              items: text("^[a-z0-9][a-z0-9_-]{0,62}$", 63),
            },
            companyRecordTypes: {
              type: "array",
              maxItems: 64,
              uniqueItems: true,
              items: pluginDotted,
            },
            recordTypes: { type: "array", maxItems: 64, uniqueItems: true, items: pluginDotted },
            lineKinds: {
              type: "array",
              maxItems: 64,
              uniqueItems: true,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["key", "schema"],
                properties: {
                  key: pluginDotted,
                  schema: relativeFile,
                  printable: { type: "boolean" },
                  capability: capabilityNames,
                  version: text(PROVIDED_VERSION_PATTERN, 29),
                  itemRef: { enum: ["price", "text"] },
                  check: LINE_CHECK_SCHEMA,
                },
              },
            },
          },
        },
        grants: {
          type: "array",
          maxItems: 64,
          uniqueItems: true,
          items: {
            type: "object",
            if: { properties: { resource: { const: "core.file" } }, required: ["resource"] },
            // biome-ignore lint/suspicious/noThenProperty: JSON Schema conditional keyword.
            then: {
              type: "object",
              additionalProperties: false,
              required: ["resource", "op", "scope"],
              properties: {
                resource: { const: "core.file" },
                op: { enum: MANIFEST_OPS.filter((op) => op !== "link") },
                scope: { const: "own_plugin" },
              },
            },
            else: {
              type: "object",
              additionalProperties: false,
              required: ["resource", "op", "fields"],
              properties: {
                resource: dotted,
                op: operation,
                fields: { $ref: "#/$defs/fieldList" },
              },
            },
          },
        },
        export: { type: "boolean" },
        search: { type: "array", maxItems: 64, uniqueItems: true, items: dotted },
      },
    },
    documents: {
      type: "object",
      additionalProperties: false,
      properties: {
        orderDocument: text(ACTION_REF_PATTERN, MAX_NAME_LENGTH + 11),
        productionDocument: text(ACTION_REF_PATTERN, MAX_NAME_LENGTH + 11),
        supplierDocument: text(ACTION_REF_PATTERN, MAX_NAME_LENGTH + 11),
        technicalKinds: { type: "array", maxItems: 64, uniqueItems: true, items: dotted },
        purchaseFields: { type: "array", maxItems: 64, uniqueItems: true, items: text(SIMPLE, 64) },
        supplierRows: { type: "array", maxItems: 256, uniqueItems: true, items: consentText(256) },
        supplierSheet: text(ACTION_REF_PATTERN, MAX_NAME_LENGTH + 11),
        supplierNumbers: {
          type: "object",
          maxProperties: 64,
          propertyNames: consentText(120),
          additionalProperties: text("^[^<>\\x00-\\x1f]*$", 16, 0),
        },
      },
    },
    fiscalIdentifiers: { type: "array", maxItems: 16, uniqueItems: true, items: consentText(64) },
    actions: {
      type: "array",
      maxItems: 64,
      uniqueItems: true,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "version", "risk", "effects"],
        properties: {
          id: pluginDotted,
          version,
          risk: { enum: [...RISKS] },
          effects: {
            type: "array",
            maxItems: 64,
            uniqueItems: true,
            items: { enum: [...EFFECTS] },
          },
          record: {
            type: "object",
            additionalProperties: false,
            required: ["resource", "op", "key"],
            properties: {
              resource: pluginDotted,
              mcp: { const: true },
              op: { enum: ["create", "update", "undo", "read"] },
              key: text("^[a-z][a-z0-9_]{0,62}$", 63),
            },
          },
          mcp: mcpCardSchema,
          interactive: interactiveSchema,
          calls: {
            type: "array",
            maxItems: 64,
            uniqueItems: true,
            items: text(ACTION_REF_PATTERN, MAX_NAME_LENGTH + 11),
          },
        },
      },
    },
    events: {
      type: "object",
      additionalProperties: false,
      properties: {
        emits: {
          type: "array",
          maxItems: 64,
          uniqueItems: true,
          items: { ...event, properties: { ...event.properties, id: pluginDotted } },
        },
        subscribes: { type: "array", maxItems: 64, uniqueItems: true, items: event },
      },
    },
    ui: {
      type: "array",
      maxItems: 64,
      uniqueItems: true,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["slot", "kind", "view"],
        properties: {
          slot: VIEW_SLOT_SCHEMA,
          kind: { const: "declarative" },
          view: relativeFile,
          lineKind: dotted,
          content: VIEW_CONTENT_SCHEMA,
        },
      },
    },
    personalDocuments: personalDocumentsSchema,
    screens: screensSchema(text(ACTION_REF_PATTERN, MAX_NAME_LENGTH + 11)),
    imports: importsSchema(pluginDotted, text(ACTION_REF_PATTERN, MAX_NAME_LENGTH + 11)),
    connectors: {
      type: "array",
      maxItems: 32,
      uniqueItems: true,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "baseUrl", "methods", "paths", "secretRef", "maxBodyKb"],
        properties: {
          id: simple,
          baseUrl: text(CONNECTOR_URL, 300),
          methods: {
            type: "array",
            minItems: 1,
            maxItems: METHODS.length,
            uniqueItems: true,
            items: { enum: [...METHODS] },
          },
          paths: {
            type: "array",
            minItems: 1,
            maxItems: MAX_CONNECTOR_PATHS,
            uniqueItems: true,
            items: text(CONNECTOR_PATH, MAX_NAME_LENGTH),
          },
          secretRef: simple,
          responses: {
            type: "array",
            minItems: 1,
            maxItems: 32,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["action", "method", "path", "purpose", "kind", "maxBytes"],
              properties: {
                action: simple,
                method: { enum: [...METHODS] },
                path: text(CONNECTOR_PATH, MAX_NAME_LENGTH),
                purpose: anchorKey,
                kind: { enum: ["asset", "json"] },
                maxBytes: { type: "integer", minimum: 1, maximum: 8388608 },
                schema: responseSchema,
                mediaTypes: {
                  type: "array",
                  minItems: 1,
                  maxItems: 16,
                  uniqueItems: true,
                  items: text("^[A-Za-z0-9][A-Za-z0-9.+_-]*/[A-Za-z0-9][A-Za-z0-9.+_-]*$", 100),
                },
                extension: text("^[a-z0-9]+$", 10),
              },
            },
          },
          inbound: { type: "array", minItems: 1, maxItems: 32, uniqueItems: true, items: simple },
          maxBodyKb: { type: "integer", minimum: 1, maximum: 1024 },
        },
      },
    },
    sequenceTriggers: {
      type: "array",
      minItems: 1,
      maxItems: 64,
      uniqueItems: true,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["triggerKind"],
        properties: {
          triggerKind: { enum: ["before_appointment", "after_activity"] },
          triggerFilter: {
            type: "object",
            additionalProperties: false,
            properties: {
              kind: { enum: ANCHOR_KINDS },
              plugin: text(PLUGIN_ID.source, MAX_NAME_LENGTH),
              type: anchorKey,
              line: anchorKey,
              outcome: anchorKey,
            },
          },
        },
      },
    },
    jobs: {
      type: "array",
      maxItems: 32,
      uniqueItems: true,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "schedule", "timezone", "misfire"],
        properties: {
          id: simple,
          schedule: text(SCHEDULE, 13),
          timezone: {
            description: `Site time or a name or backward link from IANA tzdata ${TZDATA_VERSION}.`,
            enum: MANIFEST_TIME_ZONES,
          },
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
  $defs: { fieldList, ...interactiveDefs },
} as const);

export const PERSON_EXPORT_FILE_SCHEMA = freezeTree(
  personExportFileSchema(pluginDotted, erasurePath),
);

export function freezeTree<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeTree(child);
    Object.freeze(value);
  }
  return value;
}
