import type { FastifyReply } from "fastify";
import type { ProblemCode, ProblemDetails } from "@changeimpact/core/api";

export interface ProblemErrorField {
  path: string;
  message: string;
}

/** Send an application/problem+json response (ADR-033 §3). */
export function sendProblem(
  reply: FastifyReply,
  status: number,
  code: ProblemCode,
  title: string,
  detail: string,
  errors?: ProblemErrorField[],
): FastifyReply {
  const body: ProblemDetails = {
    type: "about:blank",
    title,
    status,
    detail,
    instance: reply.request.url,
    code,
    ...(errors !== undefined && errors.length > 0 ? { errors } : {}),
  };
  return reply
    .status(status)
    .header("content-type", "application/problem+json")
    .send(body);
}

export function unauthorized(reply: FastifyReply): FastifyReply {
  return sendProblem(
    reply,
    401,
    "unauthorized",
    "Unauthorized",
    "A valid bearer token is required.",
  );
}

export function forbidden(reply: FastifyReply): FastifyReply {
  return sendProblem(
    reply,
    403,
    "forbidden",
    "Forbidden",
    "The token does not carry the required scope.",
  );
}

export function notFound(reply: FastifyReply): FastifyReply {
  return sendProblem(reply, 404, "not_found", "Not Found", "Resource not found.");
}

export function validationFailed(
  reply: FastifyReply,
  detail: string,
  errors?: ProblemErrorField[],
): FastifyReply {
  return sendProblem(
    reply,
    400,
    "validation_failed",
    "Validation Failed",
    detail,
    errors,
  );
}
