// SPDX-License-Identifier: AGPL-3.0-only
// Conversation sequences, wait-time rules, and unanswered-message alerts (S94).
// Uses the S83 channel contract (including SimulatedChannelAdapter), enforces
// stop-on-reply, resume-from-next-step, missing-channel refusal, idempotent
// step client keys, and text-free operator alerts.

import { isSequenceTriggerFilter, type SequenceTriggerFilter } from "@weft/plugin-manifest";
import {
  type ChannelAdapter,
  type ChannelKind,
  isChannelKind,
  normalizeLineKey,
} from "./channel.ts";
import { buildServiceAlert, type ServiceAlert, type ThreadSummary } from "./threads.ts";

export const SEQUENCE_TRIGGERS = Object.freeze([
  "manual",
  "after_activity",
  "before_appointment",
] as const);
export type SequenceTrigger = (typeof SEQUENCE_TRIGGERS)[number];

export const ENROLLMENT_STATES = Object.freeze([
  "active",
  "paused",
  "completed",
  "stopped_reply",
  "stopped_channel",
  "stopped_manual",
  "stopped_access",
  "stopped_activity",
  "stopped_duplicate",
] as const);
export type EnrollmentState = (typeof ENROLLMENT_STATES)[number];

export const STOP_REASONS = Object.freeze([
  "activity_cancelled",
  "appointment_cancelled",
  "appointment_unscheduled",
  "activity_completed",
  "activity_reopened",
  "contact_not_visible",
  "contact_merged",
  "filter_mismatch",
  "appointment_passed",
  "steps_expired",
  "duplicate_enrollment",
] as const);
export type EnrollmentStopReason = (typeof STOP_REASONS)[number];

/** Default wait threshold (minutes) before alerting an operator of an unanswered thread. */
export const DEFAULT_UNANSWERED_MINUTES = 10;

const SLUG_PATTERN = /^[a-z][a-z0-9_-]{1,63}$/;
const UTC_CLOCK_PATTERN = /^([01]\d|2[0-3]):[0-5]\dZ$/;
const LOCAL_CLOCK_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const MAX_STEPS = 20;
const MAX_DELAY_MINUTES = 525_600; // 365 days

export class SequenceValidationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "SequenceValidationError";
    this.code = code;
  }
}

export interface SequenceStepInput {
  readonly stepOrder?: number;
  readonly delayMinutes: number;
  readonly body: string;
  readonly sendHourUtc?: string | null;
  readonly sendHourLocal?: string | null;
}

export interface SequenceStep {
  readonly stepOrder: number;
  readonly delayMinutes: number;
  readonly body: string;
  readonly sendHourUtc: string | null;
  readonly sendHourLocal: string | null;
}

export interface SequenceDefinitionInput {
  readonly slug: string;
  readonly name: string;
  readonly triggerFilter?: SequenceTriggerFilter;
  readonly triggerKind?: SequenceTrigger;
  readonly channelKind: ChannelKind;
  readonly lineKey: string;
  readonly steps: readonly SequenceStepInput[];
  readonly active?: boolean;
}

export interface SequenceDefinition {
  readonly id?: string;
  readonly slug: string;
  readonly name: string;
  readonly triggerFilter?: SequenceTriggerFilter;
  readonly triggerKind: SequenceTrigger;
  readonly channelKind: ChannelKind;
  readonly lineKey: string;
  readonly steps: readonly SequenceStep[];
  readonly active: boolean;
}

export interface SequenceEnrollmentState {
  readonly id: string;
  readonly sequenceId: string;
  readonly contactId: string;
  readonly threadId: string | null;
  readonly channelKind: ChannelKind;
  readonly lineKey: string;
  readonly state: EnrollmentState;
  readonly currentStep: number;
  readonly nextDueAt: string | null;
  readonly lastSentAt: string | null;
  readonly lastError: string | null;
  readonly uncertainStep: number | null;
  readonly enrolledAt: string;
}

export interface UnansweredAlertCandidate {
  readonly threadId: string;
  readonly alert: ServiceAlert;
  readonly waitMinutes: number;
  readonly lastMessageAt: string;
}

export function isSequenceTrigger(value: unknown): value is SequenceTrigger {
  return typeof value === "string" && (SEQUENCE_TRIGGERS as readonly string[]).includes(value);
}

export function isEnrollmentState(value: unknown): value is EnrollmentState {
  return typeof value === "string" && (ENROLLMENT_STATES as readonly string[]).includes(value);
}

export function isUtcClock(value: unknown): value is string {
  return typeof value === "string" && UTC_CLOCK_PATTERN.test(value);
}

export function isLocalClock(value: unknown): value is string {
  return typeof value === "string" && LOCAL_CLOCK_PATTERN.test(value);
}

export function validateSequenceInput(input: SequenceDefinitionInput): SequenceDefinition {
  const slug = typeof input.slug === "string" ? input.slug.trim().toLowerCase() : "";
  if (!SLUG_PATTERN.test(slug)) {
    throw new SequenceValidationError(
      "invalid_slug",
      "Sequence slug must be 2..64 lowercase letters, digits, _ or -.",
    );
  }
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (name.length === 0 || name.length > 120) {
    throw new SequenceValidationError("invalid_name", "Sequence name must be 1..120 characters.");
  }
  const triggerKind = input.triggerKind ?? "manual";
  if (
    input.triggerFilter !== undefined &&
    !isSequenceTriggerFilter(triggerKind, input.triggerFilter)
  ) {
    throw new SequenceValidationError("invalid_trigger", "Invalid temporal trigger filter.");
  }
  if (!isSequenceTrigger(triggerKind)) {
    throw new SequenceValidationError("invalid_trigger", "Unsupported sequence trigger kind.");
  }
  if (!isChannelKind(input.channelKind)) {
    throw new SequenceValidationError("invalid_channel", "Unsupported channel kind.");
  }
  let lineKey: string;
  try {
    lineKey = normalizeLineKey(input.lineKey);
  } catch {
    throw new SequenceValidationError("invalid_line_key", "Invalid channel line key.");
  }
  if (!Array.isArray(input.steps) || input.steps.length === 0 || input.steps.length > MAX_STEPS) {
    throw new SequenceValidationError(
      "invalid_steps",
      `Sequence must define between 1 and ${MAX_STEPS} steps.`,
    );
  }
  const steps: SequenceStep[] = input.steps.map((raw, idx) => {
    const stepOrder = raw.stepOrder ?? idx + 1;
    if (stepOrder !== idx + 1) {
      throw new SequenceValidationError(
        "invalid_step_order",
        "Sequence steps must be numbered sequentially starting at 1.",
      );
    }
    const minDelay = triggerKind === "before_appointment" ? -MAX_DELAY_MINUTES : 0;
    const maxDelay = triggerKind === "before_appointment" ? 0 : MAX_DELAY_MINUTES;
    if (
      !Number.isSafeInteger(raw.delayMinutes) ||
      raw.delayMinutes < minDelay ||
      raw.delayMinutes > maxDelay
    ) {
      throw new SequenceValidationError(
        "invalid_delay",
        `Step delayMinutes must be an integer between ${minDelay} and ${maxDelay}.`,
      );
    }
    const body = typeof raw.body === "string" ? raw.body.trim() : "";
    if (body.length === 0 || body.length > 4000) {
      throw new SequenceValidationError(
        "invalid_step_body",
        "Each step body must be 1..4000 characters.",
      );
    }
    const rawHourUtc = raw.sendHourUtc ?? null;
    const sendHourUtc = rawHourUtc === null || rawHourUtc === "" ? null : rawHourUtc.trim();
    if (sendHourUtc !== null && !isUtcClock(sendHourUtc)) {
      throw new SequenceValidationError(
        "invalid_send_hour",
        "sendHourUtc must use HH:MMZ UTC format (for example 09:00Z or 16:00Z).",
      );
    }
    const rawHourLocal = raw.sendHourLocal ?? null;
    const sendHourLocal = rawHourLocal === null || rawHourLocal === "" ? null : rawHourLocal.trim();
    if (sendHourLocal !== null && !isLocalClock(sendHourLocal)) {
      throw new SequenceValidationError(
        "invalid_send_hour",
        "sendHourLocal must use HH:MM format in the team time zone (for example 09:00 or 16:00).",
      );
    }
    if (sendHourUtc !== null && sendHourLocal !== null) {
      throw new SequenceValidationError(
        "invalid_send_hour",
        "A step cannot specify both sendHourUtc and sendHourLocal.",
      );
    }
    return Object.freeze({
      stepOrder,
      delayMinutes: raw.delayMinutes,
      body,
      sendHourUtc,
      sendHourLocal,
    });
  });

  return Object.freeze({
    slug,
    name,
    triggerKind,
    ...(input.triggerFilter ? { triggerFilter: Object.freeze({ ...input.triggerFilter }) } : {}),
    channelKind: input.channelKind,
    lineKey,
    steps: Object.freeze(steps),
    active: input.active ?? true,
  });
}

/**
 * Computes the UTC due timestamp for the next sequence step.
 * Adds delayMinutes to baseIso; when sendHourUtc is provided (e.g. "09:00Z" or
 * "16:00Z"), aligns to that UTC wall clock at or after the delayed instant so
 * local time zones and DST transitions never shift the schedule.
 */
export function computeNextStepDueAt(
  baseIso: string,
  delayMinutes: number,
  sendHourUtc: string | null = null,
): string {
  const baseMs = Date.parse(baseIso);
  if (!Number.isFinite(baseMs)) {
    throw new SequenceValidationError("invalid_timestamp", "Base timestamp must be valid ISO.");
  }
  if (!Number.isSafeInteger(delayMinutes) || delayMinutes < 0 || delayMinutes > MAX_DELAY_MINUTES) {
    throw new SequenceValidationError("invalid_delay", "Invalid delayMinutes.");
  }
  const delayed = new Date(baseMs + delayMinutes * 60_000);
  if (sendHourUtc === null) return delayed.toISOString();
  if (!isUtcClock(sendHourUtc)) {
    throw new SequenceValidationError("invalid_send_hour", "Invalid sendHourUtc.");
  }
  const hour = Number(sendHourUtc.slice(0, 2));
  const minute = Number(sendHourUtc.slice(3, 5));
  const candidate = new Date(
    Date.UTC(
      delayed.getUTCFullYear(),
      delayed.getUTCMonth(),
      delayed.getUTCDate(),
      hour,
      minute,
      0,
      0,
    ),
  );
  if (candidate.getTime() < delayed.getTime()) {
    candidate.setUTCDate(candidate.getUTCDate() + 1);
  }
  return candidate.toISOString();
}

function wallPartsInZone(
  instantMs: number,
  timeZone: string,
): { year: number; month: number; day: number; hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(instantMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour"),
    minute: get("minute"),
  };
}

function zoneOffsetMs(instantMs: number, timeZone: string): number {
  const p = wallPartsInZone(instantMs, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0);
  // Truncate instantMs to minute for exact offset comparison.
  const minuteMs = Math.floor(instantMs / 60_000) * 60_000;
  return asUtc - minuteMs;
}

/**
 * Computes the due timestamp in the team IANA time zone (never UTC unless the
 * team time zone is UTC).
 * - direction "before": latest occurrence of sendHourLocal <= delayed instant.
 * - direction "after": earliest occurrence of sendHourLocal >= delayed instant.
 * Handles DST spring-forward gaps and fall-back repeated hours identically to
 * weft.conversation_sequence_due in PostgreSQL.
 */
export function computeStepDueAtLocal(
  baseIso: string,
  delayMinutes: number,
  sendHourLocal: string | null,
  timeZone: string,
  direction: "before" | "after",
): string {
  const baseMs = Date.parse(baseIso);
  if (!Number.isFinite(baseMs)) {
    throw new SequenceValidationError("invalid_timestamp", "Base timestamp must be valid ISO.");
  }
  const minDelay = direction === "before" ? -MAX_DELAY_MINUTES : 0;
  const maxDelay = direction === "before" ? 0 : MAX_DELAY_MINUTES;
  if (!Number.isSafeInteger(delayMinutes) || delayMinutes < minDelay || delayMinutes > maxDelay) {
    throw new SequenceValidationError("invalid_delay", "Invalid delayMinutes.");
  }
  const delayedMs = baseMs + delayMinutes * 60_000;
  if (sendHourLocal === null || sendHourLocal === "") {
    return new Date(delayedMs).toISOString();
  }
  if (!isLocalClock(sendHourLocal)) {
    throw new SequenceValidationError("invalid_send_hour", "Invalid sendHourLocal.");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new SequenceValidationError("invalid_time_zone", "Invalid IANA time zone.");
  }
  const targetHour = Number(sendHourLocal.slice(0, 2));
  const targetMinute = Number(sendHourLocal.slice(3, 5));
  const localDelayed = wallPartsInZone(delayedMs, timeZone);
  const candidateInstants = new Set<number>();

  for (let dayOffset = -2; dayOffset <= 2; dayOffset += 1) {
    const wallUtc = Date.UTC(
      localDelayed.year,
      localDelayed.month - 1,
      localDelayed.day + dayOffset,
      targetHour,
      targetMinute,
      0,
      0,
    );
    const wallDate = new Date(wallUtc);
    const wy = wallDate.getUTCFullYear();
    const wm = wallDate.getUTCMonth() + 1;
    const wd = wallDate.getUTCDate();

    const offsets = new Set<number>([
      zoneOffsetMs(wallUtc - 36 * 3_600_000, timeZone),
      zoneOffsetMs(wallUtc, timeZone),
      zoneOffsetMs(wallUtc + 36 * 3_600_000, timeZone),
    ]);
    for (const off of offsets) {
      const candidate = wallUtc - off;
      const check = wallPartsInZone(candidate, timeZone);
      if (
        check.year === wy &&
        check.month === wm &&
        check.day === wd &&
        check.hour === targetHour &&
        check.minute === targetMinute
      ) {
        candidateInstants.add(candidate);
      }
    }
  }

  let best: number | null = null;
  for (const inst of candidateInstants) {
    if (direction === "before") {
      if (inst <= delayedMs && (best === null || inst > best)) best = inst;
    } else if (inst >= delayedMs && (best === null || inst < best)) {
      best = inst;
    }
  }
  if (best === null) {
    throw new SequenceValidationError("invalid_time_zone", "Could not resolve local send time.");
  }
  return new Date(best).toISOString();
}

/**
 * Deterministic idempotency key for a single sequence enrollment step so
 * network retries or concurrent workers never send the same step twice.
 */
export function sequenceStepClientKey(enrollmentId: string, stepOrder: number): string {
  const cleanId = enrollmentId.trim();
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(cleanId)) {
    throw new SequenceValidationError("invalid_enrollment_id", "Invalid enrollment id.");
  }
  if (!Number.isSafeInteger(stepOrder) || stepOrder < 1 || stepOrder > MAX_STEPS) {
    throw new SequenceValidationError("invalid_step_order", "Invalid step order.");
  }
  return `seq:${cleanId}:step:${stepOrder}`;
}

/**
 * Evaluates open threads awaiting a reply past thresholdMinutes (default 10)
 * and emits at most one text-free operator alert per wait period.
 */
export function evaluateUnansweredWaits(
  threads: readonly Pick<ThreadSummary, "id" | "state" | "awaitingReply" | "lastMessageAt">[],
  nowIso: string,
  thresholdMinutes = DEFAULT_UNANSWERED_MINUTES,
  alertedForMessageAt: ReadonlyMap<string, string> = new Map(),
): UnansweredAlertCandidate[] {
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) {
    throw new SequenceValidationError("invalid_timestamp", "nowIso must be valid ISO.");
  }
  if (
    !Number.isSafeInteger(thresholdMinutes) ||
    thresholdMinutes < 1 ||
    thresholdMinutes > 10_080
  ) {
    throw new SequenceValidationError("invalid_threshold", "Invalid unanswered threshold.");
  }
  const out: UnansweredAlertCandidate[] = [];
  for (const thread of threads) {
    if (thread.state !== "open" || !thread.awaitingReply) continue;
    const lastMs = Date.parse(thread.lastMessageAt);
    if (!Number.isFinite(lastMs)) continue;
    const waitMinutes = Math.floor((nowMs - lastMs) / 60_000);
    if (waitMinutes < thresholdMinutes) continue;
    const prevAlerted = alertedForMessageAt.get(thread.id);
    if (prevAlerted !== undefined && Date.parse(prevAlerted) >= lastMs) {
      continue;
    }
    out.push(
      Object.freeze({
        threadId: thread.id,
        alert: buildServiceAlert(thread.id, 1),
        waitMinutes,
        lastMessageAt: thread.lastMessageAt,
      }),
    );
  }
  return out;
}

export interface SimulatedSequenceRunOutcome {
  readonly enrollmentId: string;
  readonly outcome:
    | "sent"
    | "stopped_reply"
    | "channel_missing"
    | "uncertain_blocked"
    | "completed";
  readonly stepOrder?: number;
  readonly externalId?: string | null;
}

/**
 * In-memory deterministic sequence runner backed by S83 ChannelAdapter
 * instances. Used by unit tests to verify simulated channel delivery,
 * pause/resume from next step, stop-on-reply, missing-channel refusal, and
 * text-free operator alerts.
 */
export class SimulatedSequenceRunner {
  private readonly definitions = new Map<string, SequenceDefinition>();
  private readonly enrollments = new Map<string, SequenceEnrollmentState>();
  private readonly lastInboundByContact = new Map<string, string>();
  private readonly alertedWaitByThread = new Map<string, string>();
  private nextId = 0;

  registerSequence(input: SequenceDefinitionInput): SequenceDefinition {
    const validated = validateSequenceInput(input);
    const id = `seq_${++this.nextId}`;
    const stored: SequenceDefinition = Object.freeze({ ...validated, id });
    this.definitions.set(id, stored);
    return stored;
  }

  enroll(input: {
    sequenceId: string;
    contactId: string;
    threadId?: string | null;
    nowIso: string;
  }): SequenceEnrollmentState {
    const def = this.definitions.get(input.sequenceId);
    if (!def) throw new SequenceValidationError("unknown_sequence", "Sequence not found.");
    const first = def.steps[0];
    if (!first) throw new SequenceValidationError("invalid_steps", "Sequence has no steps.");
    const id = `enr_${++this.nextId}`;
    const nextDueAt = computeNextStepDueAt(input.nowIso, first.delayMinutes, first.sendHourUtc);
    const enrollment: SequenceEnrollmentState = Object.freeze({
      id,
      sequenceId: input.sequenceId,
      contactId: input.contactId,
      threadId: input.threadId ?? null,
      channelKind: def.channelKind,
      lineKey: def.lineKey,
      state: "active",
      currentStep: 1,
      nextDueAt,
      lastSentAt: null,
      lastError: null,
      uncertainStep: null,
      enrolledAt: input.nowIso,
    });
    this.enrollments.set(id, enrollment);
    return enrollment;
  }

  pause(enrollmentId: string): SequenceEnrollmentState {
    const current = this.enrollments.get(enrollmentId);
    if (!current || current.state !== "active") {
      throw new SequenceValidationError("cannot_pause", "Enrollment is not active.");
    }
    const next: SequenceEnrollmentState = Object.freeze({ ...current, state: "paused" });
    this.enrollments.set(enrollmentId, next);
    return next;
  }

  resume(enrollmentId: string, nowIso: string): SequenceEnrollmentState {
    const current = this.enrollments.get(enrollmentId);
    if (!current || (current.state !== "paused" && current.state !== "stopped_channel")) {
      throw new SequenceValidationError("cannot_resume", "Enrollment cannot be resumed.");
    }
    const def = this.definitions.get(current.sequenceId);
    const step = def?.steps[current.currentStep - 1];
    if (!def || !step) {
      throw new SequenceValidationError("invalid_steps", "Next step does not exist.");
    }
    const nextDueAt = computeNextStepDueAt(nowIso, step.delayMinutes, step.sendHourUtc);
    const next: SequenceEnrollmentState = Object.freeze({
      ...current,
      state: "active",
      nextDueAt,
      lastError: null,
    });
    this.enrollments.set(enrollmentId, next);
    return next;
  }

  /**
   * Records an inbound reply and immediately stops all active or paused
   * enrollments for the same contact or thread.
   */
  recordInboundReply(input: {
    contactId: string;
    threadId?: string | null;
    atIso: string;
  }): string[] {
    const prev = this.lastInboundByContact.get(input.contactId);
    if (!prev || Date.parse(input.atIso) >= Date.parse(prev)) {
      this.lastInboundByContact.set(input.contactId, input.atIso);
    }
    const stopped: string[] = [];
    for (const [id, enr] of this.enrollments.entries()) {
      if (enr.state !== "active" && enr.state !== "paused") continue;
      const sameContact = enr.contactId === input.contactId;
      const sameThread = input.threadId != null && enr.threadId === input.threadId;
      if (sameContact || sameThread) {
        this.enrollments.set(
          id,
          Object.freeze({ ...enr, state: "stopped_reply", nextDueAt: null }),
        );
        stopped.push(id);
      }
    }
    return stopped;
  }

  async runDue(
    nowIso: string,
    channels: readonly ChannelAdapter[],
  ): Promise<SimulatedSequenceRunOutcome[]> {
    const nowMs = Date.parse(nowIso);
    const channelMap = new Map<string, ChannelAdapter>();
    for (const ch of channels) {
      channelMap.set(`${ch.identity.kind}:${ch.identity.lineKey}`, ch);
    }
    const results: SimulatedSequenceRunOutcome[] = [];
    for (const [id, enr] of this.enrollments.entries()) {
      if (enr.state !== "active" || !enr.nextDueAt) continue;
      if (Date.parse(enr.nextDueAt) > nowMs) continue;
      if (enr.uncertainStep !== null) {
        results.push(Object.freeze({ enrollmentId: id, outcome: "uncertain_blocked" }));
        continue;
      }
      const lastInbound = this.lastInboundByContact.get(enr.contactId);
      const replyCutoff = enr.lastSentAt ?? enr.enrolledAt;
      if (lastInbound && Date.parse(lastInbound) >= Date.parse(replyCutoff)) {
        this.enrollments.set(
          id,
          Object.freeze({ ...enr, state: "stopped_reply", nextDueAt: null }),
        );
        results.push(Object.freeze({ enrollmentId: id, outcome: "stopped_reply" }));
        continue;
      }
      const def = this.definitions.get(enr.sequenceId);
      const step = def?.steps[enr.currentStep - 1];
      if (!def || !step) {
        this.enrollments.set(id, Object.freeze({ ...enr, state: "completed", nextDueAt: null }));
        results.push(Object.freeze({ enrollmentId: id, outcome: "completed" }));
        continue;
      }
      const adapter = channelMap.get(`${enr.channelKind}:${enr.lineKey}`);
      if (!adapter) {
        this.enrollments.set(id, Object.freeze({ ...enr, lastError: "channel_missing" }));
        results.push(Object.freeze({ enrollmentId: id, outcome: "channel_missing" }));
        continue;
      }
      const sent = await adapter.send({
        threadId: enr.threadId ?? enr.contactId,
        clientKey: sequenceStepClientKey(enr.id, step.stepOrder),
        recipient: enr.contactId,
        body: step.body,
      });
      const nextStep = def.steps[enr.currentStep];
      if (nextStep) {
        const nextDueAt = computeNextStepDueAt(nowIso, nextStep.delayMinutes, nextStep.sendHourUtc);
        this.enrollments.set(
          id,
          Object.freeze({
            ...enr,
            currentStep: nextStep.stepOrder,
            nextDueAt,
            lastSentAt: nowIso,
            lastError: null,
          }),
        );
      } else {
        this.enrollments.set(
          id,
          Object.freeze({
            ...enr,
            state: "completed",
            nextDueAt: null,
            lastSentAt: nowIso,
            lastError: null,
          }),
        );
      }
      results.push(
        Object.freeze({
          enrollmentId: id,
          outcome: "sent",
          stepOrder: step.stepOrder,
          externalId: sent.externalId,
        }),
      );
    }
    return results;
  }

  checkUnanswered(
    threads: readonly Pick<ThreadSummary, "id" | "state" | "awaitingReply" | "lastMessageAt">[],
    nowIso: string,
    thresholdMinutes = DEFAULT_UNANSWERED_MINUTES,
  ): UnansweredAlertCandidate[] {
    const candidates = evaluateUnansweredWaits(
      threads,
      nowIso,
      thresholdMinutes,
      this.alertedWaitByThread,
    );
    for (const c of candidates) {
      this.alertedWaitByThread.set(c.threadId, c.lastMessageAt);
    }
    return candidates;
  }

  getEnrollment(enrollmentId: string): SequenceEnrollmentState | undefined {
    return this.enrollments.get(enrollmentId);
  }
}
