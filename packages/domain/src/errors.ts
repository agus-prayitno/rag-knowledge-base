import type { IngestFailureReason, RagErrorCode } from './types.js';
export class RagError extends Error { constructor(public readonly code:RagErrorCode, message:string, public readonly status=400, public readonly reason?:IngestFailureReason){super(message)} }
/** A refusal because of a request budget or a full slot pool: status 429 with a retry hint. It has no `statusCode`, so `toErrorEnvelope` keeps its code. */
export class RateLimitError extends RagError { constructor(code:'RATE_LIMITED'|'TOO_MANY_STREAMS',message:string,public readonly retryAfterSeconds:number){super(code,message,429)} }
export const rateLimitedError=(seconds:number)=>new RateLimitError('RATE_LIMITED',`Too many requests. Try again in ${seconds} seconds.`,seconds);
export const tooManyStreamsError=(seconds:number)=>new RateLimitError('TOO_MANY_STREAMS',`The server is busy. Try again in ${seconds} seconds.`,seconds);
export const validationError=(m:string,reason?:IngestFailureReason)=>new RagError('VALIDATION_ERROR',m,400,reason);
export const notFoundError=(m:string)=>new RagError('NOT_FOUND',m,404);
export const unsupportedMediaTypeError=(m:string)=>new RagError('UNSUPPORTED_MEDIA_TYPE',m,415);
export const limitExceededError=(m:string)=>new RagError('LIMIT_EXCEEDED',m,413);
/** The stored text changed since the editor opened it. The 409 only keeps `toErrorEnvelope` consistent; on the wire it travels as a failed file, never an HTTP 409. */
export const conflictError=(m:string)=>new RagError('EDIT_CONFLICT',m,409);
export const repositoryError=(m:string)=>new RagError('REPOSITORY_ERROR',m,500);
export const embeddingProviderError=(m:string)=>new RagError('EMBEDDING_PROVIDER_ERROR',m,502);
export const generationProviderError=(m:string)=>new RagError('GENERATION_PROVIDER_ERROR',m,502);
export const dimensionMismatchError=(m:string)=>new RagError('DIMENSION_MISMATCH',m,409);
export function toErrorEnvelope(e:unknown){
  if(e instanceof RateLimitError)return {status:e.status,error:{code:e.code,message:e.message,retry_after_seconds:e.retryAfterSeconds}};
  if(e instanceof RagError)return {status:e.status,error:{code:e.code,message:e.message}};
  if(e&&typeof e==='object'&&'statusCode' in e&&typeof (e as {statusCode:unknown}).statusCode==='number'){const x=e as {statusCode:number;message?:string};return {status:x.statusCode,error:{code:'VALIDATION_ERROR' as const,message:x.message??'Invalid request'}}}
  return {status:500,error:{code:'INTERNAL_ERROR' as const,message:e instanceof Error?e.message:'Unexpected error'}};
}
