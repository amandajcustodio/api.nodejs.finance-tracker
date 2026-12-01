export class HttpError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500 | 502,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

export const notFound = (what: string) => new HttpError(404, `${what} não encontrado(a).`, 'NOT_FOUND');
export const badRequest = (message: string) => new HttpError(400, message, 'BAD_REQUEST');
export const conflict = (message: string) => new HttpError(409, message, 'CONFLICT');
export const unauthorized = (message = 'Não autenticado.') => new HttpError(401, message, 'UNAUTHORIZED');
