import { toJson } from "@bufbuild/protobuf";
import { DomainReceiptTargetMethod } from "../gen/octomanager/v2/domain_pb.js";
import { record } from "../api/codec.js";
import {
  ReadNotificationMessageResponseSchema,
  NotificationMessageSchema,
  NotificationItemSchema,
  type ReadNotificationMessageResponse,
} from "../gen/octomanager/v2/notifications_pb.js";

const bookkeeping = new Set([
  "recipientAgentId",
  "ownerAgentId",
  "openedObservationId",
  "sourceKey",
  "createdAtMs",
  "updatedAtMs",
  "progressAtMs",
  "history",
  "untrustedEvidence",
  "profile",
]);

function strip(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    return items.map(strip);
  }
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !bookkeeping.has(key))
      .map(([key, item]) => [key, strip(item)]),
  );
}

export function readOutput(response: ReadNotificationMessageResponse, agent: boolean, mergeCommand?: string): unknown {
  const json = record(toJson(ReadNotificationMessageResponseSchema, response));
  if (response.message !== undefined)
    json["message"] = {
      ...record(toJson(NotificationMessageSchema, response.message)),
      items: response.message.items.map((item) => ({
        ...record(toJson(NotificationItemSchema, item)),
        applicable: item.applicable,
      })),
    };
  const offer = response.readyOffer;
  if (offer === undefined) return agent ? strip(json) : json;
  const { readyOffer, ...details } = json;
  const knownMethods: Partial<Record<DomainReceiptTargetMethod, string>> = {
    [DomainReceiptTargetMethod.SQUASH]: "squash",
    [DomainReceiptTargetMethod.MERGE]: "merge",
    [DomainReceiptTargetMethod.REBASE]: "rebase",
  };
  const method = knownMethods[offer.method];
  const output = {
    readyOffer: method === undefined ? readyOffer : { ...record(readyOffer), method, mergeCommand },
    ...details,
  };
  return agent ? strip(output) : output;
}
