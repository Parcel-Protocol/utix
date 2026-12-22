/**
 * The codec runs entirely in the browser and makes no request, so there is
 * nothing to mock. The file keeps the slice layout uniform.
 */
import type { RequestHandler } from "msw";

export const handlers: RequestHandler[] = [];
