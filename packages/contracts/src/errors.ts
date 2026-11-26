/**
 * The domain errors as the HTTP API declares them: each annotated with its status, so it keeps its
 * type from the command layer through HttpApi to the UI.
 */
import { HttpApiSchema } from "effect/http-api"
import { AiUnavailable as DomainAiUnavailable } from "@audit/domain/ai/errors"
import * as Domain from "@audit/domain/errors"

export const errorStatus = {
  Unauthorized: 401,
  Forbidden: 403,
  NotFound: 404,
  Conflict: 409,
  ValidationError: 422,
  RateLimited: 429,
  AiUnavailable: 503,
} as const

export const Unauthorized = HttpApiSchema.status(errorStatus.Unauthorized)(Domain.Unauthorized)
export const Forbidden = HttpApiSchema.status(errorStatus.Forbidden)(Domain.Forbidden)
export const NotFound = HttpApiSchema.status(errorStatus.NotFound)(Domain.NotFound)
export const Conflict = HttpApiSchema.status(errorStatus.Conflict)(Domain.Conflict)
export const ValidationError = HttpApiSchema.status(errorStatus.ValidationError)(
  Domain.ValidationError,
)
export const RateLimited = HttpApiSchema.status(errorStatus.RateLimited)(Domain.RateLimited)
export const AiUnavailable = HttpApiSchema.status(errorStatus.AiUnavailable)(DomainAiUnavailable)

/**
 * The errors any command may fail with. An array, not a union: HttpApi gives each member its own
 * status, whereas a union would answer every member with the union's (absent) status, 500.
 */
export const CommandErrors = [Forbidden, NotFound, Conflict, ValidationError, RateLimited] as const
