import { createYoga } from "graphql-yoga";
import type { PrismaClient } from "../generated/prisma/client.ts";
import { schema } from "./schema.ts";
import { pubsub } from "./pubsub.ts";
import type { Context } from "./builder.ts";
import { callerFor } from "../identity.ts";

export function createGraphQLYoga(prisma: PrismaClient) {
  return createYoga<Record<string, never>, Context>({
    schema,
    graphqlEndpoint: "/graphql",
    context: ({ request }) => ({ prisma, pubsub, caller: callerFor(request) }),
    graphiql: { subscriptionsProtocol: "WS" },
    landingPage: false,
    logging: "warn",
  });
}
