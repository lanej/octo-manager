import { create, toJson } from "@bufbuild/protobuf";
import { record } from "../api/codec.js";
import { DomainCheckRecordSchema, type DomainCheckRecord } from "../gen/octomanager/v2/domain_pb.js";
import type { NotificationItem } from "../gen/octomanager/v2/notifications_pb.js";
import {
  EvidenceAssessmentSchema,
  CheckWatchState,
  FailureEvidenceSource,
  type EvidenceAssessment,
} from "../gen/octomanager/v2/tracking_pb.js";
import { failedCheckConclusion } from "../tracking/checks.js";

export function checkRow(check: DomainCheckRecord) {
  const row = record(toJson(DomainCheckRecordSchema, check));
  delete row["errorOutput"];
  const duration = Number(check.durationMs);
  if (Number.isSafeInteger(duration)) row["durationMs"] = duration;
  return row;
}

function failureRow(check: DomainCheckRecord, assessment: EvidenceAssessment | undefined) {
  const row = checkRow(check);
  if (
    assessment?.untrustedFailureExcerpt !== undefined &&
    assessment.failedCheckId === check.id &&
    assessment.headSha !== "" &&
    assessment.headSha === check.headSha
  ) {
    const errorOutput = assessment.untrustedFailureExcerpt;
    if (assessment.failureSource === FailureEvidenceSource.CHECK_ANNOTATION)
      return {
        ...row,
        errorSource: "check_annotation",
        errorOutput,
        ...(assessment.untrustedFailurePath === undefined ? {} : { path: assessment.untrustedFailurePath }),
        ...(assessment.failureLine === undefined ? {} : { line: assessment.failureLine }),
      };
    if (assessment.failureSource === undefined || assessment.failureSource === FailureEvidenceSource.JOB_LOG)
      return {
        ...row,
        errorSource: "job_log",
        errorOutput,
        ...(assessment.untrustedFailedStep === undefined ? {} : { failedStep: assessment.untrustedFailedStep }),
      };
  }
  return check.errorOutput === undefined
    ? { ...row, errorSource: "unavailable" }
    : { ...row, errorSource: "check_output", errorOutput: check.errorOutput };
}

export function failedCheckItem(item: NotificationItem) {
  if (!item.applicable || item.source.case !== "action") return undefined;
  const { action, assessment } = item.source.value;
  if (!action) return undefined;
  const { blocker } = action;
  let checks: Record<string, unknown>[];
  let head: string;
  if (blocker.case === "checkFailed") {
    const failure = blocker.value;
    head = failure.headSha;
    const captured = failure.check;
    const check =
      captured?.id === failure.sourceId && captured.headSha === head
        ? captured
        : create(DomainCheckRecordSchema, {
            id: failure.sourceId,
            name: failure.checkName,
            headSha: head,
            url: action.evidenceUrl,
          });
    checks = [failureRow(check, assessment)];
  } else if (
    blocker.case === "checkResults" &&
    blocker.value.state === CheckWatchState.COMPLETED &&
    blocker.value.checks.some((check) => failedCheckConclusion(check.conclusion ?? ""))
  ) {
    head = blocker.value.headSha;
    checks = blocker.value.checks.map((check) =>
      failedCheckConclusion(check.conclusion ?? "") ? failureRow(check, assessment) : checkRow(check),
    );
  } else return undefined;
  const advice = assessment === undefined ? undefined : record(toJson(EvidenceAssessmentSchema, assessment));
  if (advice) {
    delete advice["untrustedFailureExcerpt"];
    delete advice["untrustedFailedStep"];
    delete advice["failedCheckId"];
    delete advice["failureSource"];
    delete advice["untrustedFailurePath"];
    delete advice["failureLine"];
  }
  return {
    status: "failed",
    summary: item.summary,
    prUrl: item.prUrl,
    head,
    checks,
    actionId: action.id,
    itemId: item.id,
    acknowledgedAtMs: item.acknowledgedAtMs?.toString(),
    ...(advice === undefined ? {} : { assessment: advice }),
  };
}
