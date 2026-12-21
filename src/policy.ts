
import { PILOT_ISSUE, PROJECT } from "./config.js";
import type { SonarHotspot, SonarIssue } from "./sonarqube.js";
import { isOpenSonarIssue } from "./sonarqube.js";

export type EligibilityReason =
  | "eligible_pilot_exception"
  | "eligible_non_reliability"
  | "security_vulnerability"
  | "security_hotspot"
  | "reliability_default_deny"
  | "outside_pilot_scope"
  | "issue_not_open"
  | "unknown_classification"
  | "wrong_project";

export interface EligibilityDecision {
  readonly issueKey: string;
  readonly eligible: boolean;
  readonly reason: EligibilityReason;
}

export function evaluateIssueEligibility(
  issue: SonarIssue,
  hotspots: readonly SonarHotspot[],
  projectKey = PROJECT.key
): EligibilityDecision {
  if (issue.projectKey !== projectKey) {
    return {
      issueKey: issue.key,
      eligible: false,
      reason: "wrong_project"
    };
  }

  if (
    issue.type === "VULNERABILITY" ||
    issue.type === "SECURITY_HOTSPOT" ||
    issue.softwareQualities.includes("SECURITY") ||
    issue.securityCategory
  ) {
    return {
      issueKey: issue.key,
      eligible: false,
      reason: "security_vulnerability"
    };
  }

  if (
    hotspots.some(
      (hotspot) =>
        hotspot.key === issue.key &&
        hotspot.projectKey === projectKey
    )
  ) {
    return {
      issueKey: issue.key,
      eligible: false,
      reason: "security_hotspot"
    };
  }

  if (!isOpenSonarIssue(issue)) {
    return {
      issueKey: issue.key,
      eligible: false,
      reason: "issue_not_open"
    };
  }

  if (issue.type === "UNKNOWN") {
    return {
      issueKey: issue.key,
      eligible: false,
      reason: "unknown_classification"
    };
  }

  // Every eligible finding must match the exact configured pilot.
  const exactPilot =
    issue.projectKey === PROJECT.key &&
    issue.key === PILOT_ISSUE.key &&
    issue.ruleKey === PILOT_ISSUE.rule &&
    issue.filePath === PILOT_ISSUE.file;

  if (!exactPilot) {
    return {
      issueKey: issue.key,
      eligible: false,
      reason: "outside_pilot_scope"
    };
  }

  const reliabilityFinding =
    issue.type === "BUG" ||
    issue.softwareQualities.includes("RELIABILITY");

  if (reliabilityFinding) {
    return {
      issueKey: issue.key,
      eligible: true,
      reason: "eligible_pilot_exception"
    };
  }

  return {
    issueKey: issue.key,
    eligible: true,
    reason: "eligible_non_reliability"
  };
}

export function choosePilotIssue(
  issues: readonly SonarIssue[],
  hotspots: readonly SonarHotspot[]
): {
  readonly issue: SonarIssue;
  readonly decision: EligibilityDecision;
} | null {
  const matches = issues.filter(
    (issue) => issue.key === PILOT_ISSUE.key
  );

  if (matches.length === 0) return null;

  if (matches.length !== 1) {
    throw new Error(
      "Sonar returned duplicate records for the pilot issue"
    );
  }

  const issue = matches[0];
  const decision = evaluateIssueEligibility(issue, hotspots);

  return decision.eligible
    ? { issue, decision }
    : null;
}
