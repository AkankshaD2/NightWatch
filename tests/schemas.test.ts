import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  isPriority,
  isReviewStatus,
  isSupportCategory,
  parseDuplicateGroup,
  parseKnowledgeBase,
  parseSupportMessages,
  parseTicketDraft
} from "../src/schemas.js";

const messagesFixture = JSON.parse(
  readFileSync(new URL("../data/sample-messages.json", import.meta.url), "utf8")
) as unknown;
const knowledgeBaseFixture = JSON.parse(
  readFileSync(new URL("../data/knowledge-base.json", import.meta.url), "utf8")
) as unknown;

test("the 20 fictional support messages satisfy the input schema", () => {
  const messages = parseSupportMessages(messagesFixture);
  assert.equal(messages.length, 20);
  assert.equal(new Set(messages.map((message) => message.id)).size, 20);
  assert.ok(messages.every((message) => message.customerRef.startsWith("demo-customer-")));
});

test("the 8 fictional knowledge-base articles satisfy the local article schema", () => {
  const articles = parseKnowledgeBase(knowledgeBaseFixture);
  assert.equal(articles.length, 8);
  assert.equal(new Set(articles.map((article) => article.id)).size, 8);
});

test("schema enums constrain priority, category, and review status", () => {
  assert.equal(isPriority("critical"), true);
  assert.equal(isPriority("urgent-ish"), false);
  assert.equal(isSupportCategory("payments"), true);
  assert.equal(isSupportCategory("unlisted"), false);
  assert.equal(isReviewStatus("pending_review"), true);
  assert.equal(isReviewStatus("sent"), false);
});

test("duplicate groups require distinct messages and a representative member", () => {
  const group = parseDuplicateGroup({
    id: "dup-001",
    messageIds: ["msg-001", "msg-002"],
    representativeMessageId: "msg-001",
    matchReason: "Matching fictional sign-in issue"
  });
  assert.equal(group.messageIds.length, 2);
  assert.throws(
    () => parseDuplicateGroup({ ...group, representativeMessageId: "msg-003" }),
    /representativeMessageId/
  );
});

test("ticket drafts require a consistent review decision but create no external ticket", () => {
  const draft = {
    id: "draft-001",
    sourceMessageIds: ["msg-001"],
    title: "Fictional demo access issue",
    summary: "A local draft for human review.",
    priority: "high",
    category: "account_access",
    articleIds: ["kb-001"],
    reviewStatus: "pending_review"
  };
  assert.equal(parseTicketDraft(draft).reviewStatus, "pending_review");
  assert.throws(() => parseTicketDraft({ ...draft, reviewStatus: "approved" }), /matching review decision/);
  const approvedDraft = {
    ...draft,
    reviewStatus: "approved",
    review: {
      status: "approved",
      reviewerRef: "demo-reviewer-01",
      decidedAt: "2026-12-18T04:00:00Z"
    }
  };
  assert.equal(parseTicketDraft(approvedDraft).review?.status, "approved");
  const duplicateMessage = {
    id: "duplicate",
    receivedAt: "2026-12-18T04:00:00Z",
    customerRef: "demo-customer-021",
    channel: "email",
    subject: "Fictional duplicate",
    body: "A valid synthetic message used to check duplicate ids."
  };
  assert.throws(() => parseSupportMessages([duplicateMessage, duplicateMessage]), /message ids/);
});
