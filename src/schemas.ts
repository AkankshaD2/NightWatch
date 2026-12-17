export const PRIORITIES = ["critical", "high", "normal", "low"] as const;
export type Priority = (typeof PRIORITIES)[number];

export const SUPPORT_CATEGORIES = [
  "account_access",
  "billing",
  "payments",
  "service_outage",
  "technical_issue",
  "delivery",
  "privacy",
  "general"
] as const;
export type SupportCategory = (typeof SUPPORT_CATEGORIES)[number];

export const REVIEW_STATUSES = ["pending_review", "approved", "rejected"] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];
export type FinalReviewStatus = Exclude<ReviewStatus, "pending_review">;
export type MessageChannel = "email" | "chat" | "web_form";

export interface SupportMessage {
  id: string;
  receivedAt: string;
  customerRef: string;
  channel: MessageChannel;
  subject: string;
  body: string;
}

export interface KnowledgeBaseArticle {
  id: string;
  title: string;
  category: SupportCategory;
  summary: string;
  body: string;
  keywords: string[];
}

export interface TriageResult {
  messageId: string;
  priority: Priority;
  category: SupportCategory;
  rationale: string;
  duplicateGroupId?: string;
  articleIds: string[];
}

export interface DuplicateGroup {
  id: string;
  messageIds: [string, string, ...string[]];
  representativeMessageId: string;
  matchReason: string;
}

export interface ReviewDecision {
  status: FinalReviewStatus;
  reviewerRef: string;
  decidedAt: string;
  note?: string;
}

/** Local draft state only; this type grants no permission to create an external ticket. */
export interface TicketDraft {
  id: string;
  sourceMessageIds: string[];
  title: string;
  summary: string;
  priority: Priority;
  category: SupportCategory;
  articleIds: string[];
  reviewStatus: ReviewStatus;
  review?: ReviewDecision;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function readString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value;
}

function readStringList(value: unknown, field: string, minimum = 0): string[] {
  if (!Array.isArray(value) || value.length < minimum) {
    throw new TypeError(`${field} must be an array with at least ${minimum} item(s)`);
  }
  return value.map((item, index) => readString(item, `${field}[${index}]`));
}

function readEnum<const T extends readonly string[]>(
  value: unknown,
  allowed: T,
  field: string
): T[number] {
  if (typeof value !== "string" || !allowed.some((candidate) => candidate === value)) {
    throw new TypeError(`${field} has an unsupported value`);
  }
  return value as T[number];
}

function readTimestamp(value: unknown, field: string): string {
  const timestamp = readString(value, field);
  if (Number.isNaN(Date.parse(timestamp))) {
    throw new TypeError(`${field} must be a valid date-time`);
  }
  return timestamp;
}

function assertUnique(values: readonly string[], field: string): void {
  if (new Set(values).size !== values.length) {
    throw new TypeError(`${field} must not contain duplicate values`);
  }
}

export function isPriority(value: unknown): value is Priority {
  return typeof value === "string" && PRIORITIES.some((item) => item === value);
}

export function isSupportCategory(value: unknown): value is SupportCategory {
  return typeof value === "string" && SUPPORT_CATEGORIES.some((item) => item === value);
}

export function isReviewStatus(value: unknown): value is ReviewStatus {
  return typeof value === "string" && REVIEW_STATUSES.some((item) => item === value);
}

export function parseSupportMessage(value: unknown): SupportMessage {
  const record = asRecord(value, "support message");
  return {
    id: readString(record.id, "id"),
    receivedAt: readTimestamp(record.receivedAt, "receivedAt"),
    customerRef: readString(record.customerRef, "customerRef"),
    channel: readEnum(record.channel, ["email", "chat", "web_form"] as const, "channel"),
    subject: readString(record.subject, "subject"),
    body: readString(record.body, "body")
  };
}

export function parseSupportMessages(value: unknown): SupportMessage[] {
  if (!Array.isArray(value)) throw new TypeError("messages must be an array");
  const messages = value.map(parseSupportMessage);
  assertUnique(messages.map((message) => message.id), "message ids");
  return messages;
}

export function parseKnowledgeBaseArticle(value: unknown): KnowledgeBaseArticle {
  const record = asRecord(value, "knowledge-base article");
  return {
    id: readString(record.id, "id"),
    title: readString(record.title, "title"),
    category: readEnum(record.category, SUPPORT_CATEGORIES, "category"),
    summary: readString(record.summary, "summary"),
    body: readString(record.body, "body"),
    keywords: readStringList(record.keywords, "keywords", 1)
  };
}

export function parseKnowledgeBase(value: unknown): KnowledgeBaseArticle[] {
  if (!Array.isArray(value)) throw new TypeError("knowledge base must be an array");
  const articles = value.map(parseKnowledgeBaseArticle);
  assertUnique(articles.map((article) => article.id), "article ids");
  return articles;
}

export function parseDuplicateGroup(value: unknown): DuplicateGroup {
  const record = asRecord(value, "duplicate group");
  const messageIds = readStringList(record.messageIds, "messageIds", 2);
  assertUnique(messageIds, "messageIds");
  const representativeMessageId = readString(record.representativeMessageId, "representativeMessageId");
  if (!messageIds.includes(representativeMessageId)) {
    throw new TypeError("representativeMessageId must be a member of messageIds");
  }
  return {
    id: readString(record.id, "id"),
    messageIds: messageIds as [string, string, ...string[]],
    representativeMessageId,
    matchReason: readString(record.matchReason, "matchReason")
  };
}

function parseReviewDecision(value: unknown): ReviewDecision {
  const record = asRecord(value, "review decision");
  const status = readEnum(record.status, REVIEW_STATUSES, "review.status");
  if (status === "pending_review") throw new TypeError("review decision must be approved or rejected");
  const note = record.note === undefined ? undefined : readString(record.note, "review.note");
  return {
    status,
    reviewerRef: readString(record.reviewerRef, "review.reviewerRef"),
    decidedAt: readTimestamp(record.decidedAt, "review.decidedAt"),
    ...(note === undefined ? {} : { note })
  };
}

export function parseTicketDraft(value: unknown): TicketDraft {
  const record = asRecord(value, "ticket draft");
  const reviewStatus = readEnum(record.reviewStatus, REVIEW_STATUSES, "reviewStatus");
  const review = record.review === undefined ? undefined : parseReviewDecision(record.review);
  if (reviewStatus === "pending_review" && review !== undefined) {
    throw new TypeError("pending drafts must not include a review decision");
  }
  if (reviewStatus !== "pending_review" && review?.status !== reviewStatus) {
    throw new TypeError("approved or rejected drafts must include a matching review decision");
  }
  const sourceMessageIds = readStringList(record.sourceMessageIds, "sourceMessageIds", 1);
  const articleIds = readStringList(record.articleIds, "articleIds");
  assertUnique(sourceMessageIds, "sourceMessageIds");
  assertUnique(articleIds, "articleIds");
  return {
    id: readString(record.id, "id"),
    sourceMessageIds,
    title: readString(record.title, "title"),
    summary: readString(record.summary, "summary"),
    priority: readEnum(record.priority, PRIORITIES, "priority"),
    category: readEnum(record.category, SUPPORT_CATEGORIES, "category"),
    articleIds,
    reviewStatus,
    ...(review === undefined ? {} : { review })
  };
}
