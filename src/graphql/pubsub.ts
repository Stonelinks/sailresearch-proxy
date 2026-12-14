import { createPubSub } from "graphql-yoga";
import type { ModelResearchUpdatePayload } from "./research-tracker.ts";

/** In-process pub/sub for GraphQL subscriptions. */
export const pubsub = createPubSub<{
  modelResearchUpdated: [ModelResearchUpdatePayload];
}>();
