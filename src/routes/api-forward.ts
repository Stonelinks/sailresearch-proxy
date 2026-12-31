/**
 * The three inference routes (chat-completions, messages, responses) share
 * one shape: parse/auth/window-resolve via parseRequest, run a cheap
 * API-surface-specific validation for friendlier client errors, then hand
 * off to the thin forwarder — or, on the flex window, to the background-job
 * emulation in services/flex.ts. A factory replaces the three former route
 * files that each carried a passthrough-vs-batching fork.
 */
import { log } from "../../shared/logger.ts";
import { openAIError } from "../errors.ts";
import { parseRequest } from "./parse-request.ts";
import { forwardToSail } from "../services/forward.ts";
import { resolvePresetModel } from "../services/preset-resolver.ts";
import { chatCompletionViaFlex, responseViaFlex } from "../services/flex.ts";
import type { FlexOpts } from "../services/flex.ts";
import type { ErrorFormat, SailPath } from "../services/forward.ts";
import { callerFor } from "../identity.ts";
import {
  emptyTokens,
  mergeUsage,
  observeResponse,
  usageRecorder,
} from "../services/usage.ts";
import type { PrismaClient } from "../generated/prisma/client.ts";

interface ForwardRouteOpts {
  db?: PrismaClient;
  /** Used in log prefixes — e.g. "chat-completions". */
  routeName: string;
  /** Sail endpoint path the request forwards to. */
  path: SailPath;
  /** Shape of the 502 body when the upstream fetch itself fails. */
  errorFormat: ErrorFormat;
  /** Optional body validation; returns an error Response to short-circuit. */
  validate?: (body: any) => Response | null;
  /**
   * Serves the request when it resolves to the flex window, which Sail only
   * accepts as background work. Return null to forward verbatim instead.
   */
  viaFlex?: (body: any, opts: FlexOpts) => Promise<Response> | null;
}

export function makeForwardHandler(opts: ForwardRouteOpts) {
  return async (req: Request): Promise<Response> => {
    const parsed = await parseRequest(req, { routeName: opts.routeName });
    if ("error" in parsed) return parsed.error;
    const { body, completionWindow, windowSource } = parsed.ok;
    let flexResult: { status: number; tokens: any } | undefined;
    const recorder = opts.db
      ? usageRecorder(
          opts.db,
          {
            caller: callerFor(req),
            route: opts.path,
            model: body.model ?? null,
            window: completionWindow,
          },
          req.signal,
        )
      : null;
    const recordResponse = (response: Response) =>
      recorder
        ? observeResponse(
            response,
            recorder,
            req.signal,
            () => flexResult?.status,
            () => flexResult?.tokens,
          )
        : response;

    const invalid = opts.validate?.(body);
    if (invalid) return recordResponse(invalid);

    log.debug(
      `[${opts.routeName}] model=${body.model} window=${completionWindow} source=${windowSource} stream=${body.stream === true}`,
    );

    const resolved = await resolvePresetModel(body);
    if (completionWindow === "flex" && opts.viaFlex) {
      const res = opts.viaFlex(resolved, {
        clientSignal: req.signal,
        logPrefix: opts.routeName,
        onResult(result) {
          flexResult = {
            status: result.ok ? 200 : result.status,
            tokens: emptyTokens(),
          };
          if (result.ok) mergeUsage(flexResult.tokens, result.data);
        },
      });
      if (res) return recordResponse(await res);
    }

    return recordResponse(
      await forwardToSail({
        path: opts.path,
        body: resolved,
        window: completionWindow,
        clientSignal: req.signal,
        errorFormat: opts.errorFormat,
        logPrefix: opts.routeName,
      }),
    );
  };
}

export const makeChatCompletionsHandler = (db?: PrismaClient) =>
  makeForwardHandler({
    routeName: "chat-completions",
    path: "/chat/completions",
    errorFormat: "openai",
    viaFlex: chatCompletionViaFlex,
    db,
  });

export const makeMessagesHandler = (db?: PrismaClient) =>
  makeForwardHandler({
    routeName: "messages",
    path: "/messages",
    errorFormat: "anthropic",
    validate(body) {
      if (
        !body.messages ||
        !Array.isArray(body.messages) ||
        body.messages.length === 0
      ) {
        return openAIError(
          400,
          "messages is required and must be a non-empty array",
          "invalid_request_error",
          "messages",
        );
      }
      return null;
    },
    db,
  });

export const makeResponsesHandler = (db?: PrismaClient) =>
  makeForwardHandler({
    routeName: "responses",
    path: "/responses",
    errorFormat: "openai",
    validate(body) {
      if (
        !body.input ||
        (Array.isArray(body.input) && body.input.length === 0)
      ) {
        return openAIError(
          400,
          "input is required and must be a non-empty array or string",
          "invalid_request_error",
          "input",
        );
      }
      return null;
    },
    // A client already asking for background mode gets Sail's 202 verbatim.
    viaFlex: (body, opts) =>
      body.background === true ? null : responseViaFlex(body, opts),
    db,
  });

export const handleChatCompletions = makeChatCompletionsHandler();
export const handleMessages = makeMessagesHandler();
export const handleResponses = makeResponsesHandler();
